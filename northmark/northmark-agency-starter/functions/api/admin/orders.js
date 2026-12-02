import { getOwnerIdentity } from "../../_shared/access.js";
import { jsonResponse } from "../../_shared/http.js";
import { listOwnerOrders } from "../../_shared/orders.js";

export async function onRequest({ request, env }) {
  if (request.method !== "GET") return jsonResponse({ error: "Only GET is allowed." }, 405);
  if (!env.NORTHMARK_DB) return jsonResponse({ error: "Order management is not configured." }, 503);
  if (!await getOwnerIdentity(request, env)) {
    return jsonResponse({ error: "Owner authentication is required." }, 403);
  }
  return jsonResponse({ orders: await listOwnerOrders(env.NORTHMARK_DB) });
}
