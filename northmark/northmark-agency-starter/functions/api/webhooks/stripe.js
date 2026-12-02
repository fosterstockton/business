import { handleStripeWebhook } from "../../_shared/webhook.js";

export const onRequest = ({ request, env }) => handleStripeWebhook(request, env);
