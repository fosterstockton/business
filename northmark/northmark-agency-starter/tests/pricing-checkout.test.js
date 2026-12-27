import assert from "node:assert/strict";
import test from "node:test";
import { checkoutRequest, initPricingCheckout, validCheckoutUrl } from "../src/scripts/pricing-checkout.js";

test("checkoutRequest creates the correct package and maintenance payloads", () => {
  assert.deepEqual(checkoutRequest("package", "starter"), {
    url: "/api/checkout/package",
    body: { package: "starter" }
  });
  assert.deepEqual(checkoutRequest("maintenance", "professional"), {
    url: "/api/checkout/maintenance",
    body: { plan: "professional" }
  });
  assert.throws(() => checkoutRequest("unknown", "starter"), /Unsupported checkout type/);
});

test("pricing listener prevents duplicate submissions and redirects only to Stripe Checkout", async () => {
  let clickHandler;
  const status = { textContent: "" };
  const button = {
    dataset: { checkout: "package", identifier: "starter" },
    disabled: false,
    addEventListener(type, handler) {
      if (type === "click") clickHandler = handler;
    }
  };
  const documentRef = {
    querySelector(selector) { return selector === "#checkout-status" ? status : null; },
    querySelectorAll(selector) { return selector === "[data-checkout]" ? [button] : []; }
  };
  const storage = new Map();
  let assignedUrl = "";
  let fetchCount = 0;
  const windowRef = {
    location: {
      search: "",
      assign(url) { assignedUrl = url; }
    },
    sessionStorage: {
      getItem(key) { return storage.get(key) ?? null; },
      setItem(key, value) { storage.set(key, value); },
      removeItem(key) { storage.delete(key); }
    },
    crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000000" },
    async fetch(url, options) {
      fetchCount++;
      return {
        ok: true,
        status: 200,
        json: async () => ({ url: "https://checkout.stripe.com/c/pay/cs_test_example" }),
        url,
        options
      };
    }
  };

  initPricingCheckout(documentRef, windowRef);
  assert.equal(typeof clickHandler, "function");

  await Promise.all([clickHandler(), clickHandler()]);
  assert.equal(fetchCount, 1);
  assert.equal(status.textContent, "Connecting to secure Stripe Checkout…");
  assert.equal(assignedUrl, "https://checkout.stripe.com/c/pay/cs_test_example");
  assert.equal(button.disabled, false);
});

test("pricing listener displays a useful server error", async () => {
  let clickHandler;
  const status = { textContent: "" };
  const button = {
    dataset: { checkout: "maintenance", identifier: "business" },
    disabled: false,
    addEventListener(type, handler) {
      if (type === "click") clickHandler = handler;
    }
  };
  const documentRef = {
    querySelector() { return status; },
    querySelectorAll() { return [button]; }
  };
  const storage = new Map();
  const windowRef = {
    location: { search: "", assign() {} },
    sessionStorage: {
      getItem(key) { return storage.get(key) ?? null; },
      setItem(key, value) { storage.set(key, value); },
      removeItem(key) { storage.delete(key); }
    },
    crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000001" },
    async fetch() {
      return { ok: false, status: 503, json: async () => ({ error: "Checkout is temporarily unavailable." }) };
    }
  };

  initPricingCheckout(documentRef, windowRef);
  await clickHandler();
  assert.equal(status.textContent, "Checkout is temporarily unavailable.");
  assert.equal(button.disabled, false);
});

test("validCheckoutUrl accepts only HTTPS Stripe Checkout hosts", () => {
  assert.equal(validCheckoutUrl("https://checkout.stripe.com/c/pay/cs_test_example")?.hostname, "checkout.stripe.com");
  assert.equal(validCheckoutUrl("http://checkout.stripe.com/c/pay/cs_test_example"), null);
  assert.equal(validCheckoutUrl("https://attacker.example/c/pay/cs_test_example"), null);
  assert.equal(validCheckoutUrl("not-a-url"), null);
  assert.equal(validCheckoutUrl(null), null);
});
