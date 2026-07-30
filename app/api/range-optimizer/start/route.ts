import { NextResponse } from "next/server"
import { getRangeOptimizerEngine } from "@/lib/range-optimizer/optimizer-engine"
import { createBingXFetcher } from "@/lib/range-optimizer/bingx-fetcher"
import { DEFAULT_OPTIMIZER_CONFIG, type OptimizerConfig } from "@/lib/range-optimizer/types"

export const dynamic = "force-dynamic"

/**
 * POST /api/range-optimizer/start
 * Starts the continuous TP/SL/Trailing range optimizer (unlimited runtime).
 * Body may override any OptimizerConfig field.
 */
export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as Partial<OptimizerConfig>
    const config: Partial<OptimizerConfig> = { ...DEFAULT_OPTIMIZER_CONFIG, ...body }

    const fetcher = createBingXFetcher()
    const engine = getRangeOptimizerEngine(fetcher, undefined, config)

    if (engine.isRunning()) {
      return NextResponse.json(
        { success: false, error: "Optimizer already running", progress: engine.getProgress() },
        { status: 409 },
      )
    }

    await engine.restoreBest()
    await engine.start()

    return NextResponse.json({ success: true, progress: engine.getProgress() })
  } catch (error) {
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : "Failed to start optimizer" },
      { status: 500 },
    )
  }
}
