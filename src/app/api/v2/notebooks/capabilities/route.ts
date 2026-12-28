import { NextRequest, NextResponse } from "next/server";
import {
  NOTEBOOK_HEADERS,
  requireNotebookSession,
} from "@/lib/notebooks/auth";
import { getNotebookCapabilities } from "@/lib/notebooks/paper-grading";

export const runtime = "nodejs";

/**
 * Reports real server Notebook AI capabilities (strictly honest — `visionAvailable` is true
 * ONLY when an enabled server AI provider supports multimodal vision).
 */
export async function GET(request: NextRequest) {
  const session = await requireNotebookSession(request);
  if (!session.ok) return session.response;

  const caps = getNotebookCapabilities();
  return NextResponse.json(
    {
      ok: true,
      visionAvailable: caps.visionAvailable,
      visionProvider: caps.visionProvider,
    },
    { headers: NOTEBOOK_HEADERS },
  );
}
