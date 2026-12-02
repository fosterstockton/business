const packageNames = {
  starter: "Starter website",
  business: "Business website",
  professional: "Professional website"
};

const planNames = {
  starter: "Starter maintenance",
  business: "Business maintenance",
  professional: "Professional maintenance"
};

const projectStatusLabels = {
  awaiting_onboarding: "Awaiting your onboarding details",
  onboarding_submitted: "Onboarding received",
  in_progress: "Project in progress",
  awaiting_customer_review: "Ready for your review",
  completed: "Project completed",
  cancelled: "Project cancelled"
};

function clean(value, maxLength = 500) {
  return typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, maxLength)
    : "";
}

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;"
  })[character]);
}

function safeLink(value, allowedHosts = []) {
  if (typeof value !== "string") return "";
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))
      || url.username
      || url.password
      || (allowedHosts.length && !allowedHosts.includes(url.hostname))
    ) {
      return "";
    }
    return url.href;
  } catch {
    return "";
  }
}

function safeSiteLink(value, siteUrl) {
  const link = safeLink(value, []);
  if (!link || typeof siteUrl !== "string") return "";
  try {
    return new URL(link).origin === new URL(siteUrl).origin ? link : "";
  } catch {
    return "";
  }
}

function plainText(value) {
  return value
    .replace(/<[^>]*>/g, "")
    .replace(/&(amp|lt|gt|quot|#39);/g, (entity) => ({
      "&amp;": "&",
      "&lt;": "<",
      "&gt;": ">",
      "&quot;": "\"",
      "&#39;": "'"
    })[entity]);
}

function amountLabel(amount, currency) {
  if (!Number.isSafeInteger(amount) || typeof currency !== "string" || !/^[a-z]{3}$/i.test(currency)) {
    return "as shown on your Stripe receipt";
  }
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: currency.toUpperCase()
    }).format(amount / 100);
  } catch {
    return `${(amount / 100).toFixed(2)} ${currency.toUpperCase()}`;
  }
}

function emailShell(title, paragraphs, action, footer) {
  const paragraphHtml = paragraphs.map((paragraph) =>
    `<p style="margin:0 0 16px;color:#46524e;font-size:16px;line-height:1.65">${paragraph}</p>`
  ).join("");
  const actionHtml = action
    ? `<p style="margin:28px 0"><a href="${escapeHtml(action.url)}" style="display:inline-block;border-radius:999px;background:#202b2a;color:#fffefa;text-decoration:none;padding:14px 22px;font-size:14px;font-weight:700">${escapeHtml(action.label)}</a></p>`
    : "";
  const footerHtml = footer
    ? `<p style="margin:24px 0 0;color:#65716c;font-size:13px;line-height:1.6">${footer}</p>`
    : "";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head><body style="margin:0;background:#f6f5f1;color:#202b2a;font-family:Arial,Helvetica,sans-serif"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f6f5f1;padding:24px 12px"><tr><td align="center"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#fffefa;border:1px solid #e4e3dc;border-radius:16px"><tr><td style="padding:28px 28px 8px"><p style="margin:0;color:#202b2a;font-size:18px;font-weight:700;letter-spacing:-.05em">northmark<span style="color:#a64f38">.</span></p></td></tr><tr><td style="padding:8px 28px 28px"><h1 style="margin:8px 0 20px;color:#202b2a;font-family:Georgia,serif;font-size:30px;font-weight:400;line-height:1.15">${escapeHtml(title)}</h1>${paragraphHtml}${actionHtml}${footerHtml}<p style="margin:28px 0 0;padding-top:18px;border-top:1px solid #e4e3dc;color:#65716c;font-size:12px;line-height:1.6">Northmark · Thoughtful websites for small business</p></td></tr></table></td></tr></table></body></html>`;
  const text = [
    title,
    "",
    ...paragraphs.map(plainText),
    ...(action ? ["", `${action.label}: ${action.url}`] : []),
    ...(footer ? ["", plainText(footer)] : []),
    "",
    "Northmark · Thoughtful websites for small business"
  ].join("\n\n");
  return { html, text };
}

function contactGreeting(data) {
  const name = clean(data.customerName, 120);
  return name ? `Hello ${escapeHtml(name)},` : "Hello,";
}

function greetingText(data) {
  const name = clean(data.customerName, 120);
  return name ? `Hello ${name},` : "Hello,";
}

function invoiceAction(data, label) {
  const url = safeLink(data.hostedInvoiceUrl, ["invoice.stripe.com"]);
  return url ? { label, url } : null;
}

function template(type, data, siteUrl) {
  const itemName = packageNames[data.packageId] ?? "website package";
  const planName = planNames[data.planId] ?? "maintenance plan";
  const amount = amountLabel(data.amountTotal ?? data.amountPaid ?? data.amountDue, data.currency);
  const onboardingUrl = safeSiteLink(data.onboardingUrl, siteUrl);
  const dashboardUrl = safeSiteLink(data.dashboardUrl, siteUrl);
  const invoiceLink = invoiceAction(data, "View your secure Stripe invoice");
  const paragraphs = [];
  let title = "A note from Northmark";
  let action = null;
  let footer = "";
  let subject = "A note from Northmark";

  switch (type) {
    case "package_paid_customer":
      title = "Your website package is confirmed";
      subject = `Payment confirmed — ${itemName}`;
      paragraphs.push(contactGreeting(data), `We’ve received your ${escapeHtml(itemName.toLowerCase())} payment of <strong>${escapeHtml(amount)}</strong>.`);
      paragraphs.push("Your next step is to share details about your business, content, and website goals through the secure onboarding form.");
      if (onboardingUrl) action = { label: "Start onboarding", url: onboardingUrl };
      footer = "This payment confirmation is based on a verified Stripe notification.";
      break;
    case "onboarding_invitation":
      title = "Welcome to Northmark";
      subject = "Welcome — let’s get your website started";
      paragraphs.push(contactGreeting(data), `Thank you for choosing the ${escapeHtml(itemName.toLowerCase())}. The onboarding form saves your progress, so you can return using this secure link.`);
      paragraphs.push("Please include your business information, preferred pages, style direction, contact details, and any useful content or files.");
      if (onboardingUrl) action = { label: "Open your onboarding form", url: onboardingUrl };
      footer = "Keep this link private. It grants access to the onboarding information for your order.";
      break;
    case "package_paid_owner":
      title = "A new website order is paid";
      subject = `New paid order — ${itemName}`;
      paragraphs.push(`Order: <strong>${escapeHtml(clean(data.orderId, 80))}</strong>`);
      paragraphs.push(`Package: ${escapeHtml(itemName)} · Amount: ${escapeHtml(amount)}`);
      paragraphs.push(`Customer: ${escapeHtml(clean(data.customerName, 120) || "Not provided")} · ${escapeHtml(clean(data.customerEmail, 254) || "No email supplied")}`);
      if (dashboardUrl) action = { label: "Open order dashboard", url: dashboardUrl };
      break;
    case "maintenance_subscription_confirmation":
      title = "Your maintenance subscription is active";
      subject = `Maintenance subscription confirmed — ${planName}`;
      paragraphs.push(contactGreeting(data), `Your ${escapeHtml(planName.toLowerCase())} subscription is active. The initial payment was ${escapeHtml(amount)}.`);
      if (invoiceLink) action = invoiceLink;
      footer = "Subscription status is based on verified Stripe events.";
      break;
    case "maintenance_payment_receipt":
      title = "Your maintenance payment is confirmed";
      subject = "Northmark maintenance payment receipt";
      paragraphs.push(contactGreeting(data), `We’ve recorded your maintenance payment of <strong>${escapeHtml(amount)}</strong>.`);
      if (invoiceLink) action = invoiceLink;
      break;
    case "maintenance_payment_failed":
      title = "Action needed for your maintenance payment";
      subject = "Payment issue with your Northmark maintenance plan";
      paragraphs.push(contactGreeting(data), `Stripe reported that the latest maintenance payment of ${escapeHtml(amount)} did not complete. Please review your invoice or payment method.`);
      if (invoiceLink) action = invoiceLink;
      footer = "If you have already updated your payment details, you can ignore this message.";
      break;
    case "maintenance_payment_action_required":
      title = "Your maintenance payment needs approval";
      subject = "Payment approval needed for your Northmark maintenance plan";
      paragraphs.push(contactGreeting(data), `Your maintenance payment of ${escapeHtml(amount)} requires an additional step with your payment provider.`);
      if (invoiceLink) action = invoiceLink;
      footer = "Northmark does not receive or store your card details.";
      break;
    case "maintenance_subscription_cancelled_customer":
      title = "Your maintenance subscription has ended";
      subject = "Northmark maintenance subscription cancelled";
      paragraphs.push(contactGreeting(data), "Stripe has confirmed that your maintenance subscription is canceled. No further recurring payments should be initiated for this subscription.");
      break;
    case "maintenance_subscription_cancelled_owner":
      title = "A maintenance subscription was canceled";
      subject = "Maintenance subscription cancellation";
      paragraphs.push(`Subscription: ${escapeHtml(clean(data.subscriptionId, 100))}`);
      paragraphs.push(`Customer: ${escapeHtml(clean(data.customerName, 120) || "Not provided")} · ${escapeHtml(clean(data.customerEmail, 254) || "No email on file")}`);
      if (dashboardUrl) action = { label: "Open order dashboard", url: dashboardUrl };
      break;
    case "new_maintenance_subscription_owner":
      title = "A new maintenance subscription is paid";
      subject = "New paid Northmark maintenance subscription";
      paragraphs.push(`Plan: ${escapeHtml(planName)} · Initial payment: ${escapeHtml(amount)}`);
      paragraphs.push(`Customer: ${escapeHtml(clean(data.customerName, 120) || "Not provided")} · ${escapeHtml(clean(data.customerEmail, 254) || "No email on file")}`);
      if (dashboardUrl) action = { label: "Open order dashboard", url: dashboardUrl };
      break;
    case "maintenance_payment_failed_owner":
      title = "A maintenance payment failed";
      subject = "Northmark maintenance payment failed";
      paragraphs.push(`Invoice: ${escapeHtml(clean(data.invoiceId, 100))} · Amount due: ${escapeHtml(amount)}`);
      paragraphs.push(`Customer: ${escapeHtml(clean(data.customerName, 120) || "Not provided")} · ${escapeHtml(clean(data.customerEmail, 254) || "No email on file")}`);
      if (dashboardUrl) action = { label: "Open order dashboard", url: dashboardUrl };
      break;
    case "onboarding_completed_owner":
      title = "Customer onboarding is complete";
      subject = `Onboarding submitted — ${clean(data.businessName, 120) || "new project"}`;
      paragraphs.push(`Order: <strong>${escapeHtml(clean(data.orderId, 80))}</strong> · Package: ${escapeHtml(itemName)}`);
      paragraphs.push(`Business: ${escapeHtml(clean(data.businessName, 120) || "Not provided")}`);
      paragraphs.push(`Primary contact: ${escapeHtml(clean(data.contactName, 120) || "Not provided")} · ${escapeHtml(clean(data.contactEmail, 254) || "Not provided")}`);
      if (dashboardUrl) action = { label: "Review onboarding securely", url: dashboardUrl };
      break;
    case "onboarding_reminder":
      title = "A reminder to complete your website onboarding";
      subject = "Reminder: share your website details with Northmark";
      paragraphs.push(contactGreeting(data), `Your ${escapeHtml(itemName.toLowerCase())} is ready for the next step. Complete the onboarding form so we can learn about your business and project goals.`);
      if (onboardingUrl) action = { label: "Continue onboarding", url: onboardingUrl };
      footer = "If you have already submitted the form, no action is needed.";
      break;
    case "project_status_update_customer": {
      const label = projectStatusLabels[data.projectStatus] ?? "Project status updated";
      title = "An update on your Northmark project";
      subject = `Project update — ${label}`;
      paragraphs.push(contactGreeting(data), `Your ${escapeHtml(itemName.toLowerCase())} project status is now: <strong>${escapeHtml(label)}</strong>.`);
      paragraphs.push(clean(data.statusNote, 800) ? escapeHtml(clean(data.statusNote, 800)) : "Reply to this email if you have any questions.");
      break;
    }
    case "project_status_update_owner":
      title = "A project status changed";
      subject = `Project status changed — ${clean(data.orderId, 80)}`;
      paragraphs.push(`Order: <strong>${escapeHtml(clean(data.orderId, 80))}</strong> · Package: ${escapeHtml(itemName)}`);
      paragraphs.push(`Customer: ${escapeHtml(clean(data.customerName, 120) || "Not provided")} · ${escapeHtml(clean(data.customerEmail, 254) || "No email supplied")}`);
      paragraphs.push(`New status: <strong>${escapeHtml(projectStatusLabels[data.projectStatus] ?? "Updated")}</strong>`);
      if (dashboardUrl) action = { label: "Open order dashboard", url: dashboardUrl };
      break;
    default:
      return null;
  }

  const rendered = emailShell(title, paragraphs, action, footer);
  return { subject, ...rendered };
}

export function renderEmail(emailType, templateData, { siteUrl } = {}) {
  if (!templateData || typeof templateData !== "object" || Array.isArray(templateData)) return null;
  return template(emailType, templateData, siteUrl);
}
