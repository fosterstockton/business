import { getOwnerIdentity } from "./_shared/access.js";

export async function onRequest({ request, env, next }) {
  const { pathname } = new URL(request.url);
  if (pathname === "/admin" || pathname.startsWith("/admin/")) {
    if (!await getOwnerIdentity(request, env)) {
      return new Response("Not found.", {
        status: 404,
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff"
        }
      });
    }
  }
  return next();
}
