export function checkoutRequest(kind, identifier) {
  if (kind === "package") return { url: "/api/checkout/package", body: { package: identifier } };
  if (kind === "maintenance") return { url: "/api/checkout/maintenance", body: { plan: identifier } };
  throw new Error("Unsupported checkout type.");
}

export function validCheckoutUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && url.hostname === "checkout.stripe.com") return url;
  } catch {
    return null;
  }
  return null;
}

export function initPricingCheckout(documentRef = document, windowRef = window) {
  const status = documentRef.querySelector("#checkout-status");
  const buttons = Array.from(documentRef.querySelectorAll("[data-checkout]"));
  if (!status || buttons.length === 0) return;

  if (new URLSearchParams(windowRef.location.search).get("checkout") === "cancelled") {
    status.textContent = "Checkout was canceled. No payment confirmation was received; you can try again whenever you're ready.";
  }

  let inFlight = false;

  for (const button of buttons) {
    button.addEventListener("click", async () => {
      if (inFlight || button.disabled) return;

      const kind = button.dataset.checkout;
      const identifier = button.dataset.identifier;
      if (!identifier || (kind !== "package" && kind !== "maintenance")) {
        status.textContent = "Checkout configuration is invalid. Please contact Northmark.";
        return;
      }

      let request;
      try {
        request = checkoutRequest(kind, identifier);
      } catch {
        status.textContent = "Checkout configuration is invalid. Please contact Northmark.";
        return;
      }

      inFlight = true;
      for (const item of buttons) item.disabled = true;
      status.textContent = "Connecting to secure Stripe Checkout…";

      const storageKey = `northmark-checkout-${kind}-${identifier}`;
      let requestId;
      try {
        requestId = windowRef.sessionStorage.getItem(storageKey);
        if (!requestId) {
          requestId = windowRef.crypto.randomUUID();
          windowRef.sessionStorage.setItem(storageKey, requestId);
        }
      } catch {
        status.textContent = "We couldn't safely prepare checkout. Please try again or contact Northmark.";
        inFlight = false;
        for (const item of buttons) item.disabled = false;
        return;
      }

      try {
        const response = await windowRef.fetch(request.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": requestId
          },
          body: JSON.stringify(request.body)
        });

        let result = null;
        try {
          result = await response.json();
        } catch {
          result = null;
        }

        if (!response.ok || typeof result?.url !== "string") {
          if (response.status === 409) windowRef.sessionStorage.removeItem(storageKey);
          status.textContent = typeof result?.error === "string"
            ? result.error
            : response.status >= 500
              ? "Checkout is temporarily unavailable. Please try again or contact Northmark."
              : "We couldn't start checkout. Please try again or contact Northmark.";
          return;
        }

        const checkoutUrl = validCheckoutUrl(result.url);
        if (!checkoutUrl) {
          status.textContent = "We couldn't open secure checkout. Please contact Northmark.";
          return;
        }

        windowRef.sessionStorage.removeItem(storageKey);
        windowRef.location.assign(checkoutUrl.href);
      } catch {
        status.textContent = "We couldn't connect to checkout. Please check your connection and try again.";
      } finally {
        inFlight = false;
        for (const item of buttons) item.disabled = false;
      }
    });
  }
}
