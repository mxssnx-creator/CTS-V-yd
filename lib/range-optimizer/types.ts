/**
 * TP/SL/Trailing Range Optimizer — Type Definitions
 *
 * Independent continuous optimization process that:
 *  - Selects the 8 most volatile symbols (last 1h) from the exchange
 *  - Fetches previous 8h of 1m and 5m klines per symbol
 *  - Simulates a grid of TP/SL/Trailing configurations with best-entry detection
 *  - Applies Block Strategy Overall with 1-12 blocks (volume scaling m(n) = 1 + (n-1) × ratio)
 *  - Ranks configurations by profit factor with min volume factor gating
 *  - Runs continuously at a 500ms interval with rate-limit respect
 */

export type OptimizerTimeframe = "1m" | "5m"

export interface Candle {
  timestamp: number
  open: number
  high: number
  low: number
  close: number
  volume: number
}

/** A single TP/SL/Trailing candidate configuration under evaluation. */
export interface RangeCandidate {
  id: string
  timeframe: OptimizerTimeframe
  takeProfitPct: number
  stopLossPct: number
  trailingEnabled: boolean
  trailStartPct: number // profit % at which trailing activates
  trailStopPct: number  // callback % from peak once trailing active
  blockCount: number    // 1-12 blocks (Block Strategy Overall)
  blockVolumeRatio: number // m(n) = 1 + (n-1) × ratio
}

/** Simulated trade produced by running a candidate over kline history. */
export interface SimulatedTrade {
  symbol: string
  side: "long" | "short"
  entryPrice: number
  exitPrice: number
  entryTime: number
  exitTime: number
  pnlPct: number          // price-move % (before volume multiplier)
  volumeMultiplier: number // block-scaled multiplier applied
  weightedPnlPct: number  // pnlPct × volumeMultiplier
  exitReason: "tp" | "sl" | "trailing" | "end"
  blockIndex: number      // which block (0-based) this trade belongs to
}

/** Aggregated metrics for one candidate over one symbol. */
export interface CandidateSymbolMetrics {
  symbol: string
  trades: number
  wins: number
  losses: number
  winRate: number
  grossProfitPct: number
  grossLossPct: number
  netPnlPct: number
  profitFactor: number
  maxDrawdownPct: number
  maxDrawdownTimeMin: number
  avgWinPct: number
  avgLossPct: number
  /** Effective volume deployed = sum of volume multipliers (min volume factor gate). */
  effectiveVolume: number
}

/** Full evaluation record for a candidate across all selected symbols. */
export interface CandidateEvaluation {
  candidate: RangeCandidate
  perSymbol: CandidateSymbolMetrics[]
  totalTrades: number
  aggregateProfitFactor: number
  aggregateWinRate: number
  aggregateNetPnlPct: number
  aggregateEffectiveVolume: number
  /** Passes min volume factor + min trades gates. */
  isValid: boolean
  invalidReason?: string
  score: number // ranking score (PF primary, volume-weighted)
  evaluatedAt: number
}

/** Best configuration selected per (timeframe, symbol). */
export interface BestConfig {
  symbol: string
  timeframe: OptimizerTimeframe
  candidate: RangeCandidate
  metrics: CandidateSymbolMetrics
  score: number
  selectedAt: number
}

/** Volatility-ranked symbol entry. */
export interface VolatileSymbol {
  symbol: string
  volatility1h: number   // (high-low)/low × 100 over last 1h
  priceChange1h: number
  lastPrice: number
  rank: number
}

/** Independent progress snapshot persisted to Redis. */
export interface OptimizerProgress {
  status: "idle" | "running" | "paused" | "stopped" | "error"
  phase:
    | "symbol_selection"
    | "kline_fetch"
    | "simulation"
    | "ranking"
    | "sleep"
  cycle: number                 // completed cycles (increments forever)
  startedAt: number
  lastCycleAt: number
  lastCycleDurationMs: number
  // Symbol selection
  symbolsSelected: string[]
  symbolVolatilities: Record<string, number>
  symbolsRefreshedAt: number
  // Kline cache
  klineSymbolsCached: number
  klineCandlesCached: number
  klinesRefreshedAt: number
  // Simulation
  candidatesTotal: number
  candidatesEvaluated: number
  candidatesValid: number
  evaluationsTotal: number      // lifetime evaluations (unlimited)
  // Results
  bestConfigsCount: number
  topProfitFactor: number
  topCandidateId: string
  // Rate limiting / control
  apiCallsThisCycle: number
  apiCallsTotal: number
  rateLimitWaits: number
  errorsTotal: number
  lastError: string
  // Config echo
  intervalMs: number
  minVolumeFactor: number
  minTrades: number
  blockRange: string // "1-12"
  updatedAt: number
}

/** Runtime configuration for the optimizer engine. */
export interface OptimizerConfig {
  intervalMs: number            // 500ms default
  symbolCount: number           // 8 default
  klineHours: number            // 8h default
  volatilityWindowMin: number   // 60min default
  minVolumeFactor: number       // MIN_VOLUME_FACTOR gate
  minTrades: number             // min trades for validity
  blockCountMin: number         // 1
  blockCountMax: number         // 12
  blockVolumeRatio: number      // default 0.5
  symbolRefreshMs: number       // re-rank symbols every N ms
  klineRefreshMs: number        // re-fetch klines every N ms
  timeframes: OptimizerTimeframe[]
  // TP/SL/Trailing grid
  tpGridPct: number[]
  slGridPct: number[]
  trailStartGridPct: number[]
  trailStopGridPct: number[]
  topConfigsPerSymbol: number   // best few configs kept per symbol
}

export const DEFAULT_OPTIMIZER_CONFIG: OptimizerConfig = {
  intervalMs: 500,
  symbolCount: 8,
  klineHours: 8,
  volatilityWindowMin: 60,
  minVolumeFactor: 0.1,
  minTrades: 3,
  blockCountMin: 1,
  blockCountMax: 12,
  blockVolumeRatio: 0.5,
  symbolRefreshMs: 5 * 60 * 1000,   // re-rank every 5 min
  klineRefreshMs: 60 * 1000,        // refresh klines every 1 min
  timeframes: ["1m", "5m"],
  // 1m/5m scalping grids (percent)
  tpGridPct: [0.3, 0.5, 0.8, 1.2, 1.6, 2.0, 2.5, 3.0],
  slGridPct: [0.2, 0.3, 0.5, 0.8, 1.2, 1.6],
  trailStartGridPct: [0.4, 0.6, 1.0, 1.5],
  trailStopGridPct: [0.2, 0.3, 0.5, 0.8],
  topConfigsPerSymbol: 3,
}
