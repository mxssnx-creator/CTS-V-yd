/**
 * Kline Cache
 *
 * Caches 8h of 1m and 5m klines per selected symbol with TTL-based refresh.
 * Refresh is staggered and rate-limit aware: only a few symbols are refetched
 * per engine cycle so the 500ms loop never bursts the exchange API.
 */

import type { Candle, OptimizerTimeframe } from "./types"
import type { KlineFetcher } from "./volatility-selector"

interface CacheEntry {
  candles: Candle[]
  fetchedAt: number
}

export class KlineCache {
  private cache = new Map<string, CacheEntry>() // key: `${symbol}:${timeframe}`
  private refreshMs: number

  constructor(refreshMs: number) {
    this.refreshMs = refreshMs
  }

  private key(symbol: string, timeframe: OptimizerTimeframe): string {
    return `${symbol}:${timeframe}`
  }

  get(symbol: string, timeframe: OptimizerTimeframe): Candle[] | null {
    const entry = this.cache.get(this.key(symbol, timeframe))
    return entry ? entry.candles : null
  }

  isStale(symbol: string, timeframe: OptimizerTimeframe, now = Date.now()): boolean {
    const entry = this.cache.get(this.key(symbol, timeframe))
    if (!entry) return true
    return now - entry.fetchedAt >= this.refreshMs
  }

  set(symbol: string, timeframe: OptimizerTimeframe, candles: Candle[]): void {
    this.cache.set(this.key(symbol, timeframe), { candles, fetchedAt: Date.now() })
  }

  /** Symbols×timeframes currently stale and due for refresh. */
  staleKeys(symbols: string[], timeframes: OptimizerTimeframe[], now = Date.now()): Array<{ symbol: string; timeframe: OptimizerTimeframe }> {
    const out: Array<{ symbol: string; timeframe: OptimizerTimeframe }> = []
    for (const symbol of symbols) {
      for (const tf of timeframes) {
        if (this.isStale(symbol, tf, now)) out.push({ symbol, timeframe: tf })
      }
    }
    return out
  }

  /**
   * Refresh up to `maxFetches` stale entries. Returns number of API calls made.
   * Klines are fetched with enough candles to cover `hours` of the timeframe.
   */
  async refreshStale(
    fetcher: KlineFetcher,
    symbols: string[],
    timeframes: OptimizerTimeframe[],
    hours: number,
    maxFetches: number,
    onApiCall?: () => void,
  ): Promise<number> {
    const stale = this.staleKeys(symbols, timeframes)
    let calls = 0
    for (const { symbol, timeframe } of stale) {
      if (calls >= maxFetches) break
      const minutesPerCandle = timeframe === "1m" ? 1 : 5
      const limit = Math.min(1000, Math.ceil((hours * 60) / minutesPerCandle) + 5)
      onApiCall?.()
      calls++
      const candles = await fetcher.getOHLCV(symbol, timeframe, limit).catch(() => null)
      if (candles && candles.length > 0) {
        // Ensure ascending timestamp order
        candles.sort((a, b) => a.timestamp - b.timestamp)
        this.set(symbol, timeframe, candles)
      }
    }
    return calls
  }

  stats(): { symbolsCached: number; candlesCached: number } {
    const symbolSet = new Set<string>()
    let candles = 0
    for (const [key, entry] of this.cache) {
      symbolSet.add(key.split(":")[0])
      candles += entry.candles.length
    }
    return { symbolsCached: symbolSet.size, candlesCached: candles }
  }

  clear(): void {
    this.cache.clear()
  }
}
