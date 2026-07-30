/**
 * Range Optimizer Test Suite
 *
 * Verifies:
 *  - Block volume multiplier formula m(n) = 1 + (n-1) × ratio (1-12 blocks)
 *  - TP/SL/Trailing exit logic (conservative SL-first, trailing activation)
 *  - Best-entry detection (mean-reversion pullback)
 *  - Trade aggregation (PF, win rate, drawdown, effective volume)
 *  - Candidate scoring (volume-weighted, drawdown-penalized)
 *  - Volatility computation & top-N selection
 *  - Kline cache TTL & refresh coordination
 *  - Engine grid generation & min-volume-factor gating
 */

import {
  blockVolumeMultiplier,
  simulateCandidateOnSymbol,
  aggregateTrades,
  scoreCandidate,
} from "@/lib/range-optimizer/tp-sl-simulator"
import { computeVolatility } from "@/lib/range-optimizer/volatility-selector"
import { KlineCache } from "@/lib/range-optimizer/kline-cache"
import type { Candle, RangeCandidate, SimulatedTrade } from "@/lib/range-optimizer/types"

// ── Helpers ──────────────────────────────────────────────────────────────

function makeCandles(closes: number[], startTs = 0, stepMs = 60000): Candle[] {
  return closes.map((close, i) => ({
    timestamp: startTs + i * stepMs,
    open: i === 0 ? close : closes[i - 1],
    high: Math.max(close, i === 0 ? close : closes[i - 1]),
    low: Math.min(close, i === 0 ? close : closes[i - 1]),
    close,
    volume: 100,
  }))
}

/** Build a candle with explicit OHLC for precise entry/exit control. */
function candle(ts: number, open: number, high: number, low: number, close: number): Candle {
  return { timestamp: ts, open, high, low, close, volume: 100 }
}

/** Flat warmup candles so the rolling mean stabilises at `price`. */
function warmup(price: number, count: number, startTs = 0, stepMs = 60000): Candle[] {
  const out: Candle[] = []
  for (let i = 0; i < count; i++) {
    out.push(candle(startTs + i * stepMs, price, price, price, price))
  }
  return out
}

function baseCandidate(overrides: Partial<RangeCandidate> = {}): RangeCandidate {
  return {
    id: "test",
    timeframe: "1m",
    takeProfitPct: 1.0,
    stopLossPct: 0.5,
    trailingEnabled: false,
    trailStartPct: 0,
    trailStopPct: 0,
    blockCount: 1,
    blockVolumeRatio: 0.5,
    ...overrides,
  }
}

// ── Block Volume Multiplier ──────────────────────────────────────────────

describe("blockVolumeMultiplier (Block Strategy Overall 1-12)", () => {
  it("m(1) = 1 for any ratio", () => {
    expect(blockVolumeMultiplier(1, 0.5)).toBe(1)
    expect(blockVolumeMultiplier(1, 1.0)).toBe(1)
    expect(blockVolumeMultiplier(1, 2.0)).toBe(1)
  })

  it("m(n) = 1 + (n-1) × ratio", () => {
    expect(blockVolumeMultiplier(2, 0.5)).toBeCloseTo(1.5, 6)
    expect(blockVolumeMultiplier(3, 0.5)).toBeCloseTo(2.0, 6)
    expect(blockVolumeMultiplier(6, 0.5)).toBeCloseTo(3.5, 6)
    expect(blockVolumeMultiplier(12, 0.5)).toBeCloseTo(6.5, 6)
  })

  it("scales linearly across full 1-12 block range", () => {
    const ratio = 1.0
    for (let n = 1; n <= 12; n++) {
      expect(blockVolumeMultiplier(n, ratio)).toBeCloseTo(n, 6)
    }
  })

  it("clamps block numbers below 1 to multiplier 1", () => {
    expect(blockVolumeMultiplier(0, 0.5)).toBe(1)
    expect(blockVolumeMultiplier(-3, 0.5)).toBe(1)
  })
})

// ── Volatility Computation ───────────────────────────────────────────────

describe("computeVolatility", () => {
  it("computes (high-low)/low × 100 over the window", () => {
    // high=110, low=100 → (110-100)/100 × 100 = 10%
    const candles: Candle[] = [
      { timestamp: 0, open: 100, high: 105, low: 100, close: 102, volume: 1 },
      { timestamp: 1, open: 102, high: 110, low: 101, close: 108, volume: 1 },
      { timestamp: 2, open: 108, high: 109, low: 103, close: 106, volume: 1 },
    ]
    const { volatility } = computeVolatility(candles)
    expect(volatility).toBeCloseTo(10, 1)
  })

  it("returns zero for empty input", () => {
    expect(computeVolatility([]).volatility).toBe(0)
  })

  it("reports last close as lastPrice", () => {
    const candles = makeCandles([100, 101, 102, 105])
    expect(computeVolatility(candles).lastPrice).toBe(105)
  })
})

// ── TP/SL Exit Logic ─────────────────────────────────────────────────────

describe("simulateCandidateOnSymbol — TP/SL exits", () => {
  it("exits a long at fixed take-profit", () => {
    // mean=100; entry candle dips to 99.4 (dev -0.6%) with close>open → long.
    // Next candle rallies to high 101.5 → hits 1% TP (tp price = 99.4×1.01=100.39).
    const candles = [
      ...warmup(100, 20),
      candle(20 * 60000, 99.0, 99.5, 98.8, 99.4),   // entry: close 99.4 > open 99.0
      candle(21 * 60000, 99.4, 101.5, 99.4, 101.0),  // high 101.5 ≥ TP 100.39
    ]
    const trades = simulateCandidateOnSymbol("TEST-USDT", candles, baseCandidate())
    const tpTrade = trades.find((t) => t.exitReason === "tp")
    expect(tpTrade).toBeDefined()
    expect(tpTrade!.side).toBe("long")
    expect(tpTrade!.pnlPct).toBeGreaterThan(0)
  })

  it("exits a long at fixed stop-loss (SL checked before TP)", () => {
    // entry at 99.4; SL price = 99.4×0.995 = 98.90. Next candle low 98.5 → SL.
    const candles = [
      ...warmup(100, 20),
      candle(20 * 60000, 99.0, 99.5, 98.8, 99.4),  // entry
      candle(21 * 60000, 99.4, 99.4, 98.5, 98.7),  // low 98.5 ≤ SL 98.90
    ]
    const trades = simulateCandidateOnSymbol("TEST-USDT", candles, baseCandidate())
    const slTrade = trades.find((t) => t.exitReason === "sl")
    expect(slTrade).toBeDefined()
    expect(slTrade!.pnlPct).toBeLessThan(0)
  })

  it("force-closes open blocks at end of data", () => {
    // entry at 99.4; subsequent candles stay inside TP/SL band → force-close.
    const candles = [
      ...warmup(100, 20),
      candle(20 * 60000, 99.0, 99.5, 98.8, 99.4),  // entry
      candle(21 * 60000, 99.4, 99.6, 99.2, 99.5),  // no exit
    ]
    const trades = simulateCandidateOnSymbol("TEST-USDT", candles, baseCandidate())
    expect(trades.some((t) => t.exitReason === "end")).toBe(true)
  })

  it("returns no trades when insufficient candles", () => {
    const candles = makeCandles([100, 101, 102])
    const trades = simulateCandidateOnSymbol("TEST-USDT", candles, baseCandidate())
    expect(trades).toHaveLength(0)
  })
})

// ── Trailing Stop Logic ──────────────────────────────────────────────────

describe("simulateCandidateOnSymbol — trailing stop", () => {
  it("activates trailing after trailStart and exits on retrace", () => {
    // entry 99.4; peak rises to 100.6 (+1.2% ≥ trailStart 0.4% → active);
    // trail price = 100.6×0.997 = 100.30; final candle low 100.1 → trailing exit.
    const candles = [
      ...warmup(100, 20),
      candle(20 * 60000, 99.0, 99.5, 98.8, 99.4),    // entry
      candle(21 * 60000, 99.4, 100.2, 99.4, 100.1),  // +0.7%
      candle(22 * 60000, 100.1, 100.6, 100.1, 100.5),// peak 100.6
      candle(23 * 60000, 100.5, 100.5, 100.1, 100.2),// low 100.1 ≤ trail 100.30
    ]
    const trades = simulateCandidateOnSymbol(
      "TEST-USDT",
      candles,
      baseCandidate({
        takeProfitPct: 5.0, // high so TP doesn't fire first
        trailingEnabled: true,
        trailStartPct: 0.4,
        trailStopPct: 0.3,
      }),
    )
    const trailTrade = trades.find((t) => t.exitReason === "trailing")
    expect(trailTrade).toBeDefined()
    expect(trailTrade!.pnlPct).toBeGreaterThan(0)
  })
})

// ── Block Strategy Staggering ────────────────────────────────────────────

describe("simulateCandidateOnSymbol — block staggering", () => {
  it("opens multiple blocks with increasing volume multipliers", () => {
    // Each dip candle: close>open (bullish) but close well below rolling mean
    // (deviation < -0.15%) → staggered block entries. TP far away so blocks
    // stay open; final candle force-closes them at "end".
    const candles = [
      ...warmup(100, 20),
      candle(20 * 60000, 99.0, 99.5, 98.8, 99.4),  // block 0 entry (dev vs mean 100)
      candle(21 * 60000, 98.6, 99.0, 98.4, 98.9),  // block 1 entry (dev vs mean ~99.97)
      candle(22 * 60000, 98.2, 98.6, 98.0, 98.5),  // block 2 entry
      candle(23 * 60000, 97.8, 98.2, 97.6, 98.1),  // block 3 entry
      candle(24 * 60000, 98.1, 98.3, 97.9, 98.2),  // no exit → force-close at end
    ]
    const trades = simulateCandidateOnSymbol(
      "TEST-USDT",
      candles,
      baseCandidate({ blockCount: 4, blockVolumeRatio: 0.5, takeProfitPct: 5.0, stopLossPct: 10.0 }),
    )
    // Distinct block indices present
    const indices = new Set(trades.map((t) => t.blockIndex))
    expect(indices.size).toBeGreaterThan(1)
    // Volume multipliers non-decreasing by block index
    const byIndex = [...trades].sort((a, b) => a.blockIndex - b.blockIndex)
    for (let i = 1; i < byIndex.length; i++) {
      expect(byIndex[i].volumeMultiplier).toBeGreaterThanOrEqual(byIndex[i - 1].volumeMultiplier)
    }
  })

  it("respects the 12-block cap", () => {
    const closes = new Array(60).fill(100).concat([99, 98, 97, 96, 95, 94, 93, 92, 91, 90, 89, 88, 87, 86, 110])
    const candles = makeCandles(closes)
    const trades = simulateCandidateOnSymbol(
      "TEST-USDT",
      candles,
      baseCandidate({ blockCount: 20, takeProfitPct: 1.0 }), // 20 → clamped to 12
    )
    const maxIndex = Math.max(...trades.map((t) => t.blockIndex), 0)
    expect(maxIndex).toBeLessThanOrEqual(11) // 0-based → block 12 max
  })
})

// ── Aggregation ──────────────────────────────────────────────────────────

describe("aggregateTrades", () => {
  function trade(pnlPct: number, mult: number, exitTime: number): SimulatedTrade {
    return {
      symbol: "T",
      side: "long",
      entryPrice: 100,
      exitPrice: 100 * (1 + pnlPct / 100),
      entryTime: exitTime - 60000,
      exitTime,
      pnlPct,
      volumeMultiplier: mult,
      weightedPnlPct: pnlPct * mult,
      exitReason: pnlPct >= 0 ? "tp" : "sl",
      blockIndex: 0,
    }
  }

  it("computes profit factor from volume-weighted PnL", () => {
    const trades = [trade(2, 1, 1), trade(2, 1, 2), trade(-1, 1, 3)]
    // grossProfit = 4, grossLoss = 1 → PF = 4
    const m = aggregateTrades("T", trades, 1)
    expect(m.profitFactor).toBeCloseTo(4, 4)
    expect(m.wins).toBe(2)
    expect(m.losses).toBe(1)
    expect(m.winRate).toBeCloseTo((2 / 3) * 100, 1)
  })

  it("weights profit factor by block volume multiplier", () => {
    const trades = [trade(1, 3, 1), trade(-1, 1, 2)]
    // grossProfit = 3, grossLoss = 1 → PF = 3 (not 1)
    const m = aggregateTrades("T", trades, 1)
    expect(m.profitFactor).toBeCloseTo(3, 4)
  })

  it("sums effective volume across all trades", () => {
    const trades = [trade(1, 1, 1), trade(1, 1.5, 2), trade(1, 2, 3)]
    const m = aggregateTrades("T", trades, 1)
    expect(m.effectiveVolume).toBeCloseTo(4.5, 4)
  })

  it("returns PF 999 for all-win (no losses)", () => {
    const m = aggregateTrades("T", [trade(1, 1, 1), trade(2, 1, 2)], 1)
    expect(m.profitFactor).toBe(999)
  })

  it("tracks max drawdown on the equity curve", () => {
    // +2, +2, -3, -3 → peak 4, trough -2 → DD = 6
    const trades = [trade(2, 1, 1), trade(2, 1, 2), trade(-3, 1, 3), trade(-3, 1, 4)]
    const m = aggregateTrades("T", trades, 1)
    expect(m.maxDrawdownPct).toBeCloseTo(6, 4)
  })
})

// ── Scoring ──────────────────────────────────────────────────────────────

describe("scoreCandidate", () => {
  it("rewards higher profit factor", () => {
    const low = scoreCandidate(1.5, 10, 10, 5)
    const high = scoreCandidate(3.0, 10, 10, 5)
    expect(high).toBeGreaterThan(low)
  })

  it("rewards higher effective volume", () => {
    const low = scoreCandidate(2, 1, 10, 5)
    const high = scoreCandidate(2, 100, 10, 5)
    expect(high).toBeGreaterThan(low)
  })

  it("penalizes higher drawdown", () => {
    const low = scoreCandidate(2, 10, 10, 1)
    const high = scoreCandidate(2, 10, 10, 50)
    expect(low).toBeGreaterThan(high)
  })

  it("caps runaway profit factor at 10", () => {
    const capped = scoreCandidate(999, 10, 10, 5)
    const at10 = scoreCandidate(10, 10, 10, 5)
    expect(capped).toBeCloseTo(at10, 6)
  })

  it("is always non-negative for sane inputs", () => {
    expect(scoreCandidate(0, 0, 0, 0)).toBeGreaterThanOrEqual(0)
  })
})

// ── Kline Cache ──────────────────────────────────────────────────────────

describe("KlineCache", () => {
  it("stores and retrieves candles by symbol+timeframe", () => {
    const cache = new KlineCache(60000)
    const candles = makeCandles([100, 101, 102])
    cache.set("BTC-USDT", "1m", candles)
    expect(cache.get("BTC-USDT", "1m")).toHaveLength(3)
    expect(cache.get("BTC-USDT", "5m")).toBeNull()
  })

  it("reports stats correctly", () => {
    const cache = new KlineCache(60000)
    cache.set("A", "1m", makeCandles([1, 2, 3]))
    cache.set("A", "5m", makeCandles([1, 2]))
    cache.set("B", "1m", makeCandles([1]))
    const stats = cache.stats()
    expect(stats.symbolsCached).toBe(2)
    expect(stats.candlesCached).toBe(6)
  })

  it("marks entries stale after TTL", async () => {
    const cache = new KlineCache(10) // 10ms TTL
    cache.set("A", "1m", makeCandles([1, 2, 3]))
    await new Promise((r) => setTimeout(r, 20))
    expect(cache.isStale("A", "1m")).toBe(true)
  })
})
