import { getOwnerIdentity } from "../../../_shared/access.js";
import { downloadOwnerOnboardingFile } from "../../../_shared/onboarding-files.js";
import { jsonResponse } from "../../../_shared/http.js";

export async function onRequest({ request, env, params }) {
  if (request.method !== "GET") return jsonResponse({ error: "Only GET is allowed." }, 405);
  if (!await getOwnerIdentity(request, env)) {
    return jsonResponse({ error: "Owner authentication is required." }, 403);
  }
  return downloadOwnerOnboardingFile(env.NORTHMARK_DB, env.NORTHMARK_UPLOADS, params.id);
}
