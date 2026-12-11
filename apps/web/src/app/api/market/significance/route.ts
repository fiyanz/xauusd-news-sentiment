import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";

import { apiBaseUrl, sentimentDataPath } from "@/lib/paths";

export const dynamic = "force-dynamic";

const API_TIMEOUT_MS = 14_000;
const DISCLAIMER = "FR-10: Research Analytics Only • Non-Advisory";

function findSignificanceFile(): string | null {
  const candidates = [
    path.resolve(process.cwd(), "../../services/sentiment-analysis/reports/significance.json"),
    path.resolve(process.cwd(), "services/sentiment-analysis/reports/significance.json"),
    sentimentDataPath("reports/significance.json"),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Signifikansi statistik model (reports/significance.json):
 * 1) Query API internal (/api/v1/analytics/significance -> sentiment service)
 * 2) Fallback baca file lokal reports/significance.json (dev tanpa API)
 * 3) Unavailable — tidak ada angka bawaan.
 */
export async function GET() {
  try {
    const apiRes = await fetch(`${apiBaseUrl()}/api/v1/analytics/significance`, {
      cache: "no-store",
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (apiRes.ok) {
      const data = await apiRes.json();
      if (data?.status === "ok" && data?.significance) {
        return NextResponse.json({
          status: "ok",
          significance: data.significance,
          disclaimer: DISCLAIMER,
        });
      }
    }
  } catch {}

  const filePath = findSignificanceFile();

  if (!filePath) {
    return NextResponse.json({
      status: "unavailable",
      reason: "reports/significance.json belum tersedia.",
      significance: null,
      disclaimer: DISCLAIMER,
    });
  }

  try {
    const significance = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    return NextResponse.json({
      status: "ok",
      significance,
      disclaimer: DISCLAIMER,
    });
  } catch {
    return NextResponse.json({
      status: "unavailable",
      reason: "reports/significance.json tidak bisa dibaca.",
      significance: null,
      disclaimer: DISCLAIMER,
    });
  }
}
