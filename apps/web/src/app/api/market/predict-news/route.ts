import { NextResponse } from "next/server";
import { apiBaseUrl } from "@/lib/paths";

export const dynamic = "force-dynamic";

const API_TIMEOUT_MS = 26_000;
const DISCLAIMER = "FR-10: Research Analytics Only • Non-Advisory";

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { status: "unavailable", reason: "Body JSON tidak valid.", disclaimer: DISCLAIMER },
      { status: 400 }
    );
  }

  try {
    const upstream = await fetch(`${apiBaseUrl()}/api/v1/analytics/predict-news`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    const payload = await upstream.json();
    return NextResponse.json(
      { ...payload, disclaimer: DISCLAIMER },
      { status: upstream.status }
    );
  } catch {
    return NextResponse.json(
      {
        status: "unavailable",
        reason: "API prediksi berita tidak dapat dihubungi.",
        disclaimer: DISCLAIMER,
      },
      { status: 503 }
    );
  }
}
