/**
 * BingX Fetcher Adapter
 *
 * Adapts the BingX connector to the optimizer's KlineFetcher /
 * SymbolListProvider interfaces. Public kline endpoints need no auth, but we
 * use the connector (with env credentials when present) so all calls flow
 * through the shared rate limiter.
 */

import { BingXConnector } from "@/lib/exchange-connectors/bingx-connector"
import { readBingxCredentialsFromEnv } from "@/lib/env-credentials"
import type { Candle } from "./types"
import type { KlineFetcher, SymbolListProvider } from "./volatility-selector"

let connector: BingXConnector | null = null

function getConnector(): BingXConnector {
  if (!connector) {
    const { apiKey, apiSecret } = readBingxCredentialsFromEnv()
    connector = new BingXConnector(
      {
        apiKey: apiKey || "",
        apiSecret: apiSecret || "",
        apiType: "perpetual_futures",
        isTestnet: false,
      },
      "bingx",
    )
  }
  return connector
}

export const bingxKlineFetcher: KlineFetcher = {
  async getOHLCV(symbol: string, timeframe: string, limit: number): Promise<Candle[] | null> {
    const conn = getConnector()
    const candles = await conn.getOHLCV(symbol, timeframe, limit)
    return candles
  },
}

/** Factory used by API routes to obtain the shared rate-limited kline fetcher. */
export function createBingXFetcher(): KlineFetcher {
  return bingxKlineFetcher
}

/**
 * Live symbol universe from BingX swap contracts. Falls back to the
 * selector's built-in universe when the contract list is unavailable.
 */
export const bingxSymbolProvider: SymbolListProvider = {
  async listSymbols(): Promise<string[]> {
    const conn = getConnector() as any
    // Prefer the connector's cached contract/instrument list when available
    if (typeof conn.getContracts === "function") {
      const contracts = await conn.getContracts().catch(() => null)
      if (Array.isArray(contracts) && contracts.length > 0) {
        return contracts
          .map((c: any) => c.symbol || c.name || "")
          .filter((s: string) => s.endsWith("-USDT"))
          .slice(0, 60)
      }
    }
    if (Array.isArray(conn.contracts) && conn.contracts.length > 0) {
      return conn.contracts
        .map((c: any) => c.symbol || c.name || "")
        .filter((s: string) => typeof s === "string" && s.endsWith("-USDT"))
        .slice(0, 60)
    }
    throw new Error("no live symbol list")
  },
}
