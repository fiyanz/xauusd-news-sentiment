"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink, RefreshCw, Sparkles } from "lucide-react";
import {
  ActionButton,
  Badge,
  DataRow,
  DockBody,
  EmptyNote,
  Footnote,
  InfoHint,
  Section,
  Stat,
  TabToolbar,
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
  { id: "", label: "Semua" },
  { id: "commodities", label: "Emas" },
  { id: "economy_monetary", label: "Bank Sentral" },
  { id: "economy_macro", label: "Inflasi & Makro" },
  { id: "forex", label: "Dolar USD" },
];

const TOPIC_LABELS: Record<string, string> = {
  commodities: "Emas",
  economy_monetary: "Bank Sentral",
  economy_macro: "Inflasi & Makro",
  forex: "Dolar USD",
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
  if (score == null) return "Netral";
  const formatted = `${score > 0 ? "+" : ""}${score.toFixed(2)}`;
  if (score >= 0.05) return `Positif (${formatted})`;
  if (score <= -0.05) return `Negatif (${formatted})`;
  return "Netral (0.00)";
}

function signalTone(signal?: string): Tone {
  if (signal === "BULLISH") return "blue";
  if (signal === "BEARISH") return "red";
  return "yellow";
}

function signalLabelId(signal?: string): string {
  if (signal === "BULLISH") return "Menguat (Bullish)";
  if (signal === "BEARISH") return "Melemah (Bearish)";
  return "Datar (Netral)";
}

function formatWibShort(iso: string | null): string {
  if (!iso) return "--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  const wib = new Date(d.getTime() + 7 * 3600_000);
  const day = String(wib.getUTCDate()).padStart(2, "0");
  const mon = BULAN_ID[wib.getUTCMonth()] ?? "";
  const hhmmWib = wib.toISOString().slice(11, 16);
  const hhmmUtc = d.toISOString().slice(11, 16);
  return `${day} ${mon} · ${hhmmWib} WIB (${hhmmUtc} UTC)`;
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

export function NewsPanel({ livePrice }: { livePrice: number | null }) {
  const [topic, setTopic] = useState("");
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
      const qs = new URLSearchParams({ limit: "25" });
      if (selectedTopic) qs.set("topic", selectedTopic);
      const res = await fetch(`/api/market/news?${qs.toString()}`, {
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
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
    loadNews(topic);
    const timer = setInterval(() => {
      loadNews(topic, true);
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
    submitPredict(
      { articles: batch },
      `Ringkasan otomatis ${batch.length} berita terbaru · ${formatWibShort(top.timePublishedUtc)}`
    );
  }, [articles, submitPredict]);

  const runPredict = async (title: string, summary: string) => {
    const cleanTitle = title.trim();
    const cleanSummary = summary.trim();
    if (!cleanTitle && !cleanSummary) return;
    await submitPredict({ title: cleanTitle, summary: cleanSummary }, "Simulasi artikel pilihan");
  };

  return (
    <>
      <TabToolbar
        title="Berita & Analisis Sentimen"
        meta={
          <div className="flex flex-wrap items-center gap-1">
            {TOPICS.map((t) => (
              <button
                key={t.id || "all"}
                onClick={() => setTopic(t.id)}
                className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors ${
                  topic === t.id
                    ? "bg-ex-blue text-white"
                    : "text-ex-muted hover:text-ex-text hover:bg-ex-panel"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        }
        actions={
          <ActionButton onClick={() => loadNews(topic)} title="Muat ulang berita">
            <RefreshCw className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Muat ulang</span>
          </ActionButton>
        }
      />
      <DockBody>
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] gap-6">
          {/* Kiri: Daftar Berita */}
          <Section
            first
            label={`Feed berita terbaru (${articles.length})`}
            subtitle="Daftar artikel pasar emas & makro terbaru dengan label sentimen otomatis."
            hint="Setiap artikel diberi skor VADER (-1 negatif s.d. +1 positif) dan dikelompokkan ke topik makro terkait (Emas, Bank Sentral, Inflasi, Dolar AS)."
          >
            {feedStatus === "loading" ? (
              <EmptyNote>Memuat berita terbaru...</EmptyNote>
            ) : feedStatus === "unavailable" ? (
              <EmptyNote>{feedReason || "Feed berita tidak tersedia."}</EmptyNote>
            ) : articles.length === 0 ? (
              <EmptyNote>Belum ada artikel untuk topik ini.</EmptyNote>
            ) : (
              <div className="divide-y divide-ex-border/50 max-h-[320px] overflow-y-auto dock-scroll pr-1">
                {articles.map((art) => {
                  const showSummary = !isRedundantSummary(art.title, art.summary);
                  const cleanTopics = (art.topics ?? [])
                    .map((t) => TOPIC_LABELS[t] ?? t)
                    .slice(0, 2);

                  return (
                    <div
                      key={art.id}
                      className="py-2.5 flex items-start justify-between gap-3 hover:bg-ex-surface/60 rounded-md px-2 transition-colors"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-ex-muted tabular-nums">
                          <span>{formatWibShort(art.timePublishedUtc)}</span>
                          {art.publisher && (
                            <span className="truncate max-w-[140px] text-ex-text/80">
                              {art.publisher}
                            </span>
                          )}
                          <Badge
                            tone={sentimentTone(art.sentimentScore)}
                            title={
                              art.sentimentScore != null
                                ? `Skor VADER teks (-1 s.d. +1): ${art.sentimentScore.toFixed(3)}`
                                : undefined
                            }
                          >
                            {sentimentBadgeText(art.sentimentScore)}
                          </Badge>
                          {cleanTopics.map((topicLabel) => (
                            <span
                              key={topicLabel}
                              className="text-[10px] px-1.5 py-0.5 rounded bg-white/[0.04] text-ex-muted"
                            >
                              {topicLabel}
                            </span>
                          ))}
                        </div>

                        {(() => {
                          const safeUrl = safeExternalUrl(art.url);
                          return safeUrl ? (
                            <a
                              href={safeUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="group inline-flex items-start gap-1 text-xs font-medium text-ex-text hover:text-ex-blue leading-snug select-text break-words transition-colors"
                            >
                              <span>{art.title}</span>
                              <ExternalLink className="w-3 h-3 mt-0.5 shrink-0 opacity-0 group-hover:opacity-80 transition-opacity" />
                            </a>
                          ) : (
                            <p className="text-xs font-medium text-ex-text leading-snug select-text break-words">
                              {art.title}
                            </p>
                          );
                        })()}

                        {showSummary && art.summary && (
                          <p className="text-[11px] text-ex-muted line-clamp-2 leading-relaxed select-text">
                            {art.summary}
                          </p>
                        )}
                      </div>

                      <div className="shrink-0 pt-0.5">
                        <ActionButton
                          onClick={() => {
                            const nextSummary = showSummary && art.summary ? art.summary : "";
                            setTitleInput(art.title);
                            setSummaryInput(nextSummary);
                            runPredict(art.title, nextSummary);
                          }}
                          title="Analisis sentimen & topik makro artikel ini"
                        >
                          Uji
                        </ActionButton>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Section>

          {/* Kanan: Analisis Sentimen & Topik Berita */}
          <Section
            first
            label="Analisis Sentimen & Topik Berita"
            subtitle="Evaluasi nada berita (positif, negatif, atau netral) serta topik makro yang terpengaruh."
            hint="Analisis sentimen membaca kata kunci & konteks headline untuk mengukur sentimen pasar, bukan menentukan target harga jangka pendek."
            className="lg:border-t-0 lg:mt-0 lg:pt-0 lg:border-l lg:border-ex-border lg:pl-6"
          >
            <div className="space-y-2.5">
              <input
                type="text"
                value={titleInput}
                onChange={(e) => setTitleInput(e.target.value)}
                placeholder="Tulis judul berita atau klik 'Uji' di daftar..."
                className="w-full rounded-md bg-ex-bg border border-ex-border px-3 py-2 text-xs text-ex-text placeholder:text-ex-muted/70 focus:outline-none focus:border-ex-blue select-text"
              />
              <textarea
                rows={2}
                value={summaryInput}
                onChange={(e) => setSummaryInput(e.target.value)}
                placeholder="Ringkasan isi berita (opsional)..."
                className="w-full rounded-md bg-ex-bg border border-ex-border px-3 py-2 text-xs text-ex-text placeholder:text-ex-muted/70 focus:outline-none focus:border-ex-blue select-text resize-none"
              />
              <div className="flex items-center justify-between gap-2">
                <ActionButton
                  variant="primary"
                  disabled={predicting || (!titleInput.trim() && !summaryInput.trim())}
                  onClick={() => runPredict(titleInput, summaryInput)}
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>{predicting ? "Menganalisis..." : "Analisis Sentimen"}</span>
                </ActionButton>
                <span className="text-[11px] text-ex-muted">
                  {livePrice != null ? `Spot: $${livePrice.toFixed(2)} · ` : ""}VADER &amp; topik makro
                </span>
              </div>
            </div>

            {predResult && (
              <div className="mt-4 pt-4 border-t border-ex-border">
                {predSourceNote && (
                  <div className="mb-2 text-[11px] text-ex-muted">{predSourceNote}</div>
                )}
                {predResult.status === "success" ? (
                  <div className="space-y-3">
                    {(() => {
                      const sc = predResult.mean_sentiment_score ?? 0;
                      const sentSignal =
                        sc >= 0.05 ? "BULLISH" : sc <= -0.05 ? "BEARISH" : "NEUTRAL";
                      const sentHeadline =
                        sc >= 0.05
                          ? "Sentimen Positif (Mendukung Emas)"
                          : sc <= -0.05
                          ? "Sentimen Negatif (Menekan Emas)"
                          : "Sentimen Netral";
                      return (
                        <Stat
                          label="Hasil Analisis Sentimen Berita"
                          value={sentHeadline}
                          tone={signalTone(sentSignal)}
                          size="xl"
                          sub={`Nada teks berbasis leksikon VADER & deteksi topik makro (${predResult.confidence_pct != null ? `kekuatan sinyal ${predResult.confidence_pct}%` : "analisis teks"}).`}
                        />
                      );
                    })()}
                    <div>
                      <DataRow
                        label={
                          <span className="inline-flex items-center gap-1">
                            <span>Skor sentimen rata-rata (VADER)</span>
                            <InfoHint
                              title="Skor Sentimen VADER"
                              text="Rentang -1,00 (sangat negatif) hingga +1,00 (sangat positif). Nilai di atas +0,05 condong mendukung emas, di bawah -0,05 menekan emas."
                            />
                          </span>
                        }
                      >
                        {predResult.mean_sentiment_score != null
                          ? `${predResult.mean_sentiment_score >= 0 ? "+" : ""}${predResult.mean_sentiment_score.toFixed(3)}`
                          : "n/a"}
                      </DataRow>
                      <DataRow label="Topik makro terdeteksi">
                        {predResult.matched_topics && predResult.matched_topics.length > 0
                          ? predResult.matched_topics
                              .map((t) => TOPIC_LABELS[t] ?? t)
                              .join(", ")
                          : "Umum"}
                      </DataRow>
                      <DataRow label="Klasifikasi berita vs arah pasar">
                        {predResult.sentiment_label ?? signalLabelId(predResult.signal)}
                      </DataRow>
                    </div>
                    <Footnote>
                      Sentimen berita berfungsi sebagai konteks tambahan di luar rilis data makro utama dan bukan saran transaksi otomatis.
                    </Footnote>
                  </div>
                ) : (
                  <EmptyNote>{predResult.reason ?? "Analisis sentimen belum tersedia."}</EmptyNote>
                )}
              </div>
            )}
          </Section>
        </div>
      </DockBody>
    </>
  );
}

export default NewsPanel;
