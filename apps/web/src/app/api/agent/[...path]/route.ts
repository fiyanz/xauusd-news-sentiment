export const dynamic = "force-dynamic";

const API_BASE = (
  process.env.API_INTERNAL_URL ?? `http://localhost:${process.env.PORT_API ?? "4000"}`
).replace(/\/+$/, "");

async function proxyAgentRequest(
  request: Request,
  context: { params: Promise<{ path?: string[] }> }
): Promise<Response> {
  const { path = [] } = await context.params;
  const targetPath = path.map((segment) => encodeURIComponent(segment)).join("/");
  const incomingUrl = new URL(request.url);
  const targetUrl = `${API_BASE}/api/v1/agent/${targetPath}${incomingUrl.search}`;

  const forwardHeaders: Record<string, string> = {};
  const contentType = request.headers.get("content-type");
  if (contentType) forwardHeaders["content-type"] = contentType;
  const accept = request.headers.get("accept");
  if (accept) forwardHeaders.accept = accept;

  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const body = hasBody ? await request.text() : undefined;

  let upstream: Response;
  try {
    upstream = await fetch(targetUrl, {
      method: request.method,
      headers: forwardHeaders,
      body,
      signal: request.signal,
      cache: "no-store",
    });
  } catch (error) {
    return Response.json(
      {
        status: "unavailable",
        reason: `API Agent di ${API_BASE} tidak terjangkau: ${
          error instanceof Error ? error.message : String(error)
        }`,
      },
      { status: 503 }
    );
  }

  const upstreamContentType = upstream.headers.get("content-type") || "application/json";
  if (upstreamContentType.includes("text/event-stream") && upstream.body) {
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }

  const text = await upstream.text();
  return new Response(text, {
    status: upstream.status,
    headers: {
      "Content-Type": upstreamContentType,
      "Cache-Control": "no-store",
    },
  });
}

export async function GET(
  request: Request,
  context: { params: Promise<{ path?: string[] }> }
) {
  return proxyAgentRequest(request, context);
}

export async function POST(
  request: Request,
  context: { params: Promise<{ path?: string[] }> }
) {
  return proxyAgentRequest(request, context);
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ path?: string[] }> }
) {
  return proxyAgentRequest(request, context);
}
