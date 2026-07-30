import { NextResponse } from "next/server"
import { getRangeOptimizerEngine } from "@/lib/range-optimizer/optimizer-engine"

export const dynamic = "force-dynamic"

/**
 * GET /api/range-optimizer/results?symbol=BTC-USDT
 * Returns best TP/SL/Trailing configs. Optionally filtered by symbol.
 */
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const symbol = searchParams.get("symbol") ?? undefined
    const engine = getRangeOptimizerEngine()
    const all = engine.getBestConfigs()
    const results = symbol ? all.filter((r) => r.symbol === symbol) : all
    return NextResponse.json({
      success: true,
      count: results.length,
      results,
      progress: engine.getProgress(),
    })
  } catch (error) {
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : "Failed to get results" },
      { status: 500 },
    )
  }
}
