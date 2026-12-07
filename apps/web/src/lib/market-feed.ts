/**
 * market-feed — modul deep untuk manajemen live SSE stream, fallback & reconnect
 * backoff, serta perhitungan target harga berjangkar & perubahan intraday XAUUSD.
 *
 * Memisahkan logika feed dari React view (`page.tsx` dan `market-chart.tsx`)
 * agar satu koneksi SSE dipakai bersama dan transisi/perhitungannya bisa
 * diuji unit secara deterministik tanpa browser DOM.
 */

export interface LiveTick {
  price: number;
  timestampUtc: number;
  isSimulated: boolean;
  receivedAtMs: number;
}

export interface AnchoredTargetResult {
  refPrice: number | null;
  targetPrice: number | null;
  deltaUsd: number | null;
  deltaPips: number | null;
}

export function computeAnchoredTargetPrice(
  livePrice: number | null | undefined,
  modelPrice: number | null | undefined,
  returnPct: number | null | undefined,
  rawTargetPrice?: number | null
): AnchoredTargetResult {
  const refPrice =
    typeof livePrice === "number" && Number.isFinite(livePrice)
      ? livePrice
      : typeof modelPrice === "number" && Number.isFinite(modelPrice)
        ? modelPrice
        : null;

  const hasReturnPct = typeof returnPct === "number" && Number.isFinite(returnPct);
  const targetPrice =
    refPrice !== null && hasReturnPct
      ? Number((refPrice * (1 + returnPct / 100)).toFixed(2))
      : typeof rawTargetPrice === "number" && Number.isFinite(rawTargetPrice)
        ? rawTargetPrice
        : null;

  const deltaUsd = refPrice !== null && targetPrice !== null ? targetPrice - refPrice : null;
  const deltaPips = deltaUsd !== null ? Number((deltaUsd * 10).toFixed(1)) : null;

  return { refPrice, targetPrice, deltaUsd, deltaPips };
}

export function computeDayChangePct(
  rows: ReadonlyArray<{ timestampUtc: number; open: number; close: number }>,
  nowSec: number = Math.floor(Date.now() / 1000)
): { pct: number } | null {
  if (rows.length <= 1) return null;
  const dayStartSec = Math.floor(nowSec / 86400) * 86400;
  const openRow = rows.find((r) => r.timestampUtc >= dayStartSec) ?? rows[0]!;
  const lastRow = rows[rows.length - 1]!;
  if (!Number.isFinite(openRow.open) || openRow.open === 0 || !Number.isFinite(lastRow.close)) {
    return null;
  }
  const pct = ((lastRow.close - openRow.open) / openRow.open) * 100;
  return Number.isFinite(pct) ? { pct } : null;
}

export interface SseLike {
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  close(): void;
}

export type EventSourceFactory = (url: string) => SseLike;

export interface SseFeedControllerOptions {
  primaryUrl?: string;
  fallbackUrl?: string;
  maxReconnectDelayMs?: number;
  fallbackProbeInterval?: number;
  createEventSource?: EventSourceFactory;
  nowMs?: () => number;
  onTick: (tick: LiveTick) => void;
  onStatusChange?: (status: {
    connected: boolean;
    usingFallback: boolean;
    attempt: number;
  }) => void;
}

export interface SseFeedController {
  start(): void;
  stop(): void;
  getState(): {
    usingFallback: boolean;
    attempt: number;
    lastTickAtMs: number;
    disposed: boolean;
  };
}

export function createSseFeedController(options: SseFeedControllerOptions): SseFeedController {
  const primaryUrl = options.primaryUrl ?? "/api/market/stream";
  const fallbackUrl = options.fallbackUrl ?? "/api/v1/market/xauusd/stream";
  const maxDelay = options.maxReconnectDelayMs ?? 30_000;
  const probeInterval = options.fallbackProbeInterval ?? 10;
  const nowMs = options.nowMs ?? (() => Date.now());
  const createES: EventSourceFactory =
    options.createEventSource ?? ((url) => new EventSource(url));

  let eventSource: SseLike | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let useFallback = false;
  let fallbackAttempts = 0;
  let disposed = false;
  let lastTickAtMs = 0;

  const notifyStatus = (connected: boolean) => {
    options.onStatusChange?.({
      connected,
      usingFallback: useFallback,
      attempt: reconnectAttempt,
    });
  };

  const handleMessage = (event: MessageEvent) => {
    try {
      const raw = JSON.parse(String(event.data)) as {
        status?: string;
        price?: number;
        timestampUtc?: number;
        isSimulated?: boolean;
      };
      if (raw.status === "unavailable") return;
      if (typeof raw.price !== "number" || !Number.isFinite(raw.price)) return;

      const receivedAtMs = nowMs();
      lastTickAtMs = receivedAtMs;
      options.onTick({
        price: raw.price,
        timestampUtc:
          typeof raw.timestampUtc === "number" && Number.isFinite(raw.timestampUtc)
            ? raw.timestampUtc
            : Math.floor(receivedAtMs / 1000),
        isSimulated: raw.isSimulated === true,
        receivedAtMs,
      });
    } catch {
      // Abaikan payload malformed tanpa memutus stream.
    }
  };

  const scheduleReconnect = () => {
    if (disposed) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);

    if (!useFallback) {
      useFallback = true;
      fallbackAttempts = 0;
    } else {
      fallbackAttempts += 1;
      if (fallbackAttempts >= probeInterval) {
        useFallback = false;
        fallbackAttempts = 0;
      }
    }

    reconnectAttempt += 1;
    notifyStatus(false);
    const delay = Math.min(maxDelay, 1000 * 2 ** Math.min(reconnectAttempt - 1, 5));
    reconnectTimer = setTimeout(() => {
      if (!disposed) connect(useFallback ? fallbackUrl : primaryUrl);
    }, delay);
  };

  const connect = (url: string) => {
    if (disposed) return;
    try {
      const conn = createES(url);
      eventSource = conn;
      conn.onmessage = handleMessage;
      conn.onopen = () => {
        reconnectAttempt = 0;
        notifyStatus(true);
      };
      conn.onerror = () => {
        conn.close();
        if (disposed) return;
        scheduleReconnect();
      };
    } catch {
      scheduleReconnect();
    }
  };

  return {
    start() {
      disposed = false;
      connect(primaryUrl);
    },
    stop() {
      disposed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      eventSource?.close();
      eventSource = null;
    },
    getState() {
      return {
        usingFallback: useFallback,
        attempt: reconnectAttempt,
        lastTickAtMs,
        disposed,
      };
    },
  };
}
