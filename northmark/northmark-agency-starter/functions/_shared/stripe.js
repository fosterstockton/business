import Stripe from "stripe";

export function createStripeClient(secretKey) {
  return new Stripe(secretKey, {
    httpClient: Stripe.createFetchHttpClient()
  });
}

export function createStripeCryptoProvider() {
  return Stripe.createSubtleCryptoProvider();
}
