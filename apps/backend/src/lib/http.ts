const MAX_JSON_BODY_BYTES = 65_536;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function jsonResponse(data: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "X-Content-Type-Options": "nosniff",
      ...init?.headers,
    },
  });
}

export function assertAllowedOrigin(request: Request): void {
  const origin = request.headers.get("Origin");
  if (!origin) return;

  const requestOrigin = new URL(request.url).origin;
  if (origin === requestOrigin) return;
  if (origin.startsWith("chrome-extension://")) return;

  try {
    const parsed = new URL(origin);
    if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") {
      return;
    }
  } catch {
    // Malformed Origin header is rejected below.
  }

  throw new HttpError(403, "Cross-origin requests are not permitted.");
}

export async function parseJson<T>(request: Request): Promise<T> {
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_JSON_BODY_BYTES) {
      throw new HttpError(413, "Request body is too large.");
    }
  }

  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    throw new HttpError(400, "Request body could not be read.");
  }

  if (new TextEncoder().encode(rawText).byteLength > MAX_JSON_BODY_BYTES) {
    throw new HttpError(413, "Request body is too large.");
  }

  let body: unknown;
  try {
    body = JSON.parse(rawText);
  } catch {
    throw new HttpError(400, "Request body must be valid JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Request body must be a JSON object.");
  }
  return body as T;
}

export function errorResponse(error: unknown): Response | null {
  if (error instanceof HttpError) {
    return jsonResponse({ error: error.message }, { status: error.status });
  }
  return null;
}
