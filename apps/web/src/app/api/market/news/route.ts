import { NextResponse } from "next/server";
import fs from "node:fs";
import path from "node:path";

import { apiBaseUrl, sentimentDataPath } from "@/lib/paths";

export const dynamic = "force-dynamic";

const API_TIMEOUT_MS = 12_000;
const DISCLAIMER = "FR-10: Research Analytics Only • Non-Advisory";
const TAIL_BYTES = 512 * 1024;

const FEED_PUBLISHER_LABELS: Record<string, string> = {
  bloomberg_markets: "Bloomberg",
  cnbc_markets: "CNBC Markets",
  cnbc_business: "CNBC Business",
  marketwatch_top: "MarketWatch",
  wsj_markets: "WSJ Markets",
  ft_markets: "Financial Times",
  investing_com: "Investing.com",
  gnews_gold: "Google News",
  gnews_gold_prices: "Google News",
};

function stripHtml(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

function normalizeArticle(art: Record<string, unknown>): Record<string, unknown> {
  const sourceFeed = typeof art.sourceFeed === "string" ? art.sourceFeed : null;
  const rawPub = typeof art.publisher === "string" ? art.publisher.trim() : "";
  const publisher = rawPub || (sourceFeed ? FEED_PUBLISHER_LABELS[sourceFeed] ?? sourceFeed : null);
  return {
    ...art,
    title: stripHtml(art.title) ?? String(art.title ?? ""),
    summary: stripHtml(art.summary),
    publisher,
  };
}

function findCorpusPath(): string | null {
  const candidates = [
    path.resolve(process.cwd(), "../../services/sentiment-analysis/data/processed/news_corpus.jsonl"),
    path.resolve(process.cwd(), "services/sentiment-analysis/data/processed/news_corpus.jsonl"),
    sentimentDataPath("data/processed/news_corpus.jsonl"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function readCorpusTail(limit: number, topic: string) {
  const filePath = findCorpusPath();
  if (!filePath) return null;
  let fd: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    const size = stat.size;
    if (size === 0) return [];
    const start = Math.max(0, size - TAIL_BYTES);
    const len = size - start;
    const buf = Buffer.alloc(len);
    fd = fs.openSync(filePath, "r");
    fs.readSync(fd, buf, 0, len, start);
    const text = buf.toString("utf-8");
    const lines = text.split(/\r?\n/);
    if (start > 0) lines.shift(); // buang baris pertama terpotong

    const parsed: Array<Record<string, unknown>> = [];
    for (const raw of lines) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        const topics = Array.isArray(obj.topics) ? obj.topics : null;
        if (topic && (!topics || !topics.some((t) => String(t).includes(topic)))) {
          continue;
        }
        parsed.push(
          normalizeArticle({
            id: obj.id ?? obj.url ?? trimmed.slice(0, 24),
            url: obj.url ?? "",
            title: obj.title ?? "",
            summary: obj.summary ?? null,
            publisher: obj.publisher ?? null,
            sourceFeed: obj.source_feed ?? null,
            timePublishedUtc: obj.time_published ?? obj.time_published_utc ?? null,
            sentimentScore: obj.overall_sentiment_score ?? null,
            sentimentLabel: obj.overall_sentiment_label ?? null,
            sentimentLm: obj.sentiment_lm ?? null,
            topics,
          })
        );
      } catch {
        // Lewati baris rusak
      }
    }
    parsed.sort((a, b) =>
      String(b.timePublishedUtc ?? "").localeCompare(String(a.timePublishedUtc ?? ""))
    );
    return parsed.slice(0, limit);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const limit = Math.max(1, Math.min(Number(searchParams.get("limit")) || 30, 100));
  const topic = (searchParams.get("topic") ?? "").trim();

  const qs = new URLSearchParams({ limit: String(limit) });
  if (topic) qs.set("topic", topic);

  try {
    const apiRes = await fetch(`${apiBaseUrl()}/api/v1/news/latest?${qs.toString()}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (apiRes.ok) {
      const data = (await apiRes.json()) as { articles?: Array<Record<string, unknown>> };
      const articles = Array.isArray(data.articles)
        ? data.articles.map((art) => normalizeArticle(art))
        : [];
      return NextResponse.json({ ...data, articles, disclaimer: DISCLAIMER });
    }
  } catch {}

  const fallback = readCorpusTail(limit, topic);
  if (fallback !== null) {
    return NextResponse.json({
      status: "ok",
      source: "local-corpus-fallback",
      count: fallback.length,
      articles: fallback,
      disclaimer: DISCLAIMER,
    });
  }

  return NextResponse.json(
    {
      status: "unavailable",
      reason: "Feed berita tidak tersedia (API tidak merespons dan korpus lokal tidak ditemukan).",
      count: 0,
      articles: [],
      disclaimer: DISCLAIMER,
    },
    { status: 503 }
  );
}
