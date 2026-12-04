import { afterEach, describe, expect, it, vi } from "vitest";
import { apiBaseUrl } from "../src/lib/paths";
import { POST as predictNewsPost } from "../src/app/api/market/predict-news/route";

describe("apiBaseUrl", () => {
  const origInternal = process.env.API_INTERNAL_URL;
  const origPort = process.env.PORT_API;

  afterEach(() => {
    if (origInternal === undefined) delete process.env.API_INTERNAL_URL;
    else process.env.API_INTERNAL_URL = origInternal;
    if (origPort === undefined) delete process.env.PORT_API;
    else process.env.PORT_API = origPort;
    vi.restoreAllMocks();
  });

  it("memprioritaskan API_INTERNAL_URL dan memangkas trailing slash", () => {
    process.env.API_INTERNAL_URL = "http://api:4000/";
    expect(apiBaseUrl()).toBe("http://api:4000");
  });

  it("fallback ke localhost + PORT_API bila API_INTERNAL_URL kosong", () => {
    delete process.env.API_INTERNAL_URL;
    process.env.PORT_API = "4100";
    expect(apiBaseUrl()).toBe("http://localhost:4100");
  });
});

describe("POST /api/market/predict-news", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("mengembalikan 400 bila body JSON tidak valid", async () => {
    const req = new Request("http://localhost:3000/api/market/predict-news", {
      method: "POST",
      body: "{bad json",
    });
    const res = await predictNewsPost(req);
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.status).toBe("unavailable");
  });

  it("mem-proxy payload sukses dari API internal", async () => {
    process.env.API_INTERNAL_URL = "http://api:4000";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ status: "success", signal: "BULLISH" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const req = new Request("http://localhost:3000/api/market/predict-news", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Gold jumps after dovish Fed" }),
    });
    const res = await predictNewsPost(req);
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://api:4000/api/v1/analytics/predict-news",
      expect.objectContaining({ method: "POST" })
    );
    const json = await res.json();
    expect(json.signal).toBe("BULLISH");
  });
});
