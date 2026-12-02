import { handleCheckout } from "../../_shared/checkout.js";

export const onRequest = ({ request, env }) => handleCheckout(request, env, "maintenance");
