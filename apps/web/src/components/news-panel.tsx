"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, RefreshCw, Sparkles } from "lucide-react";
import {
  ActionButton,
  Badge,
  BentoCard,
  DockBody,
  EmptyNote,
  Footnote,
  KpiCard,
  type Tone,
} from "./dock-ui";

function safeExternalUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export interface NewsArticleItem {
  id: string;
  url: string;
  title: string;
  summary: string | null;
  publisher: string | null;
  sourceFeed: string | null;
  timePublishedUtc: string | null;
  sentimentScore: number | null;
  sentimentLabel: string | null;
  sentimentLm: number | null;
  topics: string[] | null;
}

interface NewsPredictionResult {
  status: string;
  reason?: string;
  model_champion?: string;
  signal?: string;
  sentiment_label?: string;
  predicted_return_pct?: number;
  predicted_target_price?: number;
  predicted_pips_delta?: string;
  confidence_pct?: number;
  mean_sentiment_score?: number;
  matched_topics?: string[];
  embedding_status?: string;
  news_delta_return_pct?: number;
  no_news_return_pct?: number;
  baseline_return_pct?: number | null;
  sentiment_adds_value?: boolean | null;
}

const TOPICS = [
  { id: "", label: "Semua Topik" },
  { id: "commodities", label: "Emas" },
  { id: "economy_monetary", label: "Bank Sentral" },
  { id: "economy_macro", label: "Inflasi & Makro" },
  { id: "forex", label: "Dolar USD" },
];

const TOPIC_LABELS: Record<string, string> = {
  commodities: "Commodities",
  economy_monetary: "Monetary Policy",
  economy_macro: "Inflation & Macro",
  forex: "USD / FX",
};

const BULAN_ID = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "Mei",
  "Jun",
  "Jul",
  "Agu",
  "Sep",
  "Okt",
  "Nov",
  "Des",
];

function sentimentTone(score: number | null | undefined): Tone {
  if (score == null) return "muted";
  if (score >= 0.05) return "blue";
  if (score <= -0.05) return "red";
  return "muted";
}

function sentimentBadgeText(score: number | null | undefined): string {
  if (score == null) return "Neutral";
  const formatted = `${score > 0 ? "+" : ""}${score.toFixed(2)}`;
  if (score >= 0.05) return `Bullish ${formatted}`;
  if (score <= -0.05) return `Bearish ${formatted}`;
  return `Neutral ${formatted}`;
}

function signalTone(signal?: string): Tone {
  if (signal === "BULLISH") return "blue";
  if (signal === "BEARISH") return "red";
  return "yellow";
}

function formatWibClock(iso: string | null): string {
  if (!iso) return "--:-- WIB";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  const wib = new Date(d.getTime() + 7 * 3600_000);
  const day = String(wib.getUTCDate()).padStart(2, "0");
  const mon = BULAN_ID[wib.getUTCMonth()] ?? "";
  return `${day} ${mon} · ${wib.toISOString().slice(11, 16)} WIB`;
}

function isRedundantSummary(title: string, summary: string | null): boolean {
  if (!summary) return true;
  const cleanTitle = title.replace(/\s*[-–|]\s*[^-–|]+$/, "").trim().toLowerCase();
  const cleanSummary = summary.trim().toLowerCase();
  if (!cleanSummary) return true;
  if (cleanTitle.length >= 16 && cleanSummary.startsWith(cleanTitle.slice(0, 24))) {
    return cleanSummary.length <= title.length + 35;
  }
  return false;
}

export function NewsPanel({
  livePrice,
  sentimentFilter = "all",
  onSentimentFilterChange,
}: {
  livePrice: number | null;
  sentimentFilter?: "all" | "bullish" | "bearish" | "neutral";
  onSentimentFilterChange?: (val: "all" | "bullish" | "bearish" | "neutral") => void;
}) {
  const [topic, setTopic] = useState("");
  const [internalSentFilter, setInternalSentFilter] = useState<
    "all" | "bullish" | "bearish" | "neutral"
  >("all");
  const activeSentFilter = onSentimentFilterChange ? sentimentFilter : internalSentFilter;
  const setSentFilter = onSentimentFilterChange ?? setInternalSentFilter;

  const [articles, setArticles] = useState<NewsArticleItem[]>([]);
  const [feedStatus, setFeedStatus] = useState<"loading" | "ok" | "unavailable">("loading");
  const [feedReason, setFeedReason] = useState<string | null>(null);

  const [titleInput, setTitleInput] = useState("");
  const [summaryInput, setSummaryInput] = useState("");
  const [predicting, setPredicting] = useState(false);
  const [predResult, setPredResult] = useState<NewsPredictionResult | null>(null);
  const [predSourceNote, setPredSourceNote] = useState<string | null>(null);

  const livePriceRef = useRef<number | null>(livePrice);
  livePriceRef.current = livePrice;
  const lastAutoTopIdRef = useRef<string | null>(null);

  const loadNews = useCallback(async (selectedTopic: string, silent = false) => {
    if (!silent) setFeedStatus("loading");
    try {
      const qs = new URLSearchParams({ limit: "30" });
      if (selectedTopic) qs.set("topic", selectedTopic);
      const res = await fetch(`/api/market/news?${qs.toString()}`, {
        cache: "no-store",
        signal: AbortSignal.timeout(12_000),
      });
      const json = await res.json();
      if (res.ok && json.status === "ok") {
        setArticles(json.articles || []);
        setFeedStatus("ok");
        setFeedReason(null);
      } else if (!silent) {
        setArticles([]);
        setFeedStatus("unavailable");
        setFeedReason(json.reason ?? "Feed berita belum tersedia.");
      }
    } catch {
      if (!silent) {
        setArticles([]);
        setFeedStatus("unavailable");
        setFeedReason("Gagal memuat feed berita.");
      }
    }
  }, []);

  useEffect(() => {
    lastAutoTopIdRef.current = null;
    void loadNews(topic);
    const timer = setInterval(() => {
      void loadNews(topic, true);
    }, 60_000);
    return () => clearInterval(timer);
  }, [topic, loadNews]);

  const submitPredict = useCallback(
    async (
      body: {
        title?: string;
        summary?: string;
        articles?: Array<{ title: string; summary: string; sentiment_score?: number | null }>;
      },
      sourceNote: string
    ) => {
      setPredicting(true);
      setPredResult(null);
      setPredSourceNote(sourceNote);
      try {
        const price = livePriceRef.current;
        const res = await fetch("/api/market/predict-news", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...body,
            ...(price !== null ? { current_gold_price: price } : {}),
          }),
          signal: AbortSignal.timeout(16_000),
        });
        const json = (await res.json()) as NewsPredictionResult;
        setPredResult(json);
      } catch {
        setPredResult({
          status: "unavailable",
          reason: "Layanan prediksi berita belum merespons.",
        });
      } finally {
        setPredicting(false);
      }
    },
    []
  );

  // Otomatis memprediksi 5 berita terbaru saat feed terbuka atau muncul berita baru.
  useEffect(() => {
    if (articles.length === 0) return;
    const top = articles[0]!;
    if (top.id === lastAutoTopIdRef.current) return;
    lastAutoTopIdRef.current = top.id;
    const batch = articles.slice(0, 5).map((a) => ({
      title: a.title,
      summary: isRedundantSummary(a.title, a.summary) ? "" : (a.summary ?? ""),
      sentiment_score: a.sentimentScore,
    }));
    void submitPredict(
      { articles: batch },
      `Batch ${batch.length} berita terbaru · ${formatWibClock(top.timePublishedUtc)}`
    );
  }, [articles, submitPredict]);

  const runPredict = async (title: string, summary: string) => {
    const cleanTitle = title.trim();
    const cleanSummary = summary.trim();
    if (!cleanTitle && !cleanSummary) return;
    await submitPredict({ title: cleanTitle, summary: cleanSummary }, "Simulasi artikel pilihan");
  };

  const filteredArticles = useMemo(() => {
    return articles.filter((art) => {
      const sc = art.sentimentScore ?? 0;
      if (activeSentFilter === "bullish") return sc >= 0.05;
      if (activeSentFilter === "bearish") return sc <= -0.05;
      if (activeSentFilter === "neutral") return sc > -0.05 && sc < 0.05;
      return true;
    });
  }, [articles, activeSentFilter]);

  const sentimentStats = useMemo(() => {
    const scored = articles.filter(
      (a): a is NewsArticleItem & { sentimentScore: number } =>
        typeof a.sentimentScore === "number" && Number.isFinite(a.sentimentScore)
    );
    const avg =
      scored.length > 0
        ? scored.reduce((acc, a) => acc + a.sentimentScore, 0) / scored.length
        : null;
    const topicCounts = new Map<string, number>();
    for (const art of articles) {
      for (const t of art.topics ?? []) {
        topicCounts.set(t, (topicCounts.get(t) ?? 0) + 1);
      }
    }
    let strongestTopic: string | null = null;
    let strongestCount = 0;
    for (const [k, cnt] of topicCounts.entries()) {
      if (cnt > strongestCount) {
        strongestTopic = k;
        strongestCount = cnt;
      }
    }
    return { avg, strongestTopic, strongestCount };
  }, [articles]);

  const avgText =
    sentimentStats.avg != null
      ? `${sentimentStats.avg >= 0 ? "+" : ""}${sentimentStats.avg.toFixed(2)} ${
          sentimentStats.avg >= 0.05
            ? "Bullish"
            : sentimentStats.avg <= -0.05
            ? "Bearish"
            : "Neutral"
        }`
      : "--";

  const predSignal = predResult?.signal ?? "NEUTRAL";
  const predScore = predResult?.mean_sentiment_score;

  return (
    <DockBody className="space-y-3">
      {/* Sub-filter topik + refresh cepat */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex rounded-lg border border-ui-border bg-ui-canvas p-0.5 text-[11px]">
            {(
              [
                { id: "all", label: "All" },
                { id: "bullish", label: "Bullish" },
                { id: "bearish", label: "Bearish" },
                { id: "neutral", label: "Neutral" },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setSentFilter(f.id)}
                className={`px-2 py-0.5 rounded-md font-medium transition-colors ${
                  activeSentFilter === f.id
                    ? "bg-ui-elevated text-ui-ink"
                    : "text-ui-ink-secondary hover:text-ui-ink"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div className="inline-flex flex-wrap gap-1">
            {TOPICS.map((t) => (
              <button
                key={t.id || "all"}
                type="button"
                onClick={() => setTopic(t.id)}
                className={`px-2 py-1 text-[11px] font-medium rounded-lg border transition-colors ${
                  topic === t.id
                    ? "bg-ui-elevated border-ui-border text-ui-ink"
                    : "border-transparent text-ui-ink-secondary hover:text-ui-ink hover:bg-ui-hover/60"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        <ActionButton onClick={() => void loadNews(topic)} title="Muat ulang feed berita">
          <RefreshCw className="w-3.5 h-3.5" />
          <span>Live Sync</span>
        </ActionButton>
      </div>

      {/* 4-Card KPI Strip (Aurum Page 02) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
        <KpiCard
          label="MARKET SENTIMENT"
          aside={<span className="text-[10px] font-mono text-ui-ink-muted">VADER</span>}
          value={avgText}
          tone={
            sentimentStats.avg == null
              ? "text"
              : sentimentStats.avg >= 0.05
              ? "blue"
              : sentimentStats.avg <= -0.05
              ? "red"
              : "text"
          }
          sub={articles.length > 0 ? `Rata-rata ${articles.length} headline` : "Menunggu feed"}
        />

        <KpiCard
          label="LIVE ARTICLES"
          aside={
            <span
              className={`w-2 h-2 rounded-full inline-block ${
                feedStatus === "ok" ? "bg-ui-bull" : "bg-ui-warn"
              }`}
            />
          }
          value={articles.length}
          sub="RSS + NewsAPI · Deduplicated"
        />

        <KpiCard
          label="4H SENTIMENT MODEL"
          aside={
            predResult?.confidence_pct != null ? (
              <span className="text-[11px] font-mono text-ui-warn">
                {Math.round(predResult.confidence_pct)}% conf
              </span>
            ) : null
          }
          value={
            predResult?.status === "success"
              ? predSignal === "BULLISH"
                ? "BULLISH"
                : predSignal === "BEARISH"
                ? "BEARISH"
                : "NEUTRAL"
              : "--"
          }
          tone={signalTone(predSignal)}
          sub={predResult?.model_champion ?? "VADER & topic classifier"}
        />

        <KpiCard
          label="STRONGEST TOPIC"
          aside={
            sentimentStats.strongestCount > 0 ? (
              <span className="text-[11px] font-mono text-ui-bull">
                {sentimentStats.strongestCount} hit
              </span>
            ) : null
          }
          value={
            sentimentStats.strongestTopic
              ? TOPIC_LABELS[sentimentStats.strongestTopic] ?? sentimentStats.strongestTopic
              : "--"
          }
          sub="Gold catalyst cluster"
        />
      </div>

      {/* Main 2-Column Bento */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,0.95fr)] gap-3">
        {/* Left: Live Curated News Feed */}
        <BentoCard
          title="Live Curated News Feed"
          aside={
            <span className="text-[11px] font-mono text-ui-ink-muted">
              URL validated · PostgreSQL
            </span>
          }
        >
          {feedStatus === "loading" ? (
            <EmptyNote>Memuat berita terbaru...</EmptyNote>
          ) : feedStatus === "unavailable" ? (
            <EmptyNote>{feedReason || "Feed berita tidak tersedia."}</EmptyNote>
          ) : filteredArticles.length === 0 ? (
            <EmptyNote>Belum ada artikel yang cocok dengan filter ini.</EmptyNote>
          ) : (
            <div className="space-y-2 max-h-[340px] overflow-y-auto dock-scroll pr-1">
              {filteredArticles.map((art) => {
                const showSummary = !isRedundantSummary(art.title, art.summary);
                const safeUrl = safeExternalUrl(art.url);

                return (
                  <div
                    key={art.id}
                    className="rounded-lg border border-ui-border-subtle bg-ui-canvas/60 hover:bg-ui-hover/40 px-3 py-2.5 flex items-center justify-between gap-3 transition-colors"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono tabular-nums text-ui-ink-muted">
                        <span>{formatWibClock(art.timePublishedUtc)}</span>
                        {art.publisher && (
                          <span className="px-1.5 py-0.5 rounded bg-ui-elevated border border-ui-border text-ui-ink-secondary truncate max-w-[120px]">
                            {art.publisher}
                          </span>
                        )}
                        <Badge tone={sentimentTone(art.sentimentScore)}>
                          {sentimentBadgeText(art.sentimentScore)}
                        </Badge>
                      </div>

                      {safeUrl ? (
                        <a
                          href={safeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="group inline-flex items-start gap-1 text-xs font-medium text-ui-ink hover:text-ui-bull leading-snug select-text break-words transition-colors"
                        >
                          <span>{art.title}</span>
                          <ExternalLink className="w-3 h-3 mt-0.5 shrink-0 opacity-0 group-hover:opacity-80 transition-opacity" />
                        </a>
                      ) : (
                        <p className="text-xs font-medium text-ui-ink leading-snug select-text break-words">
                          {art.title}
                        </p>
                      )}

                      {showSummary && art.summary && (
                        <p className="text-[11px] text-ui-ink-secondary line-clamp-1 leading-relaxed select-text">
                          {art.summary}
                        </p>
                      )}
                    </div>

                    <ActionButton
                      onClick={() => {
                        const nextSummary = showSummary && art.summary ? art.summary : "";
                        setTitleInput(art.title);
                        setSummaryInput(nextSummary);
                        void runPredict(art.title, nextSummary);
                      }}
                      title="Simulasikan dampak berita ini"
                    >
                      Simulate
                    </ActionButton>
                  </div>
                );
              })}
            </div>
          )}
        </BentoCard>

        {/* Right: Custom Impact Simulator */}
        <BentoCard
          title="Custom Impact Simulator"
          aside={
            <span className="text-[10px] font-mono text-ui-ink-muted">POST /predict-news</span>
          }
        >
          <div className="space-y-3">
            <div className="space-y-1">
              <label className="text-[10px] font-semibold uppercase tracking-wider text-ui-ink-muted block">
                Headline
              </label>
              <input
                type="text"
                value={titleInput}
                onChange={(e) => setTitleInput(e.target.value)}
                placeholder="Tulis judul berita atau klik 'Simulate'..."
                className="w-full rounded-lg bg-ui-canvas border border-ui-border px-3 py-2 text-xs text-ui-ink placeholder:text-ui-ink-muted focus:outline-none focus:border-ui-ink-secondary select-text"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[10px] font-semibold uppercase tracking-wider text-ui-ink-muted block">
                Optional Summary
              </label>
              <textarea
                rows={2}
                value={summaryInput}
                onChange={(e) => setSummaryInput(e.target.value)}
                placeholder="Ringkasan konteks makro (opsional)..."
                className="w-full rounded-lg bg-ui-canvas border border-ui-border px-3 py-2 text-xs text-ui-ink placeholder:text-ui-ink-muted focus:outline-none focus:border-ui-ink-secondary select-text resize-none"
              />
            </div>

            <button
              type="button"
              disabled={predicting || (!titleInput.trim() && !summaryInput.trim())}
              onClick={() => void runPredict(titleInput, summaryInput)}
              className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-ui-accent-bg text-ui-accent-ink py-2 px-3 text-xs font-semibold hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed transition-opacity"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>{predicting ? "Analyzing..." : "Analyze Sentiment & Impact"}</span>
            </button>

            {predResult && (
              <div className="rounded-lg border border-ui-border bg-ui-canvas/70 p-3 space-y-2">
                {predSourceNote && (
                  <div className="text-[10px] text-ui-ink-muted truncate">{predSourceNote}</div>
                )}
                {predResult.status === "success" ? (
                  <>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-ui-ink-muted">
                        Estimated Sentiment
                      </span>
                      <Badge tone={signalTone(predResult.signal)}>
                        {predResult.signal ?? "NEUTRAL"}
                      </Badge>
                    </div>
                    <div className="flex items-baseline justify-between gap-2">
                      <span
                        className={`text-lg font-semibold font-mono tabular-nums ${
                          predScore != null && predScore >= 0.05
                            ? "text-ui-bull"
                            : predScore != null && predScore <= -0.05
                            ? "text-ui-bear"
                            : "text-ui-ink"
                        }`}
                      >
                        {predScore != null
                          ? `VADER ${predScore >= 0 ? "+" : ""}${predScore.toFixed(3)}`
                          : predResult.sentiment_label ?? "Neutral"}
                      </span>
                      {predResult.confidence_pct != null && (
                        <span className="text-xs font-mono text-ui-ink-secondary">
                          Conf {Math.round(predResult.confidence_pct)}%
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-ui-ink-secondary">
                      Topics:{" "}
                      <span className="text-ui-ink">
                        {predResult.matched_topics && predResult.matched_topics.length > 0
                          ? predResult.matched_topics
                              .map((t) => TOPIC_LABELS[t] ?? t)
                              .join(", ")
                          : "General Macro"}
                      </span>
                    </div>
                  </>
                ) : (
                  <EmptyNote>{predResult.reason ?? "Analisis belum tersedia."}</EmptyNote>
                )}
              </div>
            )}
          </div>
        </BentoCard>
      </div>

      <Footnote>
        Skor sentimen VADER membantu membaca nada headline (-1 s/d +1) sebagai konteks tambahan; dampak terkuat XAU/USD tetap berasal dari rilis data makro terkalender.
      </Footnote>
    </DockBody>
  );
}

export default NewsPanel;
