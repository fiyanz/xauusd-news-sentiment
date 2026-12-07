import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import {
  FinancialClient,
  createInMemorySentimentPeer,
  type SentimentPeerPort,
} from "@repo/financial-clients";
import analyticsRoutes from "../src/routes/analytics.js";
import pipelineRoutes from "../src/routes/pipeline.js";

const originalToken = process.env.PIPELINE_SYNC_TOKEN;

afterEach(() => {
  if (originalToken === undefined) {
    delete process.env.PIPELINE_SYNC_TOKEN;
  } else {
    process.env.PIPELINE_SYNC_TOKEN = originalToken;
  }
});

describe("Security fixes: pipeline & forecast refresh endpoints", () => {
  it("defaults POST /api/v1/analytics/event-forecasts/refresh to fast=true and enforces cooldown", async () => {
    const calls: Array<{ fast?: boolean }> = [];
    const basePeer = createInMemorySentimentPeer();
    const spyPeer: SentimentPeerPort = {
      ...basePeer,
      async refreshEventForecasts(opts) {
        calls.push({ fast: opts?.fast });
        return basePeer.refreshEventForecasts(opts);
      },
    };

    const app = Fastify();
    await app.register(analyticsRoutes, {
      client: new FinancialClient(),
      sentimentPeer: spyPeer,
      fastRefreshCooldownMs: 30_000,
    });

    const first = await app.inject({
      method: "POST",
      url: "/api/v1/analytics/event-forecasts/refresh",
    });
    expect(first.statusCode).toBe(200);
    expect(calls).toEqual([{ fast: true }]);

    const second = await app.inject({
      method: "POST",
      url: "/api/v1/analytics/event-forecasts/refresh",
    });
    expect(second.statusCode).toBe(429);
    const secondBody = second.json();
    expect(secondBody.status).toBe("rate_limited");

    await app.close();
  });

  it("gates fast=false full retrain behind PIPELINE_SYNC_TOKEN (503 unset, 401 wrong, 200 valid)", async () => {
    const calls: Array<{ fast?: boolean }> = [];
    const basePeer = createInMemorySentimentPeer();
    const spyPeer: SentimentPeerPort = {
      ...basePeer,
      async refreshEventForecasts(opts) {
        calls.push({ fast: opts?.fast });
        return basePeer.refreshEventForecasts(opts);
      },
    };

    const app = Fastify();
    await app.register(analyticsRoutes, {
      client: new FinancialClient(),
      sentimentPeer: spyPeer,
    });

    delete process.env.PIPELINE_SYNC_TOKEN;
    const unsetRes = await app.inject({
      method: "POST",
      url: "/api/v1/analytics/event-forecasts/refresh?fast=false",
    });
    expect(unsetRes.statusCode).toBe(503);
    expect(unsetRes.json().status).toBe("disabled");

    process.env.PIPELINE_SYNC_TOKEN = "super-secret-token";
    const badRes = await app.inject({
      method: "POST",
      url: "/api/v1/analytics/event-forecasts/refresh?fast=false",
      headers: { "x-pipeline-token": "wrong-token" },
    });
    expect(badRes.statusCode).toBe(401);

    const okRes = await app.inject({
      method: "POST",
      url: "/api/v1/analytics/event-forecasts/refresh?fast=false",
      headers: { "x-pipeline-token": "super-secret-token" },
    });
    expect(okRes.statusCode).toBe(200);
    expect(calls).toEqual([{ fast: false }]);

    await app.close();
  });

  it("validates POST /api/v1/pipeline/sync with constant-time token helper (503, 401, 200)", async () => {
    const app = Fastify();
    await app.register(pipelineRoutes, {
      sentimentPeer: createInMemorySentimentPeer(),
    });

    delete process.env.PIPELINE_SYNC_TOKEN;
    const unsetRes = await app.inject({
      method: "POST",
      url: "/api/v1/pipeline/sync",
    });
    expect(unsetRes.statusCode).toBe(503);
    expect(unsetRes.json().status).toBe("disabled");

    process.env.PIPELINE_SYNC_TOKEN = "secret-123";
    const badRes = await app.inject({
      method: "POST",
      url: "/api/v1/pipeline/sync",
      headers: { "x-pipeline-token": "secret-124" },
    });
    expect(badRes.statusCode).toBe(401);

    const okRes = await app.inject({
      method: "POST",
      url: "/api/v1/pipeline/sync",
      headers: { "x-pipeline-token": "secret-123" },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json().status).toBe("sync_dispatched");

    await app.close();
  });
});
