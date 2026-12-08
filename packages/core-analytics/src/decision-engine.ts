import type {
  DecisionBias,
  DecisionSignalComponent,
  EVDecisionReport,
  OHLCV,
} from "@repo/types";
import { COMPLIANCE_DISCLAIMER_FR10 } from "@repo/types";
import { summarizeTechnicals } from "./technicals.js";

export interface DecisionMlInput {
  status?: string | null;
  predicted_return_pct?: number | null;
  threshold_pct?: number | null;
  confidence_pct?: number | null;
  sentiment_adds_value?: boolean | null;
  hit_ratio_sig?: number | null;
}

export interface DecisionNewsInput {
  avgSentimentScore?: number | null;
  articleCount?: number;
  relevantCount?: number;
}

export interface DecisionUpcomingForecastInput {
  eventCode: string;
  eventName: string;
  releaseTimestampUtc: string;
  expectedXauBias: "BULLISH" | "BEARISH" | "NEUTRAL";
  expectedMedianPips: number | null;
  predictedRangePips?: number | null;
  predictedPipsP10?: number | null;
  predictedPipsP90?: number | null;
  probDirectionPct: number | null;
  probBullishPct?: number | null;
  volatilityRegime?: string | null;
  directionAlignment?: string | null;
  macroTheoryBias?: string | null;
  edgeStatus: "strong" | "moderate" | "weak" | "baseline_only" | string;
  predictedSummary: string;
}

export interface DecisionCalendarInput {
  hoursToNextHighImpact?: number | null;
  nextEventCode?: string | null;
  nextEventName?: string | null;
  recentSurpriseZ?: number | null;
  eventStudyConsistencyPct?: number | null;
  eventStudyMeanPips?: number | null;
  upcomingForecast?: DecisionUpcomingForecastInput | null;
}

export interface DecisionCotInput {
  netPosition?: number | null;
  changeNet?: number | null;
  nonCommercialLong?: number | null;
  nonCommercialShort?: number | null;
}

export interface DecisionInputs {
  candles15m: OHLCV[];
  candles1h: OHLCV[];
  livePrice?: number | null;
  mlPrediction?: DecisionMlInput | null;
  newsSummary?: DecisionNewsInput | null;
  calendarSummary?: DecisionCalendarInput | null;
  cotReport?: DecisionCotInput | null;
  nowUtcIso?: string;
}

const MIN_EV_R_THRESHOLD = 0.15;
const EVENT_LOCKOUT_HOURS = 2.0;

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max);
}

/**
 * Mesin pengambil keputusan kuantitatif Expected Value (EV) untuk XAU/USD.
 * Menggabungkan 5 pilar data nyata secara deterministik; jika sumber gagal
 * (`unavailable`) tidak dikarang — bobot dialihkan ke komponen yang tersedia.
 */
export function evaluateExpectedValueDecision(input: DecisionInputs): EVDecisionReport {
  const nowUtcIso = input.nowUtcIso ?? new Date().toISOString();
  const tech1h = summarizeTechnicals(input.candles1h);
  const tech15m = summarizeTechnicals(input.candles15m);

  const entryRaw =
    (typeof input.livePrice === "number" && Number.isFinite(input.livePrice)
      ? input.livePrice
      : null) ??
    tech15m?.latestClose ??
    tech1h?.latestClose ??
    null;

  const atr14Raw =
    tech1h?.atr14 ?? (tech15m?.atr14 != null ? tech15m.atr14 * 2 : null);

  if (entryRaw === null || atr14Raw === null || atr14Raw <= 0) {
    return {
      status: "unavailable",
      reason: "Data candle Deriv XAU/USD belum cukup untuk menghitung ATR14 dan titik referensi.",
      bias: "WAIT",
      compositeScore: 0,
      confidencePct: 0,
      winProbability: 0.5,
      entryPrice: entryRaw,
      stopLoss: null,
      takeProfit: null,
      stopLossPips: null,
      takeProfitPips: null,
      riskReward: null,
      expectedValueR: null,
      expectedValuePips: null,
      atr14: atr14Raw,
      invalidationNote: "Menunggu histori candle minimal 15 bar untuk kalkulasi ATR14.",
      eventRiskWarning: null,
      components: [],
      generatedAtUtc: nowUtcIso,
      disclaimer: COMPLIANCE_DISCLAIMER_FR10,
    };
  }

  const entryPrice = Number(entryRaw.toFixed(2));
  const atr14 = Number(atr14Raw.toFixed(2));
  const components: DecisionSignalComponent[] = [];

  // 1. Prediksi Event Makro AI (Stage 1 -> Stage 2 Deep Learning)
  const cal = input.calendarSummary;
  const upForecast = cal?.upcomingForecast ?? null;
  const eventDlAvailable = upForecast !== null;
  let eventDlScore = 0;
  let eventDlSummary = "Proyeksi Event Makro AI belum tersedia.";
  if (upForecast) {
    const pips = upForecast.expectedMedianPips ?? 0;
    const rangeScale = Math.max((upForecast.predictedRangePips ?? 50) * 0.5, 25);
    const edgeDamp =
      upForecast.edgeStatus === "strong"
        ? 1.0
        : upForecast.edgeStatus === "moderate"
          ? 0.85
          : upForecast.edgeStatus === "weak"
            ? 0.55
            : 0.3;
    const isDivergent = upForecast.directionAlignment === "DIVERGENT_PRICED_IN";
    const divDamp = isDivergent ? 0.65 : 1.0;
    const rawLinear = clamp(pips / rangeScale, -0.9, 0.9);
    eventDlScore = Number((rawLinear * edgeDamp * divDamp).toFixed(3));
    const bandInfo =
      typeof upForecast.predictedPipsP10 === "number" &&
      typeof upForecast.predictedPipsP90 === "number"
        ? ` [${upForecast.predictedPipsP10 >= 0 ? "+" : ""}${upForecast.predictedPipsP10.toFixed(
            1
          )}..${upForecast.predictedPipsP90 >= 0 ? "+" : ""}${upForecast.predictedPipsP90.toFixed(1)}p]`
        : "";
    const volInfo = upForecast.volatilityRegime ? `, vol=${upForecast.volatilityRegime}` : "";
    const alignInfo = isDivergent ? ", divergen priced-in (dimoderasi)" : "";
    eventDlSummary = `Proyeksi ${upForecast.eventCode.toUpperCase()}: ${upForecast.predictedSummary} -> ΔXAU ${pips >= 0 ? "+" : ""}${pips.toFixed(1)}p${bandInfo}${volInfo} (edge=${upForecast.edgeStatus}${alignInfo})`;
  }
  components.push({
    name: "event_forecast_dl",
    label: "Prediksi Event Makro AI (DL)",
    weight: 0.3,
    score: eventDlScore,
    available: eventDlAvailable,
    summary: eventDlSummary,
  });

  // 2. Struktur Teknikal Multi-TF (MA20, BB20, RSI14, & Efficiency Ratio pada H1 & 15m)
  const refTech = tech1h ?? tech15m!;
  const techAvailable = refTech.sma20 !== null || refTech.rsi14 !== null;
  let techScore = 0;
  const techNotes: string[] = [];
  const er = refTech.efficiencyRatio;
  const slopeAtr = refTech.sma20SlopeAtr;
  const distAtr =
    refTech.sma20 !== null ? (entryPrice - refTech.sma20) / Math.max(atr14, 1) : 0;
  const isSidewaysRegime =
    er !== null &&
    er < 0.25 &&
    (slopeAtr === null || Math.abs(slopeAtr) < 0.35) &&
    Math.abs(distAtr) < 1.0 &&
    (refTech.rsi14 === null || (refTech.rsi14 >= 38 && refTech.rsi14 <= 62));

  if (techAvailable) {
    let acc = 0;
    let parts = 0;
    if (refTech.sma20 !== null) {
      acc += clamp(distAtr * 0.55, -1, 1);
      parts++;
      techNotes.push(entryPrice >= refTech.sma20 ? "Harga > MA20" : "Harga < MA20");
    }
    if (refTech.rsi14 !== null) {
      const r = refTech.rsi14;
      // Zona momentum sehat (52–68 bullish, 32–48 bearish); ekstrem >72 / <28 memoderasi arah.
      let rsiScore = 0;
      if (r > 72) rsiScore = -0.35;
      else if (r < 28) rsiScore = 0.35;
      else rsiScore = clamp((r - 50) / 22, -1, 1);
      acc += rsiScore;
      parts++;
      techNotes.push(`RSI14 ${r.toFixed(1)}`);
    }
    if (tech15m?.sma20 !== null && tech15m?.sma20 !== undefined) {
      const atr15mRef = Math.max(tech15m.atr14 ?? atr14 * 0.5, 1);
      const dist15m = ((entryPrice - tech15m.sma20) / atr15mRef) * 0.45;
      acc += clamp(dist15m, -0.6, 0.6);
      parts++;
      techNotes.push(entryPrice >= tech15m.sma20 ? "15m > MA20" : "15m < MA20");
    }
    const rawTech = parts > 0 ? clamp(acc / parts, -1, 1) : 0;
    const chopDamp = er !== null && er < 0.35 ? clamp(er / 0.35, 0.15, 1.0) : 1.0;
    techScore = Number((rawTech * chopDamp).toFixed(3));
    if (isSidewaysRegime && er !== null) {
      techNotes.push(`Sideways (ER ${er.toFixed(2)})`);
    }
  }
  components.push({
    name: "technicals",
    label: "Teknikal H1/15m (MA20·BB·RSI)",
    weight: 0.3,
    score: techScore,
    available: techAvailable,
    summary: techAvailable ? techNotes.join(" · ") : "Data indikator belum cukup.",
  });

  // 3. Risiko & Kejutan Kalender Makro
  const hoursLeft =
    cal?.hoursToNextHighImpact !== undefined && cal?.hoursToNextHighImpact !== null
      ? cal.hoursToNextHighImpact
      : null;
  const eventRiskBlocked =
    hoursLeft !== null && hoursLeft >= 0 && hoursLeft <= EVENT_LOCKOUT_HOURS;
  let eventRiskWarning: string | null = null;
  if (eventRiskBlocked) {
    eventRiskWarning = `Risiko volatilitas tinggi: ${cal?.nextEventCode ?? "Rilis Makro"} dijadwalkan dalam ${hoursLeft.toFixed(
      1
    )} jam — sistem menahan entry (WAIT).`;
  } else if (hoursLeft !== null && hoursLeft > EVENT_LOCKOUT_HOURS && hoursLeft <= 6) {
    eventRiskWarning = `Perhatian: ${cal?.nextEventCode ?? "Rilis Makro"} dalam ${hoursLeft.toFixed(
      1
    )} jam ke depan.`;
  }

  const macroAvailable =
    cal != null &&
    (eventRiskBlocked ||
      typeof cal.eventStudyMeanPips === "number" ||
      typeof cal.recentSurpriseZ === "number");
  let macroScore = 0;
  let macroSummary = "Belum ada data historis kejutan kalender aktif.";
  if (macroAvailable && cal) {
    const consistency = clamp((cal.eventStudyConsistencyPct ?? 50) / 100, 0, 1);
    if (typeof cal.eventStudyMeanPips === "number" && cal.eventStudyMeanPips !== 0) {
      const dir = cal.eventStudyMeanPips > 0 ? 1 : -1;
      macroScore = Number((dir * clamp(consistency, 0.2, 0.9)).toFixed(3));
      macroSummary = `Historis event rata-rata ${cal.eventStudyMeanPips > 0 ? "+" : ""}${cal.eventStudyMeanPips}p (konsistensi ${(consistency * 100).toFixed(0)}%)`;
    } else if (typeof cal.recentSurpriseZ === "number") {
      macroScore = Number(clamp(-cal.recentSurpriseZ / 3, -0.8, 0.8).toFixed(3));
      macroSummary = `Deviasi rilis terakhir Z=${cal.recentSurpriseZ >= 0 ? "+" : ""}${cal.recentSurpriseZ.toFixed(2)}σ`;
    } else if (eventRiskWarning) {
      macroSummary = eventRiskWarning;
    }
  }
  components.push({
    name: "macro_calendar",
    label: "Risiko & Kejutan Kalender Makro",
    weight: 0.15,
    score: macroScore,
    available: macroAvailable,
    summary: eventRiskWarning ?? macroSummary,
  });

  // 4. Sentimen Berita Terkini
  const news = input.newsSummary;
  const newsAvailable =
    Boolean(news) &&
    typeof news?.avgSentimentScore === "number" &&
    Number.isFinite(news.avgSentimentScore) &&
    (news.articleCount ?? 0) > 0;
  let newsScore = 0;
  let newsSummaryText = "Belum ada berita relevan terbaru.";
  if (newsAvailable && news) {
    const countFactor = clamp((news.relevantCount ?? news.articleCount ?? 1) / 4, 0.25, 1);
    newsScore = Number(clamp(news.avgSentimentScore! * 2 * countFactor, -1, 1).toFixed(3));
    newsSummaryText = `${news.articleCount} artikel (skor VADER rata-rata ${news.avgSentimentScore! >= 0 ? "+" : ""}${news.avgSentimentScore!.toFixed(2)})`;
  }
  components.push({
    name: "news_sentiment",
    label: "Sentimen Berita Terkini",
    weight: 0.15,
    score: newsScore,
    available: newsAvailable,
    summary: newsSummaryText,
  });

  // 5. Posisi Institusional CFTC COT
  const cot = input.cotReport;
  const cotAvailable =
    Boolean(cot) &&
    typeof cot?.netPosition === "number" &&
    Number.isFinite(cot.netPosition);
  let cotScore = 0;
  let cotSummary = "Data CFTC COT belum tersedia.";
  if (cotAvailable && cot) {
    const longC = cot.nonCommercialLong ?? 0;
    const shortC = cot.nonCommercialShort ?? 0;
    const total = longC + shortC;
    const ratioBias = total > 0 ? (longC - shortC) / total : cot.netPosition! > 0 ? 0.5 : -0.5;
    const flowBias =
      typeof cot.changeNet === "number"
        ? clamp(cot.changeNet / 20_000, -0.5, 0.5)
        : 0;
    cotScore = Number(clamp(ratioBias * 0.35 + flowBias * 0.65, -1, 1).toFixed(3));
    cotSummary = `Net ${cot.netPosition! >= 0 ? "+" : ""}${Math.round(cot.netPosition!).toLocaleString("en-US")} (Δ ${typeof cot.changeNet === "number" && cot.changeNet >= 0 ? "+" : ""}${cot.changeNet ?? 0})`;
  }
  components.push({
    name: "cot_institutional",
    label: "Posisi Institusional COT",
    weight: 0.1,
    score: cotScore,
    available: cotAvailable,
    summary: cotSummary,
  });

  // Agregasi berbobot di atas komponen yang tersedia
  const active = components.filter((c) => c.available);
  const activeWeightSum = active.reduce((s, c) => s + c.weight, 0);
  const compositeScore =
    activeWeightSum > 0
      ? Number(
          clamp(
            active.reduce((s, c) => s + c.weight * c.score, 0) / activeWeightSum,
            -1,
            1
          ).toFixed(3)
        )
      : 0;

  const absScore = Math.abs(compositeScore);
  const candidateBias: DecisionBias =
    absScore >= 0.22 ? (compositeScore > 0 ? "BULLISH" : "BEARISH") : "WAIT";

  // Level SL & TP berbasis ATR14 + proyeksi event makro AI
  const slDistance = clamp(1.5 * atr14, 4.0, 45.0);
  const eventMoveUsd =
    upForecast && typeof upForecast.expectedMedianPips === "number"
      ? Math.abs(upForecast.expectedMedianPips) / 10
      : 0;
  const tpDistance = clamp(Math.max(2.4 * atr14, eventMoveUsd * 1.4), slDistance * 1.5, 90.0);
  const riskReward = Number((tpDistance / slDistance).toFixed(2));

  // Probabilitas menang terkalibrasi (konservatif, tidak melebih-lebihkan)
  const edgeAdj =
    upForecast?.edgeStatus === "strong"
      ? 0.025
      : upForecast?.edgeStatus === "moderate"
        ? 0.015
        : 0;
  const winProbability = Number(
    clamp(0.46 + 0.15 * absScore * Math.min(activeWeightSum / 0.85, 1) + edgeAdj, 0.38, 0.65).toFixed(3)
  );
  const expectedValueR = Number((winProbability * riskReward - (1 - winProbability)).toFixed(3));
  const expectedValuePips = Number(
    ((winProbability * tpDistance - (1 - winProbability) * slDistance) * 10).toFixed(1)
  );
  const confidencePct = Number(
    clamp(absScore * 75 * Math.min(activeWeightSum / 0.85, 1), 5, 90).toFixed(1)
  );

  // Disiplin gerbang EV positif + event risk + sideways consolidation gate
  const sidewaysBlocked = isSidewaysRegime && Math.abs(eventDlScore) < 0.45;
  const passedGate =
    !eventRiskBlocked &&
    !sidewaysBlocked &&
    active.length >= 2 &&
    candidateBias !== "WAIT" &&
    expectedValueR > MIN_EV_R_THRESHOLD;

  const finalBias: DecisionBias = passedGate ? candidateBias : "WAIT";
  const dirSign = finalBias === "BULLISH" ? 1 : finalBias === "BEARISH" ? -1 : 0;

  const stopLoss =
    dirSign !== 0 ? Number((entryPrice - dirSign * slDistance).toFixed(2)) : null;
  const takeProfit =
    dirSign !== 0 ? Number((entryPrice + dirSign * tpDistance).toFixed(2)) : null;

  let invalidationNote = "Sinyal netral atau EV belum memadai; tunggu konfirmasi arah lebih jelas.";
  if (eventRiskBlocked) {
    invalidationNote = `Menahan entry hingga minimal 30–60 menit pasca rilis ${cal?.nextEventCode ?? "makro"}.`;
  } else if (sidewaysBlocked && er !== null) {
    invalidationNote = `Pasar XAU/USD sedang sideways/konsolidasi (Efficiency Ratio ${er.toFixed(2)}, tanpa tren terarah) — sistem menahan entry (WAIT) menunggu breakout yang terkonfirmasi.`;
  } else if (finalBias === "BULLISH" && stopLoss !== null) {
    invalidationNote = `Bias Bullish batal bila harga close menembus di bawah $${stopLoss.toFixed(2)} (1,5× ATR14).`;
  } else if (finalBias === "BEARISH" && stopLoss !== null) {
    invalidationNote = `Bias Bearish batal bila harga close menembus di atas $${stopLoss.toFixed(2)} (1,5× ATR14).`;
  } else if (expectedValueR <= MIN_EV_R_THRESHOLD || candidateBias === "WAIT") {
    invalidationNote = `Skor komposit (${compositeScore}) belum mencapai ambang arah minimum (±0,22) / EV +${MIN_EV_R_THRESHOLD}R — tunggu konfluensi lebih kuat (WAIT).`;
  }

  return {
    status: "ok",
    reason: null,
    bias: finalBias,
    compositeScore,
    confidencePct,
    winProbability,
    entryPrice,
    stopLoss,
    takeProfit,
    stopLossPips: Number((slDistance * 10).toFixed(1)),
    takeProfitPips: Number((tpDistance * 10).toFixed(1)),
    riskReward,
    expectedValueR,
    expectedValuePips,
    atr14,
    invalidationNote,
    eventRiskWarning,
    components,
    generatedAtUtc: nowUtcIso,
    disclaimer: COMPLIANCE_DISCLAIMER_FR10,
  };
}
