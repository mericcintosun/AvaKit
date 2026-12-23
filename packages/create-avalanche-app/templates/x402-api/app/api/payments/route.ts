/** The payments this server has settled since it started, newest first. Free. */

import { NextResponse } from "next/server";
import { recentPayments } from "@/lib/x402";

export const dynamic = "force-dynamic";

export function GET(): NextResponse {
  return NextResponse.json({ payments: recentPayments() });
}
