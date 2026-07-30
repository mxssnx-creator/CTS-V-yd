import { NextResponse } from "next/server"
import { getRangeOptimizerEngine } from "@/lib/range-optimizer/optimizer-engine"

export const dynamic = "force-dynamic"

/** POST /api/range-optimizer/stop — stops the optimizer and persists progress. */
export async function POST() {
  try {
    const engine = getRangeOptimizerEngine()
    await engine.stop()
    return NextResponse.json({ success: true, progress: engine.getProgress() })
  } catch (error) {
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : "Failed to stop optimizer" },
      { status: 500 },
    )
  }
}
