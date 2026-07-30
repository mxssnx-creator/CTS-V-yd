/**
 * Volatility Selector
 *
 * Ranks exchange symbols by last-1h volatility and returns the top N.
 * Volatility = (high1h - low1h) / low1h × 100, computed from 1m klines
 * (last 60 candles) so it reflects the current market, not 24h averages.
 *
 * All exchange calls go through the shared rate limiter.
 */

import type { Candle, VolatileSymbol } from "./types"

export interface KlineFetcher {
  getOHLCV(
    symbol: string,
    timeframe: string,
    limit: number,
  ): Promise<Candle[] | null>
}

/** Common USDT perpetual universe fallback when no live list is available. */
const FALLBACK_UNIVERSE = [
  "BTC-USDT", "ETH-USDT", "SOL-USDT", "XRP-USDT", "DOGE-USDT",
  "BNB-USDT", "ADA-USDT", "AVAX-USDT", "LINK-USDT", "TON-USDT",
  "TRX-USDT", "DOT-USDT", "MATIC-USDT", "LTC-USDT", "BCH-USDT",
  "NEAR-USDT", "ATOM-USDT", "UNI-USDT", "APT-USDT", "ARB-USDT",
  "OP-USDT", "FIL-USDT", "INJ-USDT", "SUI-USDT", "PEPE-USDT",
]

export interface SymbolListProvider {
  listSymbols(): Promise<string[]>
}

/**
 * Compute volatility % from a set of 1m candles (most recent window).
 */
export function computeVolatility(candles: Candle[]): {
  volatility: number
  priceChange: number
  lastPrice: number
} {
  if (!candles || candles.length === 0) {
    return { volatility: 0, priceChange: 0, lastPrice: 0 }
  }
  let high = -Infinity
  let low = Infinity
  for (const c of candles) {
    if (c.high > high) high = c.high
    if (c.low < low) low = c.low
  }
  const first = candles[0]
  const last = candles[candles.length - 1]
  const volatility = low > 0 ? ((high - low) / low) * 100 : 0
  const priceChange = first.open > 0 ? ((last.close - first.open) / first.open) * 100 : 0
  return { volatility, priceChange, lastPrice: last.close }
}

/**
 * Select the top `count` most volatile symbols by last-1h window.
 *
 * @param fetcher      kline fetcher (rate-limited connector)
 * @param count        how many symbols to return (default 8)
 * @param windowMin    volatility window in minutes (default 60)
 * @param universe     optional explicit symbol list; falls back to provider/default
 * @param provider     optional live symbol list provider
 * @param onApiCall    callback incremented per exchange call (progress tracking)
 */
export async function selectTopVolatileSymbols(
  fetcher: KlineFetcher,
  count = 8,
  windowMin = 60,
  universe?: string[],
  provider?: SymbolListProvider,
  onApiCall?: () => void,
): Promise<VolatileSymbol[]> {
  let symbols = universe
  if (!symbols || symbols.length === 0) {
    if (provider) {
      try {
        symbols = await provider.listSymbols()
      } catch {
        symbols = FALLBACK_UNIVERSE
      }
    } else {
      symbols = FALLBACK_UNIVERSE
    }
  }

  const scored: Array<{
    symbol: string
    volatility: number
    priceChange: number
    lastPrice: number
  }> = []

  // Batched fetch with small concurrency to respect rate limits.
  // 1m klines × windowMin candles per symbol.
  const CONCURRENCY = 3
  for (let i = 0; i < symbols.length; i += CONCURRENCY) {
    const batch = symbols.slice(i, i + CONCURRENCY)
    const results = await Promise.all(
      batch.map(async (symbol) => {
        onApiCall?.()
        const candles = await fetcher.getOHLCV(symbol, "1m", windowMin).catch(() => null)
        if (!candles || candles.length < 10) return null
        const { volatility, priceChange, lastPrice } = computeVolatility(candles)
        return { symbol, volatility, priceChange, lastPrice }
      }),
    )
    for (const r of results) if (r) scored.push(r)
  }

  scored.sort((a, b) => b.volatility - a.volatility)

  return scored.slice(0, count).map((s, idx) => ({
    symbol: s.symbol,
    volatility1h: s.volatility,
    priceChange1h: s.priceChange,
    lastPrice: s.lastPrice,
    rank: idx + 1,
  }))
}
