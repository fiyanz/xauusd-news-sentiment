/**
 * Klien Deriv (CFD Gold/USD) — WebSocket publik, tanpa dependency eksternal.
 *
 * Dipakai dua hal:
 *  - tick live (`subscribeTicks`)  -> SSE di apps/api -> chart
 *  - candle historis (`fetchCandles`) -> apps/worker -> price_candles
 *
 * Sumber: Deriv, bukan spot interbank. Jam trading Gold Deriv kira-kira
 * Minggu 22:10 s.d. Jumat 21:55 UTC (ada daily break) — jangan asumsikan 24/7.
 *
 * Market data Deriv publik tidak butuh API token. `DERIV_API_TOKEN` (bila ada)
 * sengaja tidak dipakai di sini supaya tidak ada authorize yang tidak perlu.
 */

export interface DerivTick {
  symbol: string;
  price: number;
  epoch: number;
}

export interface DerivCandle {
  epoch: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface DerivClientOptions {
  appId: string;
  /** Opsional; market data publik tidak membutuhkannya. */
  token?: string;
  url?: string;
  symbol?: string;
}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type DerivTickMessage = {
  tick?: { symbol?: string; quote?: number; epoch?: number };
};

type DerivHistoryMessage = {
  /** Endpoint publik v3 menaruh candles di root. */
  candles?: Array<{ epoch?: number; open?: number; high?: number; low?: number; close?: number }>;
  /** Bentuk legacy: history.candles. */
  history?: {
    candles?: Array<{ epoch?: number; open?: number; high?: number; low?: number; close?: number }>;
  };
};

export function normalizeDerivCandles(
  candles: Array<{ epoch?: number; open?: number; high?: number; low?: number; close?: number }>,
  granularitySec: number
): DerivCandle[] {
  const byBucket = new Map<number, DerivCandle>();
  for (const row of candles) {
    const epochNum = Number(row.epoch);
    const openNum = Number(row.open);
    const highNum = Number(row.high);
    const lowNum = Number(row.low);
    const closeNum = Number(row.close);
    if (
      !Number.isFinite(epochNum) ||
      !Number.isFinite(openNum) ||
      !Number.isFinite(highNum) ||
      !Number.isFinite(lowNum) ||
      !Number.isFinite(closeNum)
    ) {
      continue;
    }
    // Deriv sering mengembalikan epoch = waktu tick terakhir untuk bar yang
    // masih terbuka (mis. 20:06 alih-alih 20:00). Snap ke batas bucket agar
    // tidak menyisipkan bar phantom berjarak 1 menit ke chart & DB.
    const bucketEpoch =
      granularitySec > 0 ? Math.floor(epochNum / granularitySec) * granularitySec : epochNum;
    const existing = byBucket.get(bucketEpoch);
    if (!existing) {
      byBucket.set(bucketEpoch, {
        epoch: bucketEpoch,
        open: openNum,
        high: highNum,
        low: lowNum,
        close: closeNum,
      });
    } else {
      existing.high = Math.max(existing.high, highNum);
      existing.low = Math.min(existing.low, lowNum);
      existing.close = closeNum;
    }
  }
  return Array.from(byBucket.values()).sort((a, b) => a.epoch - b.epoch);
}

const DEFAULT_URL = "wss://api.derivws.com/trading/v1/options/ws/public";
const REQUEST_TIMEOUT_MS = 15_000;

export class DerivClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private tickHandlers = new Set<(tick: DerivTick) => void>();
  private subscribedSymbol: string | null = null;
  private closedByUser = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelayMs = 1_000;
  /** Dipanggil saat koneksi hilang (bukan saat close() manual). */
  onDisconnect: (() => void) | null = null;

  readonly url: string;
  readonly symbol: string;
  private readonly token?: string;

  constructor(options: DerivClientOptions) {
    if (!options.appId) throw new Error("DerivClient butuh appId");
    this.url = options.url ?? `${DEFAULT_URL}?app_id=${encodeURIComponent(options.appId)}`;
    this.symbol = options.symbol ?? "frxXAUUSD";
    this.token = options.token;
  }

  connect(): void {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const ws = new WebSocket(this.url);
    this.ws = ws;

    ws.addEventListener("open", () => {
      this.reconnectDelayMs = 1_000;
      if (this.subscribedSymbol) this.subscribe(this.subscribedSymbol);
    });

    ws.addEventListener("message", (event: MessageEvent) => {
      this.handleMessage(typeof event.data === "string" ? event.data : "");
    });

    ws.addEventListener("close", () => {
      this.ws = null;
      this.failAllPending(new Error("Deriv WebSocket tertutup"));
      if (!this.closedByUser) {
        this.onDisconnect?.();
        this.scheduleReconnect();
      }
    });

    ws.addEventListener("error", () => {
      // "close" selalu menyusul; reconnect di sana.
    });
  }

  subscribe(symbol: string): void {
    this.subscribedSymbol = symbol;
    this.send({ ticks: symbol, subscribe: 1 });
  }

  onTick(handler: (tick: DerivTick) => void): () => void {
    this.tickHandlers.add(handler);
    return () => this.tickHandlers.delete(handler);
  }

  /** Tunggu koneksi siap; dipakai sebelum request supaya tidak ditolak. */
  async ready(timeoutMs = 15_000): Promise<void> {
    this.connect();
    const ws = this.ws;
    if (!ws) throw new Error("Deriv WebSocket gagal dibuat");
    if (ws.readyState === WebSocket.OPEN) return;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Deriv WebSocket timeout"));
      }, timeoutMs);
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(new Error("Deriv WebSocket tertutup"));
      };
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("close", onClose);
      };
      ws.addEventListener("open", onOpen);
      ws.addEventListener("close", onClose);
    });
  }

  async fetchCandles(symbol: string, granularitySec: number, count: number, end: number | "latest" = "latest"): Promise<DerivCandle[]> {
    await this.ready();
    const response = (await this.request({
      ticks_history: symbol,
      adjust_start_time: 1,
      count,
      end,
      style: "candles",
      granularity: granularitySec,
    })) as DerivHistoryMessage;

    const candles = response.candles ?? response.history?.candles;
    if (!Array.isArray(candles)) throw new Error("Deriv tidak mengembalikan candles");

    return normalizeDerivCandles(candles, granularitySec);
  }

  close(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.failAllPending(new Error("DerivClient ditutup"));
    this.ws?.close();
    this.ws = null;
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.closedByUser) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 30_000);
      this.connect();
    }, this.reconnectDelayMs);
  }

  private handleMessage(raw: string): void {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    const reqId = typeof payload.req_id === "number" ? payload.req_id : null;
    if (reqId !== null) {
      const pending = this.pending.get(reqId);
      if (!pending) return;
      this.pending.delete(reqId);
      clearTimeout(pending.timer);
      if (payload.error) {
        const error = payload.error as { message?: string };
        pending.reject(new Error(error.message ?? "Deriv error"));
      } else {
        pending.resolve(payload);
      }
      return;
    }

    const msgType = payload.msg_type;
    if (msgType === "tick") {
      const tick = (payload as unknown as DerivTickMessage).tick;
      if (!tick || typeof tick.quote !== "number") return;
      const parsed: DerivTick = {
        symbol: tick.symbol ?? this.symbol,
        price: tick.quote,
        epoch: typeof tick.epoch === "number" ? tick.epoch : Math.floor(Date.now() / 1000),
      };
      for (const handler of this.tickHandlers) handler(parsed);
    }
  }

  private request(payload: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Deriv request ${id} timeout`));
      }, REQUEST_TIMEOUT_MS);

      this.pending.set(id, { resolve, reject, timer });
      this.send({ ...payload, req_id: id });
    });
  }

  private send(payload: Record<string, unknown>): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      // Jangan buang request saat koneksi belum siap: park di pending supaya
      // reconnect tetap bisa memakainya? Sederhana: tolak agar pemanggil tahu.
      if (payload.req_id !== undefined) {
        const pending = this.pending.get(payload.req_id as number);
        if (pending) {
          this.pending.delete(payload.req_id as number);
          clearTimeout(pending.timer);
          pending.reject(new Error("Deriv WebSocket belum terhubung"));
        }
      }
      return;
    }
    ws.send(JSON.stringify(payload));
  }

  private failAllPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

// ---------------------------------------------------------------------------
// DerivTradingClient — khusus akun Demo Deriv (Multipliers frxXAUUSD)
// ---------------------------------------------------------------------------

export interface DerivAuthAccount {
  loginId: string;
  currency: string;
  balance: number;
  isVirtual: boolean;
  scopes: string[];
}

export interface DerivMultiplierProposal {
  proposalId: string;
  askPrice: number;
  spot: number;
  payout: number;
  commission: number | null;
  longcode: string;
}

export interface DerivBuyResult {
  contractId: string;
  transactionId: string | null;
  buyPrice: number;
  balanceAfter: number | null;
  longcode: string;
}

export interface DerivOpenContract {
  contractId: string;
  symbol: string;
  contractType: string;
  buyPrice: number;
  currentSpot: number | null;
  entrySpot: number | null;
  exitSpot: number | null;
  profit: number;
  isSold: boolean;
  status: string;
}

export interface DerivProfitTableRow {
  contractId: string;
  symbol: string;
  contractType: "MULTUP" | "MULTDOWN" | string;
  buyPrice: number;
  sellPrice: number;
  profit: number;
  purchaseTime: number;
  sellTime: number;
  longcode: string;
}

export interface DerivTradingTransport {
  send(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): void;
}

export interface DerivTradingClientOptions {
  appId: string;
  token: string;
  url?: string;
  allowRealAccount?: boolean; // default strict false (Demo only)
  transport?: DerivTradingTransport;
}

/**
 * Klien trading WebSocket terautentikasi Deriv (Multipliers MULTUP/MULTDOWN).
 * Terpisah dari koneksi stream publik agar token tidak pernah tercampur.
 * Default mewajibkan `is_virtual === 1` (akun Demo) sebelum order diizinkan.
 */
export class DerivTradingClient {
  private readonly appId: string;
  private readonly defaultLegacyUrl: string;
  private resolvedWsUrl: string | null = null;
  private readonly token: string;
  private readonly allowRealAccount: boolean;
  private readonly customTransport?: DerivTradingTransport;
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private authorizedAccount: DerivAuthAccount | null = null;

  constructor(options: DerivTradingClientOptions) {
    if (!options.appId) throw new Error("DerivTradingClient butuh appId");
    if (!options.token) throw new Error("DerivTradingClient butuh token");
    this.appId = options.appId;
    this.defaultLegacyUrl =
      options.url ?? `wss://ws.derivws.com/websockets/v3?app_id=${encodeURIComponent(options.appId)}`;
    this.token = options.token;
    this.allowRealAccount = options.allowRealAccount === true;
    this.customTransport = options.transport;
  }

  private usesPatOtpFlow(): boolean {
    return this.token.startsWith("pat_") && !this.customTransport;
  }

  private async resolvePatOtpAccount(): Promise<{ account: DerivAuthAccount; wsUrl: string }> {
    const headers = {
      Authorization: `Bearer ${this.token}`,
      "Deriv-App-ID": this.appId,
    };
    const accRes = await fetch("https://api.derivws.com/trading/v1/options/accounts", {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!accRes.ok) {
      throw new Error(`Deriv Options accounts HTTP ${accRes.status}`);
    }
    const accJson = (await accRes.json()) as {
      data?: Array<{
        account_id?: string;
        balance?: string | number;
        currency?: string;
        account_type?: string;
        status?: string;
      }>;
    };
    const accounts = accJson.data ?? [];
    if (accounts.length === 0) {
      throw new Error("Token Deriv tidak memiliki akun Options aktif.");
    }
    const demoAccount = accounts.find((a) => a.account_type === "demo" && a.status === "active")
      ?? accounts.find((a) => a.account_type === "demo");
    const chosen = demoAccount ?? (this.allowRealAccount ? accounts[0] : null);
    if (!chosen || !chosen.account_id) {
      throw new Error("Tidak ditemukan akun Demo Deriv (account_type=demo). Sistem dikunci khusus akun Demo.");
    }

    const otpRes = await fetch(
      `https://api.derivws.com/trading/v1/options/accounts/${encodeURIComponent(chosen.account_id)}/otp`,
      { method: "POST", headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }
    );
    if (!otpRes.ok) {
      throw new Error(`Deriv OTP gagal HTTP ${otpRes.status}`);
    }
    const otpJson = (await otpRes.json()) as { data?: { url?: string } };
    const wsUrl = otpJson.data?.url;
    if (!wsUrl) {
      throw new Error("Deriv OTP tidak mengembalikan URL WebSocket.");
    }

    const isVirtual = chosen.account_type === "demo";
    return {
      wsUrl,
      account: {
        loginId: chosen.account_id,
        currency: chosen.currency ?? "USD",
        balance: Number(chosen.balance ?? 0),
        isVirtual,
        scopes: ["trade"],
      },
    };
  }

  private async ensureWsConnected(timeoutMs = 15_000): Promise<void> {
    if (this.customTransport) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;

    const targetUrl = this.resolvedWsUrl ?? this.defaultLegacyUrl;
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
      const ws = new WebSocket(targetUrl);
      this.ws = ws;
      ws.addEventListener("message", (event: MessageEvent) => {
        const raw = typeof event.data === "string" ? event.data : "";
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return;
        }
        const reqId = typeof payload.req_id === "number" ? payload.req_id : null;
        if (reqId === null) return;
        const p = this.pending.get(reqId);
        if (!p) return;
        this.pending.delete(reqId);
        clearTimeout(p.timer);
        if (payload.error) {
          const err = payload.error as { message?: string };
          p.reject(new Error(err.message ?? "Deriv trading error"));
        } else {
          p.resolve(payload);
        }
      });
      ws.addEventListener("close", () => {
        this.ws = null;
        this.authorizedAccount = null;
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error("Deriv trading WebSocket tertutup"));
        }
        this.pending.clear();
      });
    }

    const ws = this.ws!;
    if (ws.readyState === WebSocket.OPEN) return;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Deriv trading WebSocket timeout"));
      }, timeoutMs);
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(new Error("Deriv trading WebSocket gagal terhubung"));
      };
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("close", onClose);
      };
      ws.addEventListener("open", onOpen);
      ws.addEventListener("close", onClose);
    });
  }

  private async rpc(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.customTransport) {
      return this.customTransport.send(payload);
    }
    await this.ensureWsConnected();
    const id = this.nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Deriv trading request ${id} timeout`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      this.ws!.send(JSON.stringify({ ...payload, req_id: id }));
    });
  }

  async authorize(): Promise<DerivAuthAccount> {
    if (this.usesPatOtpFlow()) {
      const { account, wsUrl } = await this.resolvePatOtpAccount();
      this.resolvedWsUrl = wsUrl;
      const balRes = await this.rpc({ balance: 1 });
      const bal = balRes.balance as { balance?: number; currency?: string; loginid?: string } | undefined;
      const verified: DerivAuthAccount = {
        ...account,
        loginId: bal?.loginid ?? account.loginId,
        currency: bal?.currency ?? account.currency,
        balance: bal?.balance !== undefined ? Number(bal.balance) : account.balance,
      };
      this.authorizedAccount = verified;
      return verified;
    }

    const res = await this.rpc({ authorize: this.token });
    const auth = res.authorize as {
      loginid?: string;
      currency?: string;
      balance?: number;
      is_virtual?: number;
      scopes?: string[];
    } | undefined;
    if (!auth || !auth.loginid) {
      throw new Error("Respons authorize Deriv tidak valid");
    }
    const isVirtual = auth.is_virtual === 1;
    if (!isVirtual && !this.allowRealAccount) {
      throw new Error(
        `Ditolak: token milik akun Real (${auth.loginid}). Sistem dikunci khusus akun Demo Deriv (is_virtual=1).`
      );
    }
    const account: DerivAuthAccount = {
      loginId: auth.loginid,
      currency: auth.currency ?? "USD",
      balance: Number(auth.balance ?? 0),
      isVirtual,
      scopes: Array.isArray(auth.scopes) ? auth.scopes : [],
    };
    this.authorizedAccount = account;
    return account;
  }

  private async ensureDemoAuthorized(): Promise<DerivAuthAccount> {
    if (this.authorizedAccount) {
      if (!this.authorizedAccount.isVirtual && !this.allowRealAccount) {
        throw new Error("Hanya akun Demo Deriv yang diizinkan.");
      }
      return this.authorizedAccount;
    }
    return this.authorize();
  }

  async getBalance(): Promise<{ balance: number; currency: string; loginId: string }> {
    const acc = await this.ensureDemoAuthorized();
    const res = await this.rpc({ balance: 1 });
    const bal = res.balance as { balance?: number; currency?: string; loginid?: string } | undefined;
    return {
      balance: Number(bal?.balance ?? acc.balance),
      currency: bal?.currency ?? acc.currency,
      loginId: bal?.loginid ?? acc.loginId,
    };
  }

  async proposeMultiplier(params: {
    symbol: string;
    contractType: "MULTUP" | "MULTDOWN";
    stakeUsd: number;
    multiplier: number;
    stopLossUsd?: number | null;
    takeProfitUsd?: number | null;
    currency?: string;
  }): Promise<DerivMultiplierProposal> {
    const acc = await this.ensureDemoAuthorized();
    const limitOrder: Record<string, number> = {};
    if (typeof params.stopLossUsd === "number" && params.stopLossUsd > 0) {
      limitOrder.stop_loss = Number(params.stopLossUsd.toFixed(2));
    }
    if (typeof params.takeProfitUsd === "number" && params.takeProfitUsd > 0) {
      limitOrder.take_profit = Number(params.takeProfitUsd.toFixed(2));
    }

    const reqPayload: Record<string, unknown> = {
      proposal: 1,
      amount: Number(params.stakeUsd.toFixed(2)),
      basis: "stake",
      contract_type: params.contractType,
      currency: params.currency ?? acc.currency ?? "USD",
      ...(this.usesPatOtpFlow()
        ? { underlying_symbol: params.symbol }
        : { symbol: params.symbol }),
      multiplier: params.multiplier,
      ...(Object.keys(limitOrder).length > 0 ? { limit_order: limitOrder } : {}),
    };

    const res = await this.rpc(reqPayload);
    const prop = res.proposal as {
      id?: string;
      ask_price?: number;
      spot?: number;
      payout?: number;
      commission?: number;
      longcode?: string;
    } | undefined;
    if (!prop?.id) {
      throw new Error("Deriv gagal membuat proposal kontrak multiplier");
    }
    return {
      proposalId: prop.id,
      askPrice: Number(prop.ask_price ?? params.stakeUsd),
      spot: Number(prop.spot ?? 0),
      payout: Number(prop.payout ?? 0),
      commission: prop.commission !== undefined ? Number(prop.commission) : null,
      longcode: String(prop.longcode ?? ""),
    };
  }

  async buyContract(proposalId: string, price: number): Promise<DerivBuyResult> {
    await this.ensureDemoAuthorized();
    const res = await this.rpc({
      buy: proposalId,
      price: Number(price.toFixed(2)),
    });
    const buy = res.buy as {
      contract_id?: number | string;
      transaction_id?: number | string;
      buy_price?: number;
      balance_after?: number;
      longcode?: string;
    } | undefined;
    if (!buy?.contract_id) {
      throw new Error("Deriv buy tidak mengembalikan contract_id");
    }
    return {
      contractId: String(buy.contract_id),
      transactionId: buy.transaction_id !== undefined ? String(buy.transaction_id) : null,
      buyPrice: Number(buy.buy_price ?? price),
      balanceAfter: buy.balance_after !== undefined ? Number(buy.balance_after) : null,
      longcode: String(buy.longcode ?? ""),
    };
  }

  async sellContract(contractId: string, minPrice: number = 0): Promise<{ soldFor: number; transactionId: string | null }> {
    await this.ensureDemoAuthorized();
    const res = await this.rpc({
      sell: Number(contractId),
      price: Number(minPrice.toFixed(2)),
    });
    const sell = res.sell as { sold_for?: number; transaction_id?: number | string } | undefined;
    if (!sell) throw new Error("Deriv sell gagal");
    return {
      soldFor: Number(sell.sold_for ?? 0),
      transactionId: sell.transaction_id !== undefined ? String(sell.transaction_id) : null,
    };
  }

  async getOpenContract(contractId: string): Promise<DerivOpenContract> {
    await this.ensureDemoAuthorized();
    const res = await this.rpc({
      proposal_open_contract: 1,
      contract_id: Number(contractId),
    });
    const poc = res.proposal_open_contract as {
      contract_id?: number | string;
      underlying?: string;
      contract_type?: string;
      buy_price?: number;
      current_spot?: number;
      entry_spot?: number;
      exit_tick?: number;
      profit?: number;
      is_sold?: number;
      status?: string;
    } | undefined;
    if (!poc) throw new Error("Kontrak tidak ditemukan di Deriv");
    return {
      contractId: String(poc.contract_id ?? contractId),
      symbol: String(poc.underlying ?? "frxXAUUSD"),
      contractType: String(poc.contract_type ?? "MULTUP"),
      buyPrice: Number(poc.buy_price ?? 0),
      currentSpot: poc.current_spot !== undefined ? Number(poc.current_spot) : null,
      entrySpot: poc.entry_spot !== undefined ? Number(poc.entry_spot) : null,
      exitSpot: poc.exit_tick !== undefined ? Number(poc.exit_tick) : null,
      profit: Number(poc.profit ?? 0),
      isSold: poc.is_sold === 1,
      status: String(poc.status ?? "open"),
    };
  }

  async getPortfolio(symbol?: string): Promise<Array<{ contractId: string; symbol: string; contractType: string; buyPrice: number; longcode: string }>> {
    await this.ensureDemoAuthorized();
    const res = await this.rpc({ portfolio: 1 });
    const contracts = (res.portfolio as { contracts?: Array<Record<string, unknown>> } | undefined)?.contracts ?? [];
    return contracts
      .filter((c) => !symbol || String(c.symbol ?? "") === symbol)
      .map((c) => ({
        contractId: String(c.contract_id ?? ""),
        symbol: String(c.symbol ?? ""),
        contractType: String(c.contract_type ?? ""),
        buyPrice: Number(c.buy_price ?? 0),
        longcode: String(c.longcode ?? ""),
      }));
  }

  async getProfitTable(limit: number = 30, symbol?: string): Promise<DerivProfitTableRow[]> {
    await this.ensureDemoAuthorized();
    const safeLimit = Math.min(Math.max(Math.trunc(limit) || 30, 1), 100);
    const res = await this.rpc({
      profit_table: 1,
      description: 1,
      limit: safeLimit,
      sort: "DESC",
    });
    const transactions =
      (res.profit_table as { transactions?: Array<Record<string, unknown>> } | undefined)
        ?.transactions ?? [];

    const mapped: DerivProfitTableRow[] = [];
    for (const tx of transactions) {
      const contractId = String(tx.contract_id ?? "").trim();
      if (!contractId) continue;

      const shortcode = String(tx.shortcode ?? "");
      const longcode = String(tx.longcode ?? "");
      const rawSymbol = String(tx.underlying_symbol ?? tx.symbol ?? "");
      const inferredSymbol =
        rawSymbol ||
        (shortcode.toUpperCase().includes("FRXXAUUSD") || /Gold\/USD/i.test(longcode)
          ? "frxXAUUSD"
          : "");

      if (symbol) {
        const symMatch =
          inferredSymbol === symbol ||
          shortcode.toUpperCase().includes(symbol.toUpperCase()) ||
          (symbol === "frxXAUUSD" && /Gold\/USD/i.test(longcode));
        if (!symMatch) continue;
      }

      const upperShort = shortcode.toUpperCase();
      const contractType = upperShort.includes("MULTDOWN")
        ? "MULTDOWN"
        : upperShort.includes("MULTUP")
        ? "MULTUP"
        : /select\s+'Down'/i.test(longcode)
        ? "MULTDOWN"
        : "MULTUP";

      const buyPrice = Number(tx.buy_price ?? 0);
      const sellPrice = Number(tx.sell_price ?? 0);
      const profit = Number((sellPrice - buyPrice).toFixed(2));
      mapped.push({
        contractId,
        symbol: inferredSymbol || symbol || "frxXAUUSD",
        contractType,
        buyPrice: Number.isFinite(buyPrice) ? buyPrice : 0,
        sellPrice: Number.isFinite(sellPrice) ? sellPrice : 0,
        profit: Number.isFinite(profit) ? profit : 0,
        purchaseTime: Number(tx.purchase_time ?? 0) || 0,
        sellTime: Number(tx.sell_time ?? 0) || 0,
        longcode,
      });
    }
    return mapped;
  }

  close(): void {
    if (this.customTransport) {
      this.customTransport.close();
      return;
    }
    this.ws?.close();
    this.ws = null;
    this.authorizedAccount = null;
  }
}
