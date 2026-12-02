import {
  isAllowedOrigin,
  isValidEmail,
  jsonResponse,
  MAX_JSON_BODY_BYTES,
  readJsonBody
} from "./http.js";

const fieldLimits = {
  businessName: 120,
  industry: 100,
  businessLocation: 240,
  phone: 40,
  businessEmail: 254,
  existingWebsite: 300,
  preferredWebsiteName: 120,
  businessDescription: 3000,
  servicesProducts: 3000,
  targetAudience: 2000,
  preferredStyle: 1000,
  preferredColors: 300,
  functionality: 2000,
  contactName: 120,
  contactEmail: 254,
  communicationMethod: 20,
  additionalNotes: 3000
};

const pageLimits = { starter: 4, business: 7, professional: 10 };
const allowedCommunicationMethods = new Set(["email", "phone", "video"]);
const onboardingTokenPattern = /^[A-Za-z0-9_-]{43}$/;
const noStoreHeaders = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

function response(body, status = 200) {
  const result = jsonResponse(body, status);
  const headers = new Headers(result.headers);
  for (const [name, value] of Object.entries(noStoreHeaders)) headers.set(name, value);
  return new Response(result.body, { status: result.status, headers });
}

function normalizeText(value, maxLength) {
  if (typeof value !== "string" || value.length > maxLength) return null;
  return value.trim();
}

function validHttpsUrl(value, maxLength) {
  const normalized = normalizeText(value, maxLength);
  if (normalized === null || !normalized) return normalized;
  try {
    const url = new URL(normalized);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function validateDraft(input, packageId) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { error: "Onboarding information must be an object." };
  }
  const data = {};
  for (const [key, limit] of Object.entries(fieldLimits)) {
    if (!Object.hasOwn(input, key)) continue;
    const value = normalizeText(input[key], limit);
    if (value === null) return { error: `${key} must be a text value under ${limit} characters.` };
    data[key] = value;
  }

  for (const key of ["businessEmail", "contactEmail"]) {
    if (data[key] && !isValidEmail(data[key])) return { error: `${key} must be a valid email address.` };
  }
  for (const key of ["existingWebsite"]) {
    if (Object.hasOwn(data, key)) {
      data[key] = validHttpsUrl(data[key], fieldLimits[key]);
      if (data[key] === null) return { error: `${key} must be a valid HTTPS URL.` };
    }
  }
  for (const key of ["inspirationWebsites", "socialLinks"]) {
    if (!Object.hasOwn(input, key)) continue;
    const maxItems = key === "inspirationWebsites" ? 6 : 8;
    if (!Array.isArray(input[key]) || input[key].length > maxItems) {
      return { error: `${key} must contain no more than ${maxItems} links.` };
    }
    const urls = input[key].map((value) => validHttpsUrl(value, 300));
    if (urls.some((value) => !value)) return { error: `${key} must contain valid HTTPS URLs.` };
    data[key] = Array.from(new Set(urls));
  }
  if (Object.hasOwn(input, "pages")) {
    const maximum = pageLimits[packageId] ?? 4;
    if (
      !Array.isArray(input.pages)
      || input.pages.length > maximum
      || input.pages.some((page) => typeof page !== "string" || !page.trim() || page.length > 80)
    ) {
      return { error: `Choose between 1 and ${maximum} website pages.` };
    }
    data.pages = Array.from(new Set(input.pages.map((page) => page.trim())));
  }
  if (
    Object.hasOwn(data, "communicationMethod")
    && data.communicationMethod
    && !allowedCommunicationMethods.has(data.communicationMethod)
  ) {
    return { error: "Choose email, phone, or video as your preferred contact method." };
  }
  const unknownFields = Object.keys(input).filter((key) =>
    !Object.hasOwn(fieldLimits, key)
    && !["pages", "inspirationWebsites", "socialLinks"].includes(key)
  );
  if (unknownFields.length) return { error: "The onboarding form contains unsupported fields." };
  return { data };
}

function validateSubmission(data, packageId) {
  const required = [
    "businessName",
    "industry",
    "businessDescription",
    "servicesProducts",
    "targetAudience",
    "preferredStyle",
    "contactName",
    "contactEmail",
    "communicationMethod"
  ];
  if (required.some((key) => !data[key])) return "Complete the required business, website, and contact fields.";
  if (!isValidEmail(data.contactEmail)) return "Enter a valid preferred contact email.";
  const maximum = pageLimits[packageId] ?? 4;
  if (!Array.isArray(data.pages) || data.pages.length < 1 || data.pages.length > maximum) {
    return `Choose between 1 and ${maximum} website pages.`;
  }
  return null;
}

export function onboardingBearerToken(request) {
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  return onboardingTokenPattern.test(token) ? token : null;
}

function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export async function createOnboardingCredential() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = toBase64Url(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  const tokenHash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return { token, tokenHash };
}

export async function findOrderForToken(database, token) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  const tokenHash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return database.prepare(`SELECT id, package_id, customer_name, customer_email, status,
      project_status, onboarding_status, onboarding_token_expires_at
    FROM orders
    WHERE (
        (onboarding_token_hash = ? AND onboarding_token_expires_at > CURRENT_TIMESTAMP)
        OR EXISTS (
          SELECT 1 FROM onboarding_access_tokens AS access_token
          WHERE access_token.order_id = orders.id
            AND access_token.token_hash = ?
            AND access_token.expires_at > CURRENT_TIMESTAMP
        )
      )
      AND status = 'paid'
      AND onboarding_status <> 'submitted'
      AND project_status <> 'cancelled'`).bind(tokenHash, tokenHash).first();
}

function readSubmission(database, orderId) {
  return database.prepare(`SELECT status, data_json, created_at, updated_at, submitted_at
    FROM onboarding_submissions WHERE order_id = ?`).bind(orderId).first();
}

function safeJsonObject(value) {
  try {
    const data = JSON.parse(value);
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function adminDashboardUrl(siteUrl) {
  try {
    const url = new URL("/admin/orders", siteUrl);
    if (url.protocol === "https:" || ["localhost", "127.0.0.1"].includes(url.hostname)) return url.href;
  } catch {
    return null;
  }
  return null;
}

async function getOnboarding(request, env, order) {
  const submission = await readSubmission(env.NORTHMARK_DB, order.id);
  const files = await env.NORTHMARK_DB.prepare(`SELECT id, original_name, content_type, byte_size, created_at
    FROM onboarding_files WHERE order_id = ? ORDER BY created_at`).bind(order.id).all();
  return response({
    order: {
      packageId: order.package_id,
      projectStatus: order.project_status,
      onboardingStatus: order.onboarding_status
    },
    submission: submission ? {
      status: submission.status,
      data: safeJsonObject(submission.data_json),
      updatedAt: submission.updated_at,
      submittedAt: submission.submitted_at
    } : { status: "draft", data: {} },
    files: files.results.map(({ id, original_name, content_type, byte_size, created_at }) => ({
      id,
      name: original_name,
      contentType: content_type,
      byteSize: byte_size,
      createdAt: created_at
    }))
  });
}

async function saveOnboarding(request, env, order, ownerEmail) {
  if (!isAllowedOrigin(request, env.SITE_URL)) {
    return response({ error: "Request origin is not allowed." }, 403);
  }
  const parsed = await readJsonBody(request, 64 * 1024);
  if (parsed.error) return response({ error: parsed.error }, parsed.status);
  if (!parsed.value || !["save", "submit"].includes(parsed.value.action)) {
    return response({ error: "Choose whether to save or submit the onboarding form." }, 400);
  }
  if (order.onboarding_status === "submitted") {
    return response({ error: "This onboarding form has already been submitted." }, 409);
  }

  const validated = validateDraft(parsed.value.data, order.package_id);
  if (validated.error) return response({ error: validated.error }, 400);
  const existing = await readSubmission(env.NORTHMARK_DB, order.id);
  const data = { ...safeJsonObject(existing?.data_json), ...validated.data };
  const isSubmission = parsed.value.action === "submit";
  if (isSubmission) {
    const error = validateSubmission(data, order.package_id);
    if (error) return response({ error }, 400);
  }

  const nowStatus = isSubmission ? "submitted" : "draft";
  const projectStatus = isSubmission ? "onboarding_submitted" : order.project_status;
  const statements = [
    env.NORTHMARK_DB.prepare(`INSERT INTO onboarding_submissions (order_id, status, data_json, submitted_at)
      SELECT ?, ?, ?, CASE WHEN ? = 'submitted' THEN CURRENT_TIMESTAMP ELSE NULL END
      WHERE EXISTS (
        SELECT 1 FROM orders
        WHERE id = ? AND status = 'paid'
          AND onboarding_status <> 'submitted'
          AND project_status <> 'cancelled'
      )
      ON CONFLICT(order_id) DO UPDATE SET
        status = excluded.status,
        data_json = excluded.data_json,
        submitted_at = CASE
          WHEN excluded.status = 'submitted' THEN COALESCE(onboarding_submissions.submitted_at, CURRENT_TIMESTAMP)
          ELSE onboarding_submissions.submitted_at
        END,
        updated_at = CURRENT_TIMESTAMP
      WHERE onboarding_submissions.status <> 'submitted'`).bind(
      order.id,
      nowStatus,
      JSON.stringify(data),
      nowStatus,
      order.id
    ),
    env.NORTHMARK_DB.prepare(`UPDATE orders
      SET onboarding_status = ?, project_status = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'paid'
        AND onboarding_status <> 'submitted'
        AND project_status <> 'cancelled'`).bind(
      isSubmission ? "submitted" : "in_progress",
      projectStatus,
      order.id
    )
  ];

  if (isSubmission) {
    statements.push(env.NORTHMARK_DB.prepare(`INSERT INTO order_status_history (
      id, order_id, from_status, to_status, actor, note
    ) VALUES (?, ?, ?, 'onboarding_submitted', 'customer', 'Customer submitted onboarding.')`).bind(
      crypto.randomUUID(),
      order.id,
      order.project_status
    ));
    if (isValidEmail(ownerEmail)) {
      statements.push(env.NORTHMARK_DB.prepare(`INSERT OR IGNORE INTO email_outbox (
        id, notification_key, recipient_email, email_type, template_id, template_data
      ) VALUES (?, ?, ?, 'onboarding_completed_owner', 'onboarding_completed_owner', ?)`).bind(
        crypto.randomUUID(),
        `order:${order.id}:onboarding:submitted:owner`,
        ownerEmail,
        JSON.stringify({
          orderId: order.id,
          packageId: order.package_id,
          businessName: data.businessName,
          contactName: data.contactName,
          contactEmail: data.contactEmail,
          dashboardUrl: adminDashboardUrl(env.SITE_URL)
        })
      ));
    }
  }

  const results = await env.NORTHMARK_DB.batch(statements);
  if (!results?.[1]?.meta?.changes) {
    return response({ error: "This onboarding form has already been submitted." }, 409);
  }
  return response({
    status: nowStatus,
    projectStatus,
    submittedAt: isSubmission ? new Date().toISOString() : null
  });
}

export async function handleOnboarding(request, env) {
  if (!env.NORTHMARK_DB) return response({ error: "Onboarding is not configured." }, 503);
  const token = onboardingBearerToken(request);
  if (!token) return response({ error: "A valid onboarding link is required." }, 401);
  const order = await findOrderForToken(env.NORTHMARK_DB, token);
  if (!order) return response({ error: "This onboarding link is invalid or has expired." }, 404);
  if (request.method === "GET") return getOnboarding(request, env, order);
  if (request.method === "POST") {
    return saveOnboarding(request, env, order, env.NORTHMARK_OWNER_EMAIL?.trim());
  }
  return response({ error: "Only GET and POST are allowed." }, 405);
}
