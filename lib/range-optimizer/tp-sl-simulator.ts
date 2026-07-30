/**
 * TP/SL/Trailing Simulator with Block Strategy Overall (1-12 blocks)
 *
 * Pure, deterministic simulation over kline history. No I/O — fully testable.
 *
 * Entry model ("best entries"):
 *  - For each candle we detect a candidate entry using a pullback/reversal
 *    heuristic: enter LONG when the candle closes above its open after dipping
 *    below the rolling mean (mean-reversion scalp), enter SHORT on the mirror.
 *  - Only one open position per (symbol, block) at a time.
 *
 * Exit model per candidate config:
 *  - Fixed TP: exit when price reaches entry × (1 ± tp%)
 *  - Fixed SL: exit when price reaches entry × (1 ∓ sl%)
 *  - Trailing: once unrealized profit ≥ trailStart%, track peak; exit when
 *    price retraces trailStop% from the peak.
 *  - Intra-candle resolution uses high/low (conservative: SL checked first).
 *
 * Block Strategy Overall (1-12 blocks):
 *  - The position is split into `blockCount` blocks.
 *  - Block n (1-based) volume multiplier: m(n) = 1 + (n-1) × blockVolumeRatio
 *  - Each block enters at its own best-entry signal (staggered), so blocks
 *    model the add-on scaling of the live Block strategy.
 *  - effectiveVolume = Σ m(n) across executed block trades — gated by
 *    minVolumeFactor.
 */

import type {
  Candle,
  RangeCandidate,
  SimulatedTrade,
  CandidateSymbolMetrics,
} from "./types"

/** Block volume multiplier: m(n) = 1 + (n-1) × ratio (n is 1-based). */
export function blockVolumeMultiplier(blockNumber: number, ratio: number): number {
  if (blockNumber < 1) return 1
  return 1 + (blockNumber - 1) * ratio
}

/** Rolling simple moving average over closes. */
function sma(closes: number[], end: number, period: number): number {
  const start = Math.max(0, end - period + 1)
  let sum = 0
  let n = 0
  for (let i = start; i <= end; i++) {
    sum += closes[i]
    n++
  }
  return n > 0 ? sum / n : closes[end]
}

export interface SimOptions {
  /** Rolling mean period for entry detection (candles). */
  entryLookback?: number
  /** Minimum deviation from mean (%) to trigger an entry. */
  entryDeviationPct?: number
  /** Max concurrent open blocks per symbol (safety). */
  maxOpenBlocks?: number
}

const DEFAULT_SIM_OPTIONS: Required<SimOptions> = {
  entryLookback: 20,
  entryDeviationPct: 0.15,
  maxOpenBlocks: 12,
}

interface OpenBlock {
  blockIndex: number // 0-based
  side: "long" | "short"
  entryPrice: number
  entryTime: number
  volumeMultiplier: number
  peakPrice: number // best favorable price since entry (for trailing)
  trailingActive: boolean
}

/**
 * Simulate one candidate over one symbol's kline history.
 * Returns the list of closed trades (block-scaled).
 */
export function simulateCandidateOnSymbol(
  symbol: string,
  candles: Candle[],
  candidate: RangeCandidate,
  options?: SimOptions,
): SimulatedTrade[] {
  const opts = { ...DEFAULT_SIM_OPTIONS, ...options }
  const trades: SimulatedTrade[] = []
  if (!candles || candles.length < opts.entryLookback + 2) return trades

  const closes = candles.map((c) => c.close)
  const openBlocks: OpenBlock[] = []
  const blockCount = Math.max(1, Math.min(12, Math.round(candidate.blockCount)))

  for (let i = opts.entryLookback; i < candles.length; i++) {
    const candle = candles[i]
    const mean = sma(closes, i - 1, opts.entryLookback)

    // ── 1. Manage open blocks (exits) — conservative: SL before TP ──
    for (let b = openBlocks.length - 1; b >= 0; b--) {
      const pos = openBlocks[b]
      const isLong = pos.side === "long"

      // Update peak favorable price
      const favorable = isLong ? candle.high : candle.low
      if (pos.peakPrice === 0) pos.peakPrice = pos.entryPrice
      if (isLong) pos.peakPrice = Math.max(pos.peakPrice, favorable)
      else pos.peakPrice = pos.peakPrice === pos.entryPrice && pos.entryTime === candle.timestamp
        ? favorable
        : Math.min(pos.peakPrice, favorable)

      const tpPrice = isLong
        ? pos.entryPrice * (1 + candidate.takeProfitPct / 100)
        : pos.entryPrice * (1 - candidate.takeProfitPct / 100)
      const slPrice = isLong
        ? pos.entryPrice * (1 - candidate.stopLossPct / 100)
        : pos.entryPrice * (1 + candidate.stopLossPct / 100)

      let exitPrice: number | null = null
      let exitReason: SimulatedTrade["exitReason"] | null = null

      // SL first (conservative intra-candle assumption)
      if (isLong && candle.low <= slPrice) {
        exitPrice = slPrice
        exitReason = "sl"
      } else if (!isLong && candle.high >= slPrice) {
        exitPrice = slPrice
        exitReason = "sl"
      }

      // Trailing stop
      if (exitPrice === null && candidate.trailingEnabled) {
        const unrealizedPct = isLong
          ? ((pos.peakPrice - pos.entryPrice) / pos.entryPrice) * 100
          : ((pos.entryPrice - pos.peakPrice) / pos.entryPrice) * 100
        if (unrealizedPct >= candidate.trailStartPct) pos.trailingActive = true

        if (pos.trailingActive) {
          const trailPrice = isLong
            ? pos.peakPrice * (1 - candidate.trailStopPct / 100)
            : pos.peakPrice * (1 + candidate.trailStopPct / 100)
          if (isLong && candle.low <= trailPrice) {
            exitPrice = trailPrice
            exitReason = "trailing"
          } else if (!isLong && candle.high >= trailPrice) {
            exitPrice = trailPrice
            exitReason = "trailing"
          }
        }
      }

      // Fixed TP
      if (exitPrice === null) {
        if (isLong && candle.high >= tpPrice) {
          exitPrice = tpPrice
          exitReason = "tp"
        } else if (!isLong && candle.low <= tpPrice) {
          exitPrice = tpPrice
          exitReason = "tp"
        }
      }

      if (exitPrice !== null && exitReason !== null) {
        const pnlPct = isLong
          ? ((exitPrice - pos.entryPrice) / pos.entryPrice) * 100
          : ((pos.entryPrice - exitPrice) / pos.entryPrice) * 100
        trades.push({
          symbol,
          side: pos.side,
          entryPrice: pos.entryPrice,
          exitPrice,
          entryTime: pos.entryTime,
          exitTime: candle.timestamp,
          pnlPct,
          volumeMultiplier: pos.volumeMultiplier,
          weightedPnlPct: pnlPct * pos.volumeMultiplier,
          exitReason,
          blockIndex: pos.blockIndex,
        })
        openBlocks.splice(b, 1)
      }
    }

    // ── 2. Best-entry detection — staggered per block ──
    // A block may open only if that block index is not currently open.
    if (openBlocks.length < Math.min(blockCount, opts.maxOpenBlocks)) {
      const deviationPct = mean > 0 ? ((candle.close - mean) / mean) * 100 : 0
      const bullishReversal = deviationPct < -opts.entryDeviationPct && candle.close > candle.open
      const bearishReversal = deviationPct > opts.entryDeviationPct && candle.close < candle.open

      if (bullishReversal || bearishReversal) {
        // Find the lowest block index not currently open (staggered add-on)
        const openIndices = new Set(openBlocks.map((p) => p.blockIndex))
        let nextBlock = -1
        for (let idx = 0; idx < blockCount; idx++) {
          if (!openIndices.has(idx)) {
            nextBlock = idx
            break
          }
        }
        if (nextBlock !== -1) {
          const side: "long" | "short" = bullishReversal ? "long" : "short"
          openBlocks.push({
            blockIndex: nextBlock,
            side,
            entryPrice: candle.close,
            entryTime: candle.timestamp,
            volumeMultiplier: blockVolumeMultiplier(nextBlock + 1, candidate.blockVolumeRatio),
            peakPrice: candle.close,
            trailingActive: false,
          })
        }
      }
    }
  }

  // ── 3. Force-close remaining blocks at last close (marked "end") ──
  const last = candles[candles.length - 1]
  for (const pos of openBlocks) {
    const isLong = pos.side === "long"
    const pnlPct = isLong
      ? ((last.close - pos.entryPrice) / pos.entryPrice) * 100
      : ((pos.entryPrice - last.close) / pos.entryPrice) * 100
    trades.push({
      symbol,
      side: pos.side,
      entryPrice: pos.entryPrice,
      exitPrice: last.close,
      entryTime: pos.entryTime,
      exitTime: last.timestamp,
      pnlPct,
      volumeMultiplier: pos.volumeMultiplier,
      weightedPnlPct: pnlPct * pos.volumeMultiplier,
      exitReason: "end",
      blockIndex: pos.blockIndex,
    })
  }

  return trades
}

/**
 * Aggregate simulated trades into per-symbol metrics.
 * Profit factor uses volume-weighted PnL so block scaling is respected.
 */
export function aggregateTrades(
  symbol: string,
  trades: SimulatedTrade[],
  timeframeMinutes: number,
): CandidateSymbolMetrics {
  let wins = 0
  let losses = 0
  let grossProfit = 0
  let grossLoss = 0
  let effectiveVolume = 0
  let sumWin = 0
  let sumLoss = 0

  // Drawdown tracking on cumulative weighted PnL equity curve
  let equity = 0
  let peak = 0
  let maxDrawdownPct = 0
  let ddStart: number | null = null
  let maxDdTimeMin = 0

  const sorted = [...trades].sort((a, b) => a.exitTime - b.exitTime)

  for (const t of sorted) {
    const w = t.weightedPnlPct
    effectiveVolume += t.volumeMultiplier
    equity += w

    if (w > 0) {
      wins++
      grossProfit += w
      sumWin += w
    } else if (w < 0) {
      losses++
      grossLoss += Math.abs(w)
      sumLoss += Math.abs(w)
    }

    if (equity > peak) {
      peak = equity
      ddStart = null
    } else {
      const dd = peak - equity
      if (dd > maxDrawdownPct) maxDrawdownPct = dd
      if (dd > 0) {
        if (ddStart === null) ddStart = t.exitTime
        const ddMin = (t.exitTime - ddStart) / 60000
        if (ddMin > maxDdTimeMin) maxDdTimeMin = ddMin
      }
    }
  }

  const total = wins + losses
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 999 : 0

  return {
    symbol,
    trades: total,
    wins,
    losses,
    winRate: total > 0 ? (wins / total) * 100 : 0,
    grossProfitPct: grossProfit,
    grossLossPct: grossLoss,
    netPnlPct: grossProfit - grossLoss,
    profitFactor,
    maxDrawdownPct,
    maxDrawdownTimeMin: maxDdTimeMin,
    avgWinPct: wins > 0 ? sumWin / wins : 0,
    avgLossPct: losses > 0 ? sumLoss / losses : 0,
    effectiveVolume,
  }
}

/**
 * Score a candidate evaluation for ranking.
 * Primary: profit factor. Weighted by effective volume so configs that
 * actually deploy block volume rank above trivially-profitable tiny ones.
 */
export function scoreCandidate(
  profitFactor: number,
  effectiveVolume: number,
  trades: number,
  maxDrawdownPct: number,
): number {
  const pf = Math.min(profitFactor, 10) // cap runaway PF from tiny samples
  const volumeWeight = Math.log10(1 + Math.max(0, effectiveVolume))
  const tradeWeight = Math.log10(1 + Math.max(0, trades))
  const ddPenalty = 1 / (1 + maxDrawdownPct / 10)
  return pf * (1 + volumeWeight) * (1 + tradeWeight) * ddPenalty
}
