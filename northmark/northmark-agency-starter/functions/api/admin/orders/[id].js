import { getOwnerIdentity } from "../../../_shared/access.js";
import { jsonResponse } from "../../../_shared/http.js";
import { getOwnerOrder, updateOwnerOrder } from "../../../_shared/orders.js";

export async function onRequest({ request, env, params }) {
  if (!await getOwnerIdentity(request, env)) {
    return jsonResponse({ error: "Owner authentication is required." }, 403);
  }
  if (request.method === "PATCH") return updateOwnerOrder(request, env, params.id);
  if (request.method !== "GET") return jsonResponse({ error: "Only GET and PATCH are allowed." }, 405);
  if (!env.NORTHMARK_DB) return jsonResponse({ error: "Order management is not configured." }, 503);
  const order = await getOwnerOrder(env.NORTHMARK_DB, params.id);
  return order
    ? jsonResponse({ order })
    : jsonResponse({ error: "Order was not found." }, 404);
}
