export const MAX_JSON_BODY_BYTES = 16 * 1024;
export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

export function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

export function methodNotAllowed() {
  return jsonResponse({ error: "Only POST is allowed." }, 405);
}

export async function readJsonBody(request, maxBytes) {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    return { error: "Content-Type must be application/json.", status: 415 };
  }

  const body = await readRawBody(request, maxBytes);
  if (body.error) return body;

  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(body.value);
    return { value: JSON.parse(text) };
  } catch {
    return { error: "Request body must be valid JSON.", status: 400 };
  }
}

export async function readRawBody(request, maxBytes) {
  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return { error: "Request body is too large.", status: 413 };
  }

  if (!request.body) {
    return { error: "Request body must be valid JSON.", status: 400 };
  }

  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel();
      return { error: "Request body is too large.", status: 413 };
    }

    chunks.push(value);
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { value: bytes };
}

export function isAllowedOrigin(request, siteUrl) {
  if (!siteUrl) return false;

  const origin = request.headers.get("origin");
  if (!origin) return false;

  try {
    const configuredOrigin = new URL(siteUrl).origin;
    const requestOrigin = new URL(origin);
    return origin === requestOrigin.origin && requestOrigin.origin === configuredOrigin;
  } catch {
    return false;
  }
}

export function isTestSecretKey(value) {
  return typeof value === "string" && /^(sk|rk)_test_/.test(value.trim());
}

export function isValidEmail(value) {
  return typeof value === "string"
    && value.length <= 254
    && /^[^\s@<>]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(value);
}
