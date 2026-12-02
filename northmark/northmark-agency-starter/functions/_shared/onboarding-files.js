import { isAllowedOrigin, jsonResponse, readRawBody } from "./http.js";
import {
  findOrderForToken,
  onboardingBearerToken
} from "./onboarding.js";

const maximumFileBytes = 10 * 1024 * 1024;
const maximumFilesPerOrder = 20;
const contentTypes = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
  "text/plain"
]);

function response(body, status = 200) {
  return jsonResponse(body, status);
}

async function removeStoredObject(bucket, key) {
  try {
    await bucket.delete(key);
  } catch {
    console.error("Could not remove an unreferenced onboarding upload.");
  }
}

function safeFilename(value) {
  if (typeof value !== "string") return null;
  const filename = value.trim().replaceAll("\\", "/").split("/").at(-1)
    .replace(/[\u0000-\u001f\u007f"]/g, "")
    .slice(0, 180);
  return filename && filename !== "." && filename !== ".." ? filename : null;
}

function validContent(bytes, contentType) {
  if (contentType === "image/png") {
    return bytes.length > 8
      && [137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => bytes[index] === value);
  }
  if (contentType === "image/jpeg") {
    return bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  }
  if (contentType === "image/webp") {
    return bytes.length > 12
      && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF"
      && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";
  }
  if (contentType === "application/pdf") {
    return new TextDecoder().decode(bytes.slice(0, 5)) === "%PDF-";
  }
  if (contentType === "text/plain") {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text);
    } catch {
      return false;
    }
  }
  return false;
}

async function authorizedOrder(request, env) {
  const token = onboardingBearerToken(request);
  if (!token) return null;
  return findOrderForToken(env.NORTHMARK_DB, token);
}

export async function uploadOnboardingFile(request, env) {
  if (request.method !== "POST") return response({ error: "Only POST is allowed." }, 405);
  if (!env.NORTHMARK_DB || !env.NORTHMARK_UPLOADS) {
    return response({ error: "File uploads are not configured." }, 503);
  }
  if (!isAllowedOrigin(request, env.SITE_URL)) {
    return response({ error: "Request origin is not allowed." }, 403);
  }
  const order = await authorizedOrder(request, env);
  if (!order) return response({ error: "A valid onboarding link is required." }, 401);
  if (order.onboarding_status === "submitted") {
    return response({ error: "Files cannot be added after onboarding is submitted." }, 409);
  }

  const contentType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  const filename = safeFilename(request.headers.get("x-file-name"));
  if (!contentTypes.has(contentType) || !filename) {
    return response({ error: "Choose a supported file with a valid filename." }, 400);
  }
  const body = await readRawBody(request, maximumFileBytes);
  if (body.error) return response({ error: body.error }, body.status);
  if (!body.value.length || !validContent(body.value, contentType)) {
    return response({ error: "The file content does not match its supported file type." }, 400);
  }

  const fileId = crypto.randomUUID();
  const objectKey = `onboarding/${crypto.randomUUID()}`;
  try {
    await env.NORTHMARK_UPLOADS.put(objectKey, body.value, {
      httpMetadata: { contentType },
      customMetadata: { fileId }
    });
  } catch {
    return response({ error: "The file could not be stored. Please try again." }, 502);
  }

  try {
    const result = await env.NORTHMARK_DB.prepare(`INSERT INTO onboarding_files (
        id, order_id, object_key, original_name, content_type, byte_size
      )
      SELECT ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM orders
        WHERE id = ? AND status = 'paid'
          AND onboarding_status <> 'submitted'
          AND project_status <> 'cancelled'
      )
        AND (SELECT COUNT(*) FROM onboarding_files WHERE order_id = ?) < ?`)
      .bind(
        fileId,
        order.id,
        objectKey,
        filename,
        contentType,
        body.value.length,
        order.id,
        order.id,
        maximumFilesPerOrder
      ).run();
    if (!result.meta?.changes) {
      await removeStoredObject(env.NORTHMARK_UPLOADS, objectKey);
      return response({ error: "This order cannot accept more files." }, 409);
    }
  } catch {
    await removeStoredObject(env.NORTHMARK_UPLOADS, objectKey);
    return response({ error: "File details could not be saved." }, 500);
  }

  return response({
    id: fileId,
    name: filename,
    contentType,
    byteSize: body.value.length
  }, 201);
}

export async function downloadOnboardingFile(request, env, fileId) {
  if (request.method !== "GET") return response({ error: "Only GET is allowed." }, 405);
  if (!env.NORTHMARK_DB || !env.NORTHMARK_UPLOADS) {
    return response({ error: "File storage is not configured." }, 503);
  }
  const order = await authorizedOrder(request, env);
  if (!order) return response({ error: "A valid onboarding link is required." }, 401);
  const file = await env.NORTHMARK_DB.prepare(`SELECT object_key, original_name, content_type
    FROM onboarding_files WHERE id = ? AND order_id = ?`).bind(fileId, order.id).first();
  if (!file) return response({ error: "The requested file was not found." }, 404);

  return streamFile(env.NORTHMARK_UPLOADS, file);
}

async function streamFile(bucket, file) {
  const object = await bucket.get(file.object_key);
  if (!object) return response({ error: "The requested file was not found." }, 404);
  const filename = file.original_name.replace(/[\r\n"]/g, "_");
  const fallbackFilename = filename.replace(/[^\x20-\x7e]/g, "_").replace(/[%\\]/g, "_");
  return new Response(object.body, {
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Disposition": `attachment; filename="${fallbackFilename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Content-Length": String(object.size),
      "Content-Type": file.content_type,
      "X-Content-Type-Options": "nosniff"
    }
  });
}

export async function downloadOwnerOnboardingFile(database, bucket, fileId) {
  if (!database || !bucket) return response({ error: "File storage is not configured." }, 503);
  const file = await database.prepare(`SELECT object_key, original_name, content_type
    FROM onboarding_files WHERE id = ?`).bind(fileId).first();
  if (!file) return response({ error: "The requested file was not found." }, 404);
  return streamFile(bucket, file);
}
