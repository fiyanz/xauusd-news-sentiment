import { describe, expect, it } from "vitest";
import {
  createHttpSentimentPeer,
  createInMemorySentimentPeer,
  resolveSentimentServiceUrl,
  runSentimentSyncAndWait,
} from "../src/sentiment-peer.js";

describe("SentimentPeer (Candidate #3)", () => {
  it("resolveSentimentServiceUrl mengevaluasi env secara lazy dan memotong trailing slash", () => {
    expect(resolveSentimentServiceUrl({})).toBe("http://localhost:8000");
    expect(resolveSentimentServiceUrl({ SENTIMENT_SERVICE_URL: "http://sentiment:8000///" })).toBe(
      "http://sentiment:8000"
    );
  });

  it("adapter HTTP menangani getEventArchive (json & csv) serta 409 triggerSync", async () => {
    const calls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push(url);
      if (url.includes("format=csv")) {
        return new Response("col1,col2\n1,2\n", { status: 200 });
      }
      if (url.includes("/events/archive")) {
        return new Response(JSON.stringify({ status: "ok", count: 1 }), { status: 200 });
      }
      if (url.endsWith("/sync")) {
        return new Response("busy", { status: 409 });
      }
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    };

    const peer = createHttpSentimentPeer({
      baseUrl: "http://mock-sentiment:8000/",
      fetchImpl: fakeFetch,
    });

    const csvRes = await peer.getEventArchive({ dataset: "xau", format: "csv" });
    expect(csvRes.ok).toBe(true);
    if (csvRes.ok) expect(csvRes.data).toContain("col1,col2");

    const jsonRes = await peer.getEventArchive({ dataset: "macro", format: "json" });
    expect(jsonRes.ok).toBe(true);

    const syncRes = await peer.triggerSync();
    expect(syncRes).toEqual({ state: "already_running", httpStatus: 409 });
    expect(calls[0]).toContain("http://mock-sentiment:8000/events/archive");

    await peer.triggerSync({ stateless: true });
    await peer.refreshCalendar({ forceRefresh: true, stateless: true });
    expect(calls.some((u) => u.endsWith("/stateless/sync"))).toBe(true);
    expect(calls.some((u) => u.includes("/stateless/calendar/refresh?force_refresh=true"))).toBe(true);
  });

  it("adapter in-memory + runSentimentSyncAndWait menyelesaikan polling tanpa I/O nyata", async () => {
    const peer = createInMemorySentimentPeer({
      syncConflict: true,
      syncStatusSequence: [{ running: true }, { running: false, last_result: "ok" }],
      prediction: {
        signal: "BULLISH",
        sentiment_label: "Positive",
        predicted_target_price: 4250,
        predicted_pips_delta: 35,
      },
    });

    const res = await runSentimentSyncAndWait(peer, {
      pollIntervalMs: 1,
      timeoutMs: 500,
      sleep: async () => {},
      logger: { log: () => {}, warn: () => {} },
    });
    expect(res).toEqual({ status: "SUCCESS" });

    const offlinePeer = createInMemorySentimentPeer({ healthy: false });
    const offlineSync = await runSentimentSyncAndWait(offlinePeer, {
      sleep: async () => {},
      logger: { log: () => {}, warn: () => {} },
    });
    expect(offlineSync.status).toBe("FAILED");
  });
});
