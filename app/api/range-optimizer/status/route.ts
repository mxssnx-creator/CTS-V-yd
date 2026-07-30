import { NextResponse } from "next/server"
import { getRangeOptimizerEngine } from "@/lib/range-optimizer/optimizer-engine"

export const dynamic = "force-dynamic"

/** GET /api/range-optimizer/status — live progress, phase, rate-limit stats. */
export async function GET() {
  try {
    const engine = getRangeOptimizerEngine()
    return NextResponse.json({ success: true, progress: engine.getProgress() })
  } catch (error) {
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : "Failed to get status" },
      { status: 500 },
    )
  }
}
