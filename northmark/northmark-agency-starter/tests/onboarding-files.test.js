import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { downloadOnboardingFile, uploadOnboardingFile } from "../functions/_shared/onboarding-files.js";
import { createOnboardingCredential } from "../functions/_shared/onboarding.js";

const migrationsDirectory = fileURLToPath(new URL("../migrations/", import.meta.url));
const migrations = readdirSync(migrationsDirectory).filter((name) => name.endsWith(".sql")).sort();
const siteUrl = "https://northmarkweb.org";

function createDatabase(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  for (const migration of migrations) sqlite.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  const d1 = {
    prepare(sql) {
      return {
        first: async () => sqlite.prepare(sql).get() ?? null,
        all: async () => ({ results: sqlite.prepare(sql).all().map((row) => ({ ...row })) }),
        bind(...values) {
          return {
            run: async () => {
              const result = sqlite.prepare(sql).run(...values);
              return { meta: { changes: Number(result.changes) } };
            },
            first: async () => sqlite.prepare(sql).get(...values) ?? null,
            all: async () => ({ results: sqlite.prepare(sql).all(...values).map((row) => ({ ...row })) })
          };
        }
      };
    }
  };
  return { sqlite, d1 };
}

function createBucket() {
  const objects = new Map();
  return {
    objects,
    async put(key, value, options) {
      objects.set(key, {
        bytes: value instanceof Uint8Array ? value : new Uint8Array(value),
        contentType: options.httpMetadata.contentType
      });
    },
    async get(key) {
      const object = objects.get(key);
      if (!object) return null;
      return {
        body: new Blob([object.bytes]).stream(),
        size: object.bytes.length
      };
    },
    async delete(key) {
      objects.delete(key);
    }
  };
}

async function seedOrder(sqlite, credential, id = "order-file") {
  sqlite.prepare(`INSERT INTO orders (
    id, package_id, amount_total, currency, status, project_status,
    onboarding_token_hash, onboarding_token_expires_at
  ) VALUES (?, 'starter', 49900, 'usd', 'paid', 'awaiting_onboarding', ?, datetime('now', '+30 days'))`)
    .run(id, credential.tokenHash);
}

test("customer upload validates content and scopes downloads to the paid order token", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  const credential = await createOnboardingCredential();
  const otherCredential = await createOnboardingCredential();
  await seedOrder(sqlite, credential, "order-file");
  await seedOrder(sqlite, otherCredential, "order-other");
  const bucket = createBucket();
  const env = {
    NORTHMARK_DB: d1,
    NORTHMARK_UPLOADS: bucket,
    SITE_URL: siteUrl
  };
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  const request = new Request(`${siteUrl}/api/onboarding/files`, {
    method: "POST",
    headers: {
      Origin: siteUrl,
      Authorization: `Bearer ${credential.token}`,
      "Content-Type": "image/png",
      "X-File-Name": "brand-logo.png"
    },
    body: png
  });
  const uploadResponse = await uploadOnboardingFile(request, env);
  assert.equal(uploadResponse.status, 201);
  const uploaded = await uploadResponse.json();
  assert.equal(uploaded.name, "brand-logo.png");
  const stored = sqlite.prepare("SELECT object_key, content_type, byte_size FROM onboarding_files WHERE id = ?")
    .get(uploaded.id);
  assert.equal(stored.content_type, "image/png");
  assert.equal(stored.byte_size, png.length);
  assert.equal(bucket.objects.has(stored.object_key), true);

  const otherRequest = new Request(`${siteUrl}/api/onboarding/files/${uploaded.id}`, {
    headers: { Authorization: `Bearer ${otherCredential.token}` }
  });
  assert.equal((await downloadOnboardingFile(otherRequest, env, uploaded.id)).status, 404);
  const authorizedRequest = new Request(`${siteUrl}/api/onboarding/files/${uploaded.id}`, {
    headers: { Authorization: `Bearer ${credential.token}` }
  });
  const download = await downloadOnboardingFile(authorizedRequest, env, uploaded.id);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), png);
});

test("upload rejects cross-origin requests and mismatched file signatures", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  const credential = await createOnboardingCredential();
  await seedOrder(sqlite, credential);
  const bucket = createBucket();
  const env = { NORTHMARK_DB: d1, NORTHMARK_UPLOADS: bucket, SITE_URL: siteUrl };

  const makeRequest = (origin, contentType, bytes) => new Request(`${siteUrl}/api/onboarding/files`, {
    method: "POST",
    headers: {
      Origin: origin,
      Authorization: `Bearer ${credential.token}`,
      "Content-Type": contentType,
      "X-File-Name": "upload.bin"
    },
    body: bytes
  });
  assert.equal((await uploadOnboardingFile(
    makeRequest("https://attacker.example", "image/png", new Uint8Array([1])),
    env
  )).status, 403);
  assert.equal((await uploadOnboardingFile(
    makeRequest(siteUrl, "image/png", new Uint8Array([1, 2, 3])),
    env
  )).status, 400);
  assert.equal(bucket.objects.size, 0);
});

test("customer file downloads are denied after onboarding is submitted", async (t) => {
  const { sqlite, d1 } = createDatabase(t);
  const credential = await createOnboardingCredential();
  await seedOrder(sqlite, credential);
  sqlite.prepare("UPDATE orders SET onboarding_status = 'submitted' WHERE id = 'order-file'").run();
  const bucket = createBucket();
  const env = { NORTHMARK_DB: d1, NORTHMARK_UPLOADS: bucket, SITE_URL: siteUrl };
  const request = new Request(`${siteUrl}/api/onboarding/files/file-1`, {
    headers: { Authorization: `Bearer ${credential.token}` }
  });

  assert.equal((await downloadOnboardingFile(request, env, "file-1")).status, 401);
});
