import assert from "node:assert/strict";
import test from "node:test";
import { renderEmail } from "../functions/_shared/email-templates.js";

test("customer content is escaped and unsafe action URLs are omitted", () => {
  const rendered = renderEmail("package_paid_customer", {
    packageId: "starter",
    customerName: '<img src=x onerror="alert(1)">\r\nSubject injection',
    amountTotal: 49900,
    currency: "usd",
    onboardingUrl: "https://attacker.example/steal"
  }, { siteUrl: "https://northmarkweb.org" });

  assert.ok(rendered);
  assert.doesNotMatch(rendered.html, /<img src=x/);
  assert.match(rendered.html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.doesNotMatch(rendered.subject, /[\r\n]/);
  assert.doesNotMatch(rendered.html, /attacker\.example/);
});

test("all configured lifecycle email types render subject, HTML, and text", () => {
  const types = [
    "package_paid_customer",
    "onboarding_invitation",
    "package_paid_owner",
    "maintenance_subscription_confirmation",
    "maintenance_payment_receipt",
    "maintenance_payment_failed",
    "maintenance_payment_action_required",
    "maintenance_subscription_cancelled_customer",
    "maintenance_subscription_cancelled_owner",
    "new_maintenance_subscription_owner",
    "maintenance_payment_failed_owner",
    "onboarding_completed_owner",
    "onboarding_reminder",
    "project_status_update_customer",
    "project_status_update_owner"
  ];

  for (const type of types) {
    const rendered = renderEmail(type, {
      packageId: "starter",
      planId: "starter",
      projectStatus: "in_progress",
      amountPaid: 7900,
      amountDue: 7900,
      currency: "usd",
      customerName: "Casey",
      customerEmail: "casey@example.com",
      hostedInvoiceUrl: "https://invoice.stripe.com/i/test",
      onboardingUrl: "https://northmarkweb.org/onboarding#token",
      dashboardUrl: "https://northmarkweb.org/admin/orders"
    }, { siteUrl: "https://northmarkweb.org" });
    assert.ok(rendered?.subject, `${type} should have a subject`);
    assert.ok(rendered.html.includes("<!doctype html>"), `${type} should have HTML`);
    assert.ok(rendered.text.length > 0, `${type} should have plain text`);
  }
});
