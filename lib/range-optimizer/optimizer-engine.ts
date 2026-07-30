/**
 * Range Optimizer Engine
 *
 * Independent continuous optimization process (unlimited runtime):
 *
 *   Every 500ms cycle:
 *     1. SYMBOL SELECTION — re-rank top 8 volatile symbols (every 5 min)
 *     2. KLINE REFRESH   — refresh a few stale kline series (rate-limit aware)
 *     3. SIMULATION      — evaluate a batch of pending candidates (CPU slice)
 *     4. RANKING         — when a full grid pass completes, rank & publish best
 *
 * The candidate grid is evaluated incrementally across cycles so each 500ms
 * tick does a bounded amount of work (never blocks the event loop, never
 * bursts the API). Progress is persisted to Redis every cycle so an external
 * monitor can watch it live, and the process resumes cleanly after restart.
 *
 * Control: start / stop / pause / resume via engine control methods; state
 * survives in Redis (`range_optimizer:progress`, `range_optimizer:best`).
 */

import { getRedisClient } from "@/lib/redis-db"
import {
  DEFAULT_OPTIMIZER_CONFIG,
  type BestConfig,
  type CandidateEvaluation,
  type OptimizerConfig,
  type OptimizerProgress,
  type RangeCandidate,
  type VolatileSymbol,
} from "./types"
import {
  aggregateTrades,
  scoreCandidate,
  simulateCandidateOnSymbol,
} from "./tp-sl-simulator"
import { KlineCache } from "./kline-cache"
import {
  selectTopVolatileSymbols,
  type KlineFetcher,
  type SymbolListProvider,
} from "./volatility-selector"

const PROGRESS_KEY = "range_optimizer:progress"
const BEST_KEY = "range_optimizer:best"
const CONTROL_KEY = "range_optimizer:control"

/** Max candidates evaluated per 500ms cycle (CPU bound slice). */
const EVALS_PER_CYCLE = 6
/** Max kline API fetches per cycle (rate-limit respect). */
const KLINE_FETCHES_PER_CYCLE = 2

export class RangeOptimizerEngine {
  private config: OptimizerConfig
  private fetcher: KlineFetcher
  private provider?: SymbolListProvider
  private cache: KlineCache
  private timer: ReturnType<typeof setTimeout> | null = null
  private running = false
  private paused = false

  // Work queues
  private symbols: VolatileSymbol[] = []
  private symbolsRefreshedAt = 0
  private pendingCandidates: RangeCandidate[] = []
  private currentEvaluations: CandidateEvaluation[] = []
  private bestConfigs: BestConfig[] = []

  // Progress (independent, lifetime counters)
  private progress: OptimizerProgress

  constructor(
    fetcher: KlineFetcher,
    provider?: SymbolListProvider,
    config?: Partial<OptimizerConfig>,
  ) {
    this.config = { ...DEFAULT_OPTIMIZER_CONFIG, ...config }
    this.fetcher = fetcher
    this.provider = provider
    this.cache = new KlineCache(this.config.klineRefreshMs)
    this.progress = this.freshProgress()
  }

  private freshProgress(): OptimizerProgress {
    return {
      status: "idle",
      phase: "sleep",
      cycle: 0,
      startedAt: 0,
      lastCycleAt: 0,
      lastCycleDurationMs: 0,
      symbolsSelected: [],
      symbolVolatilities: {},
      symbolsRefreshedAt: 0,
      klineSymbolsCached: 0,
      klineCandlesCached: 0,
      klinesRefreshedAt: 0,
      candidatesTotal: 0,
      candidatesEvaluated: 0,
      candidatesValid: 0,
      evaluationsTotal: 0,
      bestConfigsCount: 0,
      topProfitFactor: 0,
      topCandidateId: "",
      apiCallsThisCycle: 0,
      apiCallsTotal: 0,
      rateLimitWaits: 0,
      errorsTotal: 0,
      lastError: "",
      intervalMs: this.config.intervalMs,
      minVolumeFactor: this.config.minVolumeFactor,
      minTrades: this.config.minTrades,
      blockRange: `${this.config.blockCountMin}-${this.config.blockCountMax}`,
      updatedAt: Date.now(),
    }
  }

  // ── Control ────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    this.paused = false
    this.progress.status = "running"
    this.progress.startedAt = this.progress.startedAt || Date.now()
    await this.persistProgress()
    this.scheduleNext(0)
  }

  async stop(): Promise<void> {
    this.running = false
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.progress.status = "stopped"
    await this.persistProgress()
  }

  async pause(): Promise<void> {
    this.paused = true
    this.progress.status = "paused"
    await this.persistProgress()
  }

  async resume(): Promise<void> {
    this.paused = false
    this.progress.status = "running"
    await this.persistProgress()
  }

  isRunning(): boolean {
    return this.running && !this.paused
  }

  getProgress(): OptimizerProgress {
    return { ...this.progress }
  }

  getBestConfigs(): BestConfig[] {
    return [...this.bestConfigs]
  }

  // ── Candidate grid generation ──────────────────────────────────────────

  private generateGrid(): RangeCandidate[] {
    const c = this.config
    const grid: RangeCandidate[] = []
    let id = 0

    for (const timeframe of c.timeframes) {
      for (const tp of c.tpGridPct) {
        for (const sl of c.slGridPct) {
          // Non-trailing variants across block counts
          for (let blocks = c.blockCountMin; blocks <= c.blockCountMax; blocks++) {
            grid.push({
              id: `c${id++}`,
              timeframe,
              takeProfitPct: tp,
              stopLossPct: sl,
              trailingEnabled: false,
              trailStartPct: 0,
              trailStopPct: 0,
              blockCount: blocks,
              blockVolumeRatio: c.blockVolumeRatio,
            })
          }
          // Trailing variants (trailStart < tp to activate before fixed TP)
          for (const ts of c.trailStartGridPct) {
            if (ts >= tp) continue
            for (const tst of c.trailStopGridPct) {
              if (tst >= ts) continue
              for (let blocks = c.blockCountMin; blocks <= c.blockCountMax; blocks++) {
                grid.push({
                  id: `c${id++}`,
                  timeframe,
                  takeProfitPct: tp,
                  stopLossPct: sl,
                  trailingEnabled: true,
                  trailStartPct: ts,
                  trailStopPct: tst,
                  blockCount: blocks,
                  blockVolumeRatio: c.blockVolumeRatio,
                })
              }
            }
          }
        }
      }
    }
    return grid
  }

  // ── Main cycle ─────────────────────────────────────────────────────────

  private scheduleNext(delayMs: number): void {
    if (!this.running) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.runCycle().catch(async (err) => {
        this.progress.errorsTotal++
        this.progress.lastError = err instanceof Error ? err.message : String(err)
        this.progress.status = "error"
        await this.persistProgress()
        // Auto-recover: keep running after an error backoff
        this.scheduleNext(this.config.intervalMs * 10)
      })
    }, delayMs)
  }

  private async runCycle(): Promise<void> {
    if (!this.running) return
    if (this.paused) {
      this.scheduleNext(this.config.intervalMs)
      return
    }

    const cycleStart = Date.now()
    this.progress.apiCallsThisCycle = 0
    const onApiCall = () => {
      this.progress.apiCallsThisCycle++
      this.progress.apiCallsTotal++
    }

    try {
      // ── Phase 1: symbol selection (every symbolRefreshMs) ──
      if (cycleStart - this.symbolsRefreshedAt >= this.config.symbolRefreshMs || this.symbols.length === 0) {
        this.progress.phase = "symbol_selection"
        const top = await selectTopVolatileSymbols(
          this.fetcher,
          this.config.symbolCount,
          this.config.volatilityWindowMin,
          undefined,
          this.provider,
          onApiCall,
        )
        if (top.length > 0) {
          this.symbols = top
          this.symbolsRefreshedAt = cycleStart
          this.progress.symbolsSelected = top.map((s) => s.symbol)
          this.progress.symbolVolatilities = Object.fromEntries(
            top.map((s) => [s.symbol, Number(s.volatility1h.toFixed(3))]),
          )
          this.progress.symbolsRefreshedAt = cycleStart
        }
      }

      if (this.symbols.length === 0) {
        // Nothing to do yet — back off and retry
        this.progress.phase = "sleep"
        await this.finishCycle(cycleStart)
        this.scheduleNext(this.config.intervalMs * 4)
        return
      }

      const symbolNames = this.symbols.map((s) => s.symbol)

      // ── Phase 2: kline refresh (bounded per cycle) ──
      this.progress.phase = "kline_fetch"
      const fetches = await this.cache.refreshStale(
        this.fetcher,
        symbolNames,
        this.config.timeframes,
        this.config.klineHours,
        KLINE_FETCHES_PER_CYCLE,
        onApiCall,
      )
      if (fetches > 0) {
        const stats = this.cache.stats()
        this.progress.klineSymbolsCached = stats.symbolsCached
        this.progress.klineCandlesCached = stats.candlesCached
        this.progress.klinesRefreshedAt = Date.now()
      }

      // ── Phase 3: queue grid if empty, then evaluate a slice ──
      if (this.pendingCandidates.length === 0 && this.currentEvaluations.length === 0) {
        this.pendingCandidates = this.generateGrid()
        this.progress.candidatesTotal = this.pendingCandidates.length
        this.progress.candidatesEvaluated = 0
        this.progress.candidatesValid = 0
      }

      this.progress.phase = "simulation"
      let evaluatedThisCycle = 0
      while (
        this.pendingCandidates.length > 0 &&
        evaluatedThisCycle < EVALS_PER_CYCLE
      ) {
        const candidate = this.pendingCandidates.shift()!
        const evaluation = this.evaluateCandidate(candidate, symbolNames)
        if (evaluation) {
          this.currentEvaluations.push(evaluation)
          this.progress.evaluationsTotal++
          if (evaluation.isValid) this.progress.candidatesValid++
        }
        this.progress.candidatesEvaluated++
        evaluatedThisCycle++
      }

      // ── Phase 4: ranking when grid pass complete ──
      if (this.pendingCandidates.length === 0 && this.currentEvaluations.length > 0) {
        this.progress.phase = "ranking"
        this.publishBest(symbolNames)
        this.currentEvaluations = []
        this.progress.cycle++
      }

      await this.finishCycle(cycleStart)
      this.scheduleNext(this.config.intervalMs)
    } catch (err) {
      this.progress.errorsTotal++
      this.progress.lastError = err instanceof Error ? err.message : String(err)
      await this.finishCycle(cycleStart)
      this.scheduleNext(this.config.intervalMs * 4)
    }
  }

  private evaluateCandidate(
    candidate: RangeCandidate,
    symbolNames: string[],
  ): CandidateEvaluation | null {
    const perSymbol = []
    let totalTrades = 0
    let aggregateEffectiveVolume = 0
    let weightedPfSum = 0
    let pfWeight = 0
    let aggregateNet = 0
    let winSum = 0
    let winCount = 0

    const tfMinutes = candidate.timeframe === "1m" ? 1 : 5

    for (const symbol of symbolNames) {
      const candles = this.cache.get(symbol, candidate.timeframe)
      if (!candles || candles.length < 25) continue
      const trades = simulateCandidateOnSymbol(symbol, candles, candidate)
      const metrics = aggregateTrades(symbol, trades, tfMinutes)
      perSymbol.push(metrics)
      totalTrades += metrics.trades
      aggregateEffectiveVolume += metrics.effectiveVolume
      aggregateNet += metrics.netPnlPct
      if (metrics.trades > 0) {
        weightedPfSum += metrics.profitFactor * metrics.trades
        pfWeight += metrics.trades
        winSum += metrics.winRate * metrics.trades
        winCount += metrics.trades
      }
    }

    if (perSymbol.length === 0) return null

    const aggregateProfitFactor = pfWeight > 0 ? weightedPfSum / pfWeight : 0
    const aggregateWinRate = winCount > 0 ? winSum / winCount : 0

    // Validity gates: min trades + min volume factor
    let isValid = true
    let invalidReason: string | undefined
    if (totalTrades < this.config.minTrades) {
      isValid = false
      invalidReason = `trades ${totalTrades} < min ${this.config.minTrades}`
    } else if (aggregateEffectiveVolume < this.config.minVolumeFactor) {
      isValid = false
      invalidReason = `volume ${aggregateEffectiveVolume.toFixed(2)} < min ${this.config.minVolumeFactor}`
    }

    const maxDd = Math.max(...perSymbol.map((m) => m.maxDrawdownPct), 0)
    const score = isValid
      ? scoreCandidate(aggregateProfitFactor, aggregateEffectiveVolume, totalTrades, maxDd)
      : 0

    return {
      candidate,
      perSymbol,
      totalTrades,
      aggregateProfitFactor,
      aggregateWinRate,
      aggregateNetPnlPct: aggregateNet,
      aggregateEffectiveVolume,
      isValid,
      invalidReason,
      score,
      evaluatedAt: Date.now(),
    }
  }

  private publishBest(symbolNames: string[]): void {
    const valid = this.currentEvaluations
      .filter((e) => e.isValid)
      .sort((a, b) => b.score - a.score)

    const best: BestConfig[] = []
    const now = Date.now()

    // Best per (symbol, timeframe) — top few configs per symbol
    for (const symbol of symbolNames) {
      for (const tf of this.config.timeframes) {
        const forSymbolTf = valid
          .filter((e) => e.candidate.timeframe === tf && e.perSymbol.some((m) => m.symbol === symbol))
          .slice(0, this.config.topConfigsPerSymbol)
        for (const e of forSymbolTf) {
          const metrics = e.perSymbol.find((m) => m.symbol === symbol)!
          best.push({
            symbol,
            timeframe: tf,
            candidate: e.candidate,
            metrics,
            score: e.score,
            selectedAt: now,
          })
        }
      }
    }

    // Keep the global top as well (dedup by candidate id + symbol)
    this.bestConfigs = best.sort((a, b) => b.score - a.score)
    this.progress.bestConfigsCount = this.bestConfigs.length
    const top = valid[0]
    if (top) {
      this.progress.topProfitFactor = Number(top.aggregateProfitFactor.toFixed(3))
      this.progress.topCandidateId = top.candidate.id
    }
  }

  private async finishCycle(cycleStart: number): Promise<void> {
    this.progress.lastCycleAt = Date.now()
    this.progress.lastCycleDurationMs = Date.now() - cycleStart
    this.progress.updatedAt = Date.now()
    if (this.progress.status !== "error") {
      this.progress.status = this.paused ? "paused" : "running"
    }
    await this.persistProgress()
  }

  // ── Persistence ────────────────────────────────────────────────────────

  private async persistProgress(): Promise<void> {
    try {
      const client = getRedisClient()
      const p = this.progress
      await client.hset(PROGRESS_KEY, {
        status: p.status,
        phase: p.phase,
        cycle: String(p.cycle),
        startedAt: String(p.startedAt),
        lastCycleAt: String(p.lastCycleAt),
        lastCycleDurationMs: String(p.lastCycleDurationMs),
        symbolsSelected: JSON.stringify(p.symbolsSelected),
        symbolVolatilities: JSON.stringify(p.symbolVolatilities),
        symbolsRefreshedAt: String(p.symbolsRefreshedAt),
        klineSymbolsCached: String(p.klineSymbolsCached),
        klineCandlesCached: String(p.klineCandlesCached),
        klinesRefreshedAt: String(p.klinesRefreshedAt),
        candidatesTotal: String(p.candidatesTotal),
        candidatesEvaluated: String(p.candidatesEvaluated),
        candidatesValid: String(p.candidatesValid),
        evaluationsTotal: String(p.evaluationsTotal),
        bestConfigsCount: String(p.bestConfigsCount),
        topProfitFactor: String(p.topProfitFactor),
        topCandidateId: p.topCandidateId,
        apiCallsThisCycle: String(p.apiCallsThisCycle),
        apiCallsTotal: String(p.apiCallsTotal),
        rateLimitWaits: String(p.rateLimitWaits),
        errorsTotal: String(p.errorsTotal),
        lastError: p.lastError,
        intervalMs: String(p.intervalMs),
        minVolumeFactor: String(p.minVolumeFactor),
        minTrades: String(p.minTrades),
        blockRange: p.blockRange,
        updatedAt: String(p.updatedAt),
      })
    } catch {
      // Persistence failure must never crash the loop
    }
  }

  private async persistBest(): Promise<void> {
    try {
      const client = getRedisClient()
      await client.set(BEST_KEY, JSON.stringify(this.bestConfigs))
    } catch {
      // ignore
    }
  }

  /** Load persisted best configs (e.g. after restart). */
  async restoreBest(): Promise<void> {
    try {
      const client = getRedisClient()
      const raw = await client.get(BEST_KEY)
      if (raw) {
        this.bestConfigs = JSON.parse(raw)
        this.progress.bestConfigsCount = this.bestConfigs.length
      }
    } catch {
      // ignore
    }
  }
}

// ── Singleton management (survives HMR via globalThis) ──────────────────

declare global {
  var __rangeOptimizerEngine: RangeOptimizerEngine | undefined
}

export function getRangeOptimizerEngine(
  fetcher?: KlineFetcher,
  provider?: SymbolListProvider,
  config?: Partial<OptimizerConfig>,
): RangeOptimizerEngine {
  if (!globalThis.__rangeOptimizerEngine) {
    if (!fetcher) {
      throw new Error("RangeOptimizerEngine requires a KlineFetcher on first init")
    }
    globalThis.__rangeOptimizerEngine = new RangeOptimizerEngine(fetcher, provider, config)
  }
  return globalThis.__rangeOptimizerEngine
}

export { PROGRESS_KEY, BEST_KEY, CONTROL_KEY }
