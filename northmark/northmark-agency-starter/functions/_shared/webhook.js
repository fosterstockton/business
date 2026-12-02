import {
  isTestSecretKey,
  jsonResponse,
  MAX_WEBHOOK_BODY_BYTES,
  methodNotAllowed,
  readRawBody,
  isValidEmail
} from "./http.js";
import { matchesExpectedCheckoutTotal } from "./checkout.js";
import { createStripeClient, createStripeCryptoProvider } from "./stripe.js";
import { createOnboardingCredential } from "./onboarding.js";

const knownPlans = new Set(["starter", "business", "professional"]);
const handledEventTypes = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "invoice.paid",
  "invoice.payment_succeeded",
  "invoice.payment_failed",
  "invoice.payment_action_required"
]);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const eventGuard = "EXISTS (SELECT 1 FROM stripe_webhook_events WHERE event_id = ? AND processed_at IS NULL)";

function objectId(value) {
  if (typeof value === "string") return value;
  return typeof value?.id === "string" ? value.id : null;
}

function projectId(metadata) {
  const value = metadata?.northmark_project_id;
  return typeof value === "string" && uuidPattern.test(value) ? value : null;
}

function optionalCustomerDetail(value) {
  if (typeof value !== "string") return null;
  const detail = value.trim();
  return detail || null;
}

function customerEmail(value) {
  const email = optionalCustomerDetail(value);
  return isValidEmail(email) ? email : null;
}

function subscriptionPeriod(subscription) {
  const item = subscription.items?.data?.[0];
  return {
    start: Number.isSafeInteger(subscription.current_period_start)
      ? subscription.current_period_start
      : Number.isSafeInteger(item?.current_period_start) ? item.current_period_start : null,
    end: Number.isSafeInteger(subscription.current_period_end)
      ? subscription.current_period_end
      : Number.isSafeInteger(item?.current_period_end) ? item.current_period_end : null
  };
}

function subscriptionDetails(subscription, metadata, sessionId, source, eventCreated) {
  if (
    metadata?.northmark_app !== "northmark"
    || !knownPlans.has(metadata.northmark_plan)
    || typeof subscription?.id !== "string"
  ) {
    return null;
  }

  const item = subscription.items?.data?.[0];
  const itemPrice = item?.price;
  const amount = itemPrice?.unit_amount;
  const currency = itemPrice?.currency;
  if (!Number.isSafeInteger(amount) || amount <= 0 || typeof currency !== "string") {
    return null;
  }

  const period = subscriptionPeriod(subscription);
  const existingId = metadata.northmark_subscription_id;
  const customerName = optionalCustomerDetail(subscription.customer_details?.name);
  const customerEmailAddress = customerEmail(subscription.customer_details?.email);
  return {
    id: typeof existingId === "string" && uuidPattern.test(existingId) ? existingId : crypto.randomUUID(),
    checkoutSessionId: sessionId,
    customerId: objectId(subscription.customer),
    subscriptionId: subscription.id,
    planId: metadata.northmark_plan,
    projectId: projectId(metadata),
    amount,
    currency,
    status: typeof subscription.status === "string" ? subscription.status : "pending",
    currentPeriodStart: period.start,
    currentPeriodEnd: period.end,
    customerName,
    customerEmail: customerEmailAddress,
    customerContactEventCreated: customerName || customerEmailAddress
      ? Number.isSafeInteger(eventCreated) ? eventCreated : null
      : null,
    source: source === "payment_link" || metadata.northmark_source === "payment_link" ? "payment_link" : "website",
    eventCreated: Number.isSafeInteger(eventCreated) ? eventCreated : null
  };
}

function orderMutation(event, session, status) {
  const metadata = session.metadata;
  const orderId = metadata?.northmark_order_id;
  if (
    metadata?.northmark_app !== "northmark"
    || !knownPlans.has(metadata.northmark_package)
    || typeof orderId !== "string"
    || typeof session.id !== "string"
  ) {
    return null;
  }

  const isPaid = status === "paid";
  if (
    isPaid
    && !matchesExpectedCheckoutTotal(
      "package",
      metadata.northmark_package,
      session.amount_total,
      session.currency
    )
  ) {
    return null;
  }

  const allowedStatuses = status === "paid"
    ? "status IN ('pending', 'awaiting_payment', 'paid')"
    : status === "awaiting_payment"
      ? "status IN ('pending', 'awaiting_payment')"
      : "status IN ('pending', 'awaiting_payment', 'failed', 'expired')";
  const nextStatus = status === "awaiting_payment"
    ? "CASE WHEN status = 'pending' THEN 'awaiting_payment' ELSE status END"
    : status === "paid"
      ? "CASE WHEN status = 'paid' THEN status ELSE ? END"
      : "CASE WHEN status IN ('failed', 'expired') THEN status ELSE ? END";
  const assignments = isPaid
    ? `status = ${nextStatus},
          paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP),
          project_status = CASE
            WHEN project_status = 'awaiting_payment' THEN 'awaiting_onboarding'
            ELSE project_status
          END,
          amount_total = ?,
          currency = ?,
          customer_name = COALESCE(customer_name, ?),
          customer_email = COALESCE(customer_email, ?)`
    : `status = ${nextStatus}`;
  const parameters = [
    session.id,
    objectId(session.payment_intent),
    objectId(session.customer)
  ];
  if (isPaid) {
    parameters.push(
      status,
      session.amount_total,
      session.currency,
      optionalCustomerDetail(session.customer_details?.name),
      optionalCustomerDetail(session.customer_details?.email)
    );
  } else if (status !== "awaiting_payment") {
    parameters.push(status);
  }
  parameters.push(
    orderId,
    session.id
  );
  if (isPaid) parameters.push(session.amount_total, session.currency);
  parameters.push(event.id);

  return {
    sql: `UPDATE orders
      SET stripe_checkout_session_id = COALESCE(stripe_checkout_session_id, ?),
          stripe_payment_intent_id = COALESCE(?, stripe_payment_intent_id),
          stripe_customer_id = COALESCE(?, stripe_customer_id),
          ${assignments},
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
        AND (stripe_checkout_session_id IS NULL OR stripe_checkout_session_id = ?)
        ${isPaid ? "AND amount_total = ? AND currency = ?" : ""}
        AND ${allowedStatuses}
        AND ${eventGuard}`,
    parameters
  };
}

function subscriptionMutation(event, details) {
  if (!details) return null;
  const isCurrentEvent = `(excluded.last_subscription_event_created IS NULL
    AND subscriptions.last_subscription_event_created IS NULL
    OR excluded.last_subscription_event_created IS NOT NULL
      AND (subscriptions.last_subscription_event_created IS NULL
        OR excluded.last_subscription_event_created >= subscriptions.last_subscription_event_created))`;

  return {
    sql: `INSERT INTO subscriptions (
        id, stripe_checkout_session_id, stripe_customer_id, stripe_subscription_id,
        plan_id, project_id, amount_total, currency, status, source,
        current_period_start, current_period_end,
        last_subscription_event_created, customer_name, customer_email,
        customer_contact_event_created, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT DO UPDATE SET
        stripe_checkout_session_id = COALESCE(excluded.stripe_checkout_session_id, subscriptions.stripe_checkout_session_id),
        stripe_customer_id = COALESCE(excluded.stripe_customer_id, subscriptions.stripe_customer_id),
        stripe_subscription_id = COALESCE(excluded.stripe_subscription_id, subscriptions.stripe_subscription_id),
        customer_name = CASE
          WHEN excluded.customer_contact_event_created IS NOT NULL
            AND (subscriptions.customer_contact_event_created IS NULL
              OR excluded.customer_contact_event_created >= subscriptions.customer_contact_event_created)
            THEN COALESCE(excluded.customer_name, subscriptions.customer_name)
          ELSE subscriptions.customer_name
        END,
        customer_email = CASE
          WHEN excluded.customer_contact_event_created IS NOT NULL
            AND (subscriptions.customer_contact_event_created IS NULL
              OR excluded.customer_contact_event_created >= subscriptions.customer_contact_event_created)
            THEN COALESCE(excluded.customer_email, subscriptions.customer_email)
          ELSE subscriptions.customer_email
        END,
        customer_contact_event_created = CASE
          WHEN excluded.customer_contact_event_created IS NOT NULL
            AND (subscriptions.customer_contact_event_created IS NULL
              OR excluded.customer_contact_event_created >= subscriptions.customer_contact_event_created)
            THEN excluded.customer_contact_event_created
          ELSE subscriptions.customer_contact_event_created
        END,
        plan_id = excluded.plan_id,
        project_id = COALESCE(excluded.project_id, subscriptions.project_id),
        amount_total = CASE WHEN ${isCurrentEvent} THEN excluded.amount_total ELSE subscriptions.amount_total END,
        currency = CASE WHEN ${isCurrentEvent} THEN excluded.currency ELSE subscriptions.currency END,
        status = CASE
          WHEN excluded.status = 'pending'
            OR subscriptions.status = 'canceled'
            OR (subscriptions.status = 'incomplete_expired' AND excluded.status <> 'canceled')
            THEN subscriptions.status
          WHEN ${isCurrentEvent} THEN excluded.status
          ELSE subscriptions.status
        END,
        last_subscription_event_created = CASE
          WHEN excluded.last_subscription_event_created IS NOT NULL
            AND (subscriptions.last_subscription_event_created IS NULL
              OR excluded.last_subscription_event_created >= subscriptions.last_subscription_event_created)
            THEN excluded.last_subscription_event_created
          ELSE subscriptions.last_subscription_event_created
        END,
        current_period_start = CASE WHEN ${isCurrentEvent}
          THEN COALESCE(excluded.current_period_start, subscriptions.current_period_start)
          ELSE subscriptions.current_period_start END,
        current_period_end = CASE WHEN ${isCurrentEvent}
          THEN COALESCE(excluded.current_period_end, subscriptions.current_period_end)
          ELSE subscriptions.current_period_end END,
        source = excluded.source,
        updated_at = CURRENT_TIMESTAMP
      WHERE (subscriptions.stripe_subscription_id IS NULL
          OR subscriptions.stripe_subscription_id = excluded.stripe_subscription_id)
        AND ${eventGuard}`,
    parameters: [
      details.id,
      details.checkoutSessionId,
      details.customerId,
      details.subscriptionId,
      details.planId,
      details.projectId,
      details.amount,
      details.currency,
      details.status,
      details.source,
      details.currentPeriodStart,
      details.currentPeriodEnd,
      details.eventCreated,
      details.customerName,
      details.customerEmail,
      details.customerContactEventCreated,
      event.id
    ]
  };
}

function invoiceEventDetails(event) {
  const invoice = event.data?.object;
  const subscriptionId = objectId(invoice?.parent?.subscription_details?.subscription)
    ?? objectId(invoice?.subscription);
  if (
    ![
      "invoice.paid",
      "invoice.payment_succeeded",
      "invoice.payment_failed",
      "invoice.payment_action_required"
    ].includes(event.type)
    || !subscriptionId
    || typeof invoice?.id !== "string"
  ) {
    return null;
  }

  const eventCreated = Number.isSafeInteger(event.created)
    ? event.created
    : Number.isSafeInteger(invoice.created) ? invoice.created : null;
  if (eventCreated === null) return null;

  return {
    invoice,
    invoiceId: invoice.id,
    subscriptionId,
    eventId: event.id,
    eventCreated,
    invoiceCreated: Number.isSafeInteger(invoice.created) ? invoice.created : eventCreated,
    status: event.type === "invoice.paid" || event.type === "invoice.payment_succeeded"
      ? "paid"
      : event.type === "invoice.payment_action_required" ? "requires_action" : "payment_failed"
  };
}

function invoiceStateMutation(event, details) {
  return {
    sql: `INSERT INTO stripe_invoice_states (
        invoice_id, stripe_subscription_id, latest_event_created, latest_event_id,
        status, state_changed, updated_at
      )
      SELECT ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP
      WHERE EXISTS (
          SELECT 1 FROM subscriptions WHERE stripe_subscription_id = ?
        )
        AND ${eventGuard}
      ON CONFLICT(invoice_id) DO UPDATE SET
        latest_event_created = excluded.latest_event_created,
        latest_event_id = excluded.latest_event_id,
        state_changed = CASE
          WHEN stripe_invoice_states.status = excluded.status THEN 0
          ELSE 1
        END,
        status = excluded.status,
        updated_at = CURRENT_TIMESTAMP
      WHERE stripe_invoice_states.stripe_subscription_id = excluded.stripe_subscription_id
        AND (
          excluded.latest_event_created > COALESCE(stripe_invoice_states.latest_event_created, -1)
          OR (
            excluded.latest_event_created = stripe_invoice_states.latest_event_created
            AND (
              CASE excluded.status
                WHEN 'paid' THEN 3
                WHEN 'requires_action' THEN 2
                ELSE 1
              END > CASE stripe_invoice_states.status
                WHEN 'paid' THEN 3
                WHEN 'requires_action' THEN 2
                ELSE 1
              END
              OR (
                excluded.status = stripe_invoice_states.status
                AND (
                  stripe_invoice_states.latest_event_id IS NULL
                  OR excluded.latest_event_id > stripe_invoice_states.latest_event_id
                )
              )
            )
          )
        )`,
    parameters: [
      details.invoiceId,
      details.subscriptionId,
      details.eventCreated,
      details.eventId,
      details.status,
      details.subscriptionId,
      event.id
    ]
  };
}

function invoiceMutation(event, details, subscriptionStatus) {
  const { invoice, subscriptionId, invoiceId, eventCreated, invoiceCreated, status: invoiceStatus } = details;
  const isNewer = `(latest_invoice_created IS NULL
    OR ? > latest_invoice_created
    OR (? = latest_invoice_created
      AND (latest_invoice_event_created IS NULL OR ? >= latest_invoice_event_created)))`;
  const isNewerParameters = [invoiceCreated, invoiceCreated, eventCreated];

  return {
    sql: `UPDATE subscriptions
      SET latest_invoice_id = CASE WHEN ${isNewer} THEN ? ELSE latest_invoice_id END,
          latest_invoice_status = CASE WHEN ${isNewer} THEN ? ELSE latest_invoice_status END,
          latest_invoice_created = CASE WHEN ${isNewer} THEN ? ELSE latest_invoice_created END,
          latest_invoice_event_created = CASE WHEN ${isNewer} THEN ? ELSE latest_invoice_event_created END,
          status = CASE
            WHEN status IN ('canceled', 'incomplete_expired')
              OR ? < COALESCE(last_subscription_event_created, -1) THEN status
            ELSE ?
          END,
          last_subscription_event_created = CASE
            WHEN ${isNewer} AND ? >= COALESCE(last_subscription_event_created, -1) THEN ?
            ELSE last_subscription_event_created
          END,
          updated_at = CURRENT_TIMESTAMP
      WHERE stripe_subscription_id = ?
        AND ${eventGuard}
        AND EXISTS (
          SELECT 1 FROM stripe_invoice_states
          WHERE invoice_id = ?
            AND stripe_subscription_id = ?
            AND latest_event_id = ?
        )`,
    parameters: [
      ...isNewerParameters,
      invoice.id,
      ...isNewerParameters,
      invoiceStatus,
      ...isNewerParameters,
      invoiceCreated,
      ...isNewerParameters,
      eventCreated,
      eventCreated,
      subscriptionStatus,
      ...isNewerParameters,
      eventCreated,
      eventCreated,
      subscriptionId,
      event.id,
      invoiceId,
      subscriptionId,
      event.id
    ]
  };
}

function invoiceContactMutation(event, details) {
  const customerName = optionalCustomerDetail(details.invoice.customer_name);
  const customerEmailAddress = customerEmail(details.invoice.customer_email);
  if (!customerName && !customerEmailAddress) return null;

  return {
    sql: `UPDATE subscriptions
      SET customer_name = COALESCE(?, customer_name),
          customer_email = COALESCE(?, customer_email),
          customer_contact_event_created = ?
      WHERE stripe_subscription_id = ?
        AND ${eventGuard}
        AND ? >= COALESCE(customer_contact_event_created, -1)
        AND EXISTS (
          SELECT 1 FROM stripe_invoice_states
          WHERE invoice_id = ?
            AND stripe_subscription_id = ?
            AND latest_event_id = ?
        )`,
    parameters: [
      customerName,
      customerEmailAddress,
      details.invoiceCreated,
      details.subscriptionId,
      event.id,
      details.invoiceCreated,
      details.invoiceId,
      details.subscriptionId,
      event.id
    ]
  };
}

function subscriptionStatusMutation(event, subscription) {
  const eventCreated = Number.isSafeInteger(event.created) ? event.created : null;
  if (
    typeof subscription?.id !== "string"
    || typeof subscription.status !== "string"
    || eventCreated === null
  ) {
    return null;
  }

  const period = subscriptionPeriod(subscription);
  return {
    sql: `UPDATE subscriptions
      SET status = CASE
            WHEN status = 'canceled'
              OR (status = 'incomplete_expired' AND ? <> 'canceled')
              OR ? < COALESCE(last_subscription_event_created, -1) THEN status
            ELSE ?
          END,
          last_subscription_event_created = CASE
            WHEN ? >= COALESCE(last_subscription_event_created, -1) THEN ?
            ELSE last_subscription_event_created
          END,
          stripe_customer_id = COALESCE(?, stripe_customer_id),
          current_period_start = CASE
            WHEN ? >= COALESCE(last_subscription_event_created, -1)
              THEN COALESCE(?, current_period_start)
            ELSE current_period_start
          END,
          current_period_end = CASE
            WHEN ? >= COALESCE(last_subscription_event_created, -1)
              THEN COALESCE(?, current_period_end)
            ELSE current_period_end
          END,
          updated_at = CURRENT_TIMESTAMP
      WHERE stripe_subscription_id = ? AND ${eventGuard}`,
    parameters: [
      subscription.status,
      eventCreated,
      subscription.status,
      eventCreated,
      eventCreated,
      objectId(subscription.customer),
      eventCreated,
      period.start,
      eventCreated,
      period.end,
      subscription.id,
      event.id
    ]
  };
}

function checkoutSubscriptionStatusMutation(event, session, status) {
  const metadata = session.metadata;
  const subscriptionId = metadata?.northmark_subscription_id;
  const eventCreated = Number.isSafeInteger(event.created) ? event.created : null;
  if (
    metadata?.northmark_app !== "northmark"
    || !knownPlans.has(metadata.northmark_plan)
    || typeof subscriptionId !== "string"
    || !uuidPattern.test(subscriptionId)
    || typeof session.id !== "string"
    || eventCreated === null
  ) {
    return null;
  }

  return {
    sql: `UPDATE subscriptions
      SET stripe_subscription_id = COALESCE(?, stripe_subscription_id),
          stripe_customer_id = COALESCE(?, stripe_customer_id),
          status = CASE
            WHEN status IN ('canceled', 'incomplete_expired')
              OR ? < COALESCE(last_subscription_event_created, -1)
              OR (? = 'expired' AND status NOT IN ('pending', 'incomplete'))
              OR (? = 'incomplete_expired' AND status IN ('active', 'past_due', 'unpaid', 'paused'))
              THEN status
            ELSE ?
          END,
          last_subscription_event_created = CASE
            WHEN ? >= COALESCE(last_subscription_event_created, -1) THEN ?
            ELSE last_subscription_event_created
          END,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
        AND stripe_checkout_session_id = ?
        AND ${eventGuard}`,
    parameters: [
      objectId(session.subscription),
      objectId(session.customer),
      eventCreated,
      status,
      status,
      status,
      eventCreated,
      eventCreated,
      subscriptionId,
      session.id,
      event.id
    ]
  };
}

function eventMutations(event, invoiceDetails = invoiceEventDetails(event)) {
  const data = event.data?.object;

  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    if (data?.mode === "payment") {
      if (data.payment_status === "paid") return [orderMutation(event, data, "paid")].filter(Boolean);
      if (event.type === "checkout.session.completed") {
        return [orderMutation(event, data, "awaiting_payment")].filter(Boolean);
      }
    }

    if (
      data?.mode === "subscription"
      && (
        data.payment_status === "paid"
        || (event.type === "checkout.session.completed" && data.payment_status === "unpaid")
      )
      && matchesExpectedCheckoutTotal("maintenance", data.metadata?.northmark_plan, data.amount_total, data.currency)
    ) {
      const details = subscriptionDetails(
        {
          id: objectId(data.subscription),
          customer: data.customer,
          customer_details: data.customer_details,
          status: data.payment_status === "paid" ? "active" : "incomplete",
          items: { data: [{ price: { unit_amount: data.amount_total, currency: data.currency } }] }
        },
        data.metadata,
        data.id,
        data.payment_link ? "payment_link" : "website",
        event.created
      );
      return [subscriptionMutation(event, details)].filter(Boolean);
    }
  }

  if (event.type === "checkout.session.async_payment_failed" || event.type === "checkout.session.expired") {
    if (data?.mode === "subscription") {
      return [
        checkoutSubscriptionStatusMutation(
          event,
          data,
          event.type === "checkout.session.expired" ? "expired" : "incomplete_expired"
        )
      ].filter(Boolean);
    }

    return [orderMutation(event, data, event.type.endsWith(".expired") ? "expired" : "failed")].filter(Boolean);
  }

  if (event.type.startsWith("customer.subscription.")) {
    const details = subscriptionDetails(
      data,
      data.metadata,
      null,
      data.metadata?.northmark_source,
      event.created
    );
    if (details) return [subscriptionMutation(event, details)];
    return [subscriptionStatusMutation(event, data)].filter(Boolean);
  }

  if (
    event.type === "invoice.paid"
    || event.type === "invoice.payment_succeeded"
    || event.type === "invoice.payment_failed"
    || event.type === "invoice.payment_action_required"
  ) {
    if (!invoiceDetails) return [];
    return [
      invoiceStateMutation(event, invoiceDetails),
      invoiceMutation(
        event,
        invoiceDetails,
        invoiceDetails.status === "paid" ? "active" : "past_due"
      ),
      invoiceContactMutation(event, invoiceDetails)
    ].filter(Boolean);
  }

  return [];
}

function emailIntents(event, ownerEmail, context = {}) {
  const data = event.data?.object;
  const intents = [];

  if (
    (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded")
    && data?.mode === "payment"
    && data.payment_status === "paid"
  ) {
    const mutation = orderMutation(event, data, "paid");
    if (!mutation) return intents;

    const orderId = data.metadata.northmark_order_id;
    const details = {
      orderId,
      packageId: data.metadata.northmark_package,
      customerName: optionalCustomerDetail(data.customer_details?.name),
      customerEmail: customerEmail(data.customer_details?.email),
      amountTotal: data.amount_total,
      currency: data.currency,
      checkoutSessionId: data.id,
      paymentIntentId: objectId(data.payment_intent)
    };
    const configuredOwnerEmail = customerEmail(ownerEmail);

    if (details.customerEmail) {
      intents.push({
        stripe_event_id: event.id,
        notification_key: `order:${orderId}:paid:customer`,
        recipient_email: details.customerEmail,
        email_type: "package_paid_customer",
        template_id: "package_payment_confirmation",
        template_data: JSON.stringify({ ...details, onboardingUrl: null }),
        order_id: orderId
      });
      if (context.url && context.tokenHash) {
        intents.push({
          stripe_event_id: event.id,
          notification_key: `order:${orderId}:onboarding:customer`,
          recipient_email: details.customerEmail,
          email_type: "onboarding_invitation",
          template_id: "onboarding_invitation",
          template_data: JSON.stringify({ ...details, onboardingUrl: context.url }),
          order_id: orderId,
          onboarding_token_hash: context.tokenHash
        });
      }
    }

    if (configuredOwnerEmail) {
      intents.push({
        stripe_event_id: event.id,
        notification_key: `order:${orderId}:paid:owner`,
        recipient_email: configuredOwnerEmail,
        email_type: "package_paid_owner",
        template_id: "new_order_notification",
        template_data: JSON.stringify({ ...details, dashboardUrl: context.dashboardUrl ?? null }),
        order_id: orderId
      });
    }
  }

  if (
    event.type === "invoice.paid"
    || event.type === "invoice.payment_succeeded"
    || event.type === "invoice.payment_failed"
    || event.type === "invoice.payment_action_required"
  ) {
    const invoiceDetails = invoiceEventDetails(event);
    if (!invoiceDetails) return intents;

    const notification = invoiceDetails.status === "paid"
      ? {
          key: `invoice:${invoiceDetails.invoiceId}:paid:customer`,
          emailType: "maintenance_payment_receipt",
          templateId: "maintenance_payment_receipt"
        }
      : invoiceDetails.status === "requires_action"
        ? {
            key: `invoice:${invoiceDetails.invoiceId}:action_required:customer`,
            emailType: "maintenance_payment_action_required",
            templateId: "maintenance_payment_action_required"
          }
        : {
            key: `invoice:${invoiceDetails.invoiceId}:payment_failed:customer`,
            emailType: "maintenance_payment_failed",
            templateId: "maintenance_payment_failed"
          };
    const invoiceData = {
      invoiceId: invoiceDetails.invoiceId,
      subscriptionId: invoiceDetails.subscriptionId,
      customerName: optionalCustomerDetail(invoiceDetails.invoice.customer_name),
      customerEmail: customerEmail(invoiceDetails.invoice.customer_email),
      planId: invoiceDetails.invoice.metadata?.northmark_plan,
      amountPaid: invoiceDetails.invoice.amount_paid,
      amountDue: invoiceDetails.invoice.amount_due,
      currency: invoiceDetails.invoice.currency,
      hostedInvoiceUrl: invoiceDetails.invoice.hosted_invoice_url,
      dashboardUrl: context.dashboardUrl ?? null
    };
    const addInvoiceIntent = (key, emailType, templateId, recipientEmail) => {
      intents.push({
        stripe_event_id: event.id,
        notification_key: key,
        recipient_email: recipientEmail,
        email_type: emailType,
        template_id: templateId,
        template_data: JSON.stringify(invoiceData),
        stripe_invoice_id: invoiceDetails.invoiceId,
        stripe_subscription_id: invoiceDetails.subscriptionId,
        invoice_event_id: invoiceDetails.eventId,
        invoice_status: invoiceDetails.status
      });
    };

    const initialSubscriptionPaid = invoiceDetails.status === "paid"
      && invoiceDetails.invoice.billing_reason === "subscription_create";
    if (!initialSubscriptionPaid) {
      addInvoiceIntent(
        notification.key,
        notification.emailType,
        notification.templateId,
        invoiceData.customerEmail
      );
    }

    if (initialSubscriptionPaid) {
      addInvoiceIntent(
        `subscription:${invoiceDetails.subscriptionId}:welcome:customer`,
        "maintenance_subscription_confirmation",
        "maintenance_subscription_confirmation",
        invoiceData.customerEmail
      );
      if (customerEmail(ownerEmail)) {
        addInvoiceIntent(
          `subscription:${invoiceDetails.subscriptionId}:new:owner`,
          "new_maintenance_subscription_owner",
          "new_maintenance_subscription_owner",
          customerEmail(ownerEmail)
        );
      }
    }

    if (invoiceDetails.status === "payment_failed" && customerEmail(ownerEmail)) {
      addInvoiceIntent(
        `invoice:${invoiceDetails.invoiceId}:payment_failed:owner`,
        "maintenance_payment_failed_owner",
        "maintenance_payment_failed_owner",
        customerEmail(ownerEmail)
      );
    }
  }

  if (
    event.type === "customer.subscription.deleted"
    && data?.status === "canceled"
    && typeof data.id === "string"
  ) {
    const subscriptionDetails = {
      subscriptionId: data.id,
      customerName: optionalCustomerDetail(data.customer_details?.name),
      customerEmail: customerEmail(data.customer_details?.email),
      dashboardUrl: context.dashboardUrl ?? null
    };
    const common = {
      stripe_event_id: event.id,
      stripe_subscription_id: data.id,
      required_subscription_status: "canceled",
      subscription_event_created: event.created
    };
    intents.push({
      ...common,
      notification_key: `subscription:${data.id}:canceled:customer`,
      recipient_email: subscriptionDetails.customerEmail,
      email_type: "maintenance_subscription_cancelled_customer",
      template_id: "maintenance_subscription_cancelled_customer",
      template_data: JSON.stringify(subscriptionDetails)
    });
    if (customerEmail(ownerEmail)) {
      intents.push({
        ...common,
        notification_key: `subscription:${data.id}:canceled:owner`,
        recipient_email: customerEmail(ownerEmail),
        email_type: "maintenance_subscription_cancelled_owner",
        template_id: "maintenance_subscription_cancelled_owner",
        template_data: JSON.stringify(subscriptionDetails)
      });
    }
  }

  return intents.map((intent) => ({ id: crypto.randomUUID(), ...intent }));
}

function emailOutboxMutation(intents) {
  if (intents.length === 0) return null;

  return {
    sql: `INSERT OR IGNORE INTO email_outbox (
        id, notification_key, recipient_email, email_type, template_id, template_data
      )
      SELECT
        json_extract(intent.value, '$.id'),
        json_extract(intent.value, '$.notification_key'),
        COALESCE(
          json_extract(intent.value, '$.recipient_email'),
          subscription.customer_email
        ),
        json_extract(intent.value, '$.email_type'),
        json_extract(intent.value, '$.template_id'),
        CASE
          WHEN subscription.stripe_subscription_id IS NOT NULL
            THEN json_set(
              json_extract(intent.value, '$.template_data'),
              '$.customerEmail',
              COALESCE(
                json_extract(intent.value, '$.template_data') ->> '$.customerEmail',
                subscription.customer_email
              ),
              '$.customerName',
              COALESCE(
                json_extract(intent.value, '$.template_data') ->> '$.customerName',
                subscription.customer_name
              )
            )
          ELSE json_extract(intent.value, '$.template_data')
        END
      FROM json_each(?) AS intent
      LEFT JOIN subscriptions AS subscription
        ON subscription.stripe_subscription_id =
          json_extract(intent.value, '$.stripe_subscription_id')
      WHERE EXISTS (
          SELECT 1 FROM stripe_webhook_events AS webhook_event
          WHERE webhook_event.event_id =
            json_extract(intent.value, '$.stripe_event_id')
            AND webhook_event.processed_at IS NOT NULL
        )
        AND COALESCE(
          json_extract(intent.value, '$.recipient_email'),
          subscription.customer_email
        ) IS NOT NULL
        AND trim(COALESCE(
          json_extract(intent.value, '$.recipient_email'),
          subscription.customer_email
        )) <> ''
        AND (
          json_extract(intent.value, '$.stripe_invoice_id') IS NULL
          OR EXISTS (
            SELECT 1 FROM stripe_invoice_states AS invoice_state
            WHERE invoice_state.invoice_id =
              json_extract(intent.value, '$.stripe_invoice_id')
              AND invoice_state.stripe_subscription_id =
                json_extract(intent.value, '$.stripe_subscription_id')
              AND invoice_state.latest_event_id =
                json_extract(intent.value, '$.invoice_event_id')
              AND invoice_state.status =
                json_extract(intent.value, '$.invoice_status')
              AND invoice_state.state_changed = 1
          )
        )
        AND (
          json_extract(intent.value, '$.onboarding_token_hash') IS NULL
          OR EXISTS (
            SELECT 1 FROM orders AS onboarding_order
            WHERE onboarding_order.id = json_extract(intent.value, '$.order_id')
              AND onboarding_order.onboarding_token_hash =
                json_extract(intent.value, '$.onboarding_token_hash')
          )
        )
        AND (
          json_extract(intent.value, '$.required_subscription_status') IS NULL
          OR EXISTS (
            SELECT 1 FROM subscriptions AS current_subscription
            WHERE current_subscription.stripe_subscription_id =
              json_extract(intent.value, '$.stripe_subscription_id')
              AND current_subscription.status =
                json_extract(intent.value, '$.required_subscription_status')
              AND current_subscription.last_subscription_event_created =
                json_extract(intent.value, '$.subscription_event_created')
          )
        )
        AND (
          json_extract(intent.value, '$.order_id') IS NULL
          OR EXISTS (
            SELECT 1 FROM orders AS paid_order
            WHERE paid_order.id = json_extract(intent.value, '$.order_id')
              AND paid_order.status = 'paid'
          )
        )`,
    parameters: [JSON.stringify(intents)]
  };
}

function onboardingTokenMutation(event, credential) {
  const session = event.data?.object;
  const orderId = session?.metadata?.northmark_order_id;
  if (!credential || typeof orderId !== "string") return null;
  return [
    {
      sql: `UPDATE orders
      SET onboarding_token_hash = ?,
          onboarding_token_expires_at = datetime('now', '+30 days')
      WHERE id = ?
        AND status = 'paid'
        AND onboarding_token_hash IS NULL
        AND EXISTS (
          SELECT 1 FROM stripe_webhook_events
          WHERE event_id = ? AND processed_at IS NOT NULL
        )`,
      parameters: [credential.tokenHash, orderId, event.id]
    },
    {
      sql: `INSERT OR IGNORE INTO onboarding_access_tokens (token_hash, order_id, expires_at)
        SELECT ?, ?, datetime('now', '+30 days')
        WHERE changes() > 0`,
      parameters: [credential.tokenHash, orderId]
    }
  ];
}

function onboardingLinks(siteUrl, token) {
  if (typeof siteUrl !== "string" || !token) return null;
  try {
    const base = new URL(siteUrl);
    const localHttp = base.protocol === "http:"
      && ["localhost", "127.0.0.1"].includes(base.hostname);
    if (base.protocol !== "https:" && !localHttp) return null;
    const onboardingUrl = new URL("/onboarding", base);
    onboardingUrl.hash = token;
    return {
      url: onboardingUrl.href,
      dashboardUrl: new URL("/admin/orders", base).href
    };
  } catch {
    return null;
  }
}

async function createOnboardingInvite(event, siteUrl) {
  const session = event.data?.object;
  if (
    !["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type)
    || session?.mode !== "payment"
    || session.payment_status !== "paid"
    || !customerEmail(session.customer_details?.email)
    || !orderMutation(event, session, "paid")
  ) {
    return null;
  }
  const credential = await createOnboardingCredential();
  const links = onboardingLinks(siteUrl, credential.token);
  return links ? { ...credential, ...links } : null;
}

export async function processStripeEvent(database, event, { ownerEmail, siteUrl } = {}) {
  const invoiceDetails = invoiceEventDetails(event);
  const mutations = eventMutations(event, invoiceDetails);
  const onboardingInvite = await createOnboardingInvite(event, siteUrl);
  const dashboardUrl = siteUrl ? onboardingLinks(siteUrl, "dashboard")?.dashboardUrl : null;
  const outboxMutation = emailOutboxMutation(emailIntents(event, ownerEmail, {
    ...onboardingInvite,
    dashboardUrl: onboardingInvite?.dashboardUrl ?? dashboardUrl
  }));
  const statements = [
    database.prepare(
      "INSERT OR IGNORE INTO stripe_webhook_events (event_id, event_type) VALUES (?, ?)"
    ).bind(event.id, event.type)
  ];

  for (const mutation of mutations) {
    statements.push(database.prepare(mutation.sql).bind(...mutation.parameters));
  }

  if (mutations.length) {
    if (invoiceDetails) {
      statements.push(database.prepare(
        `UPDATE stripe_webhook_events
          SET processed_at = CURRENT_TIMESTAMP
          WHERE event_id = ? AND processed_at IS NULL
            AND EXISTS (
              SELECT 1 FROM subscriptions
              WHERE stripe_subscription_id = ?
            )
            AND EXISTS (
              SELECT 1 FROM stripe_invoice_states
              WHERE invoice_id = ? AND stripe_subscription_id = ?
            )`
      ).bind(
        event.id,
        invoiceDetails.subscriptionId,
        invoiceDetails.invoiceId,
        invoiceDetails.subscriptionId
      ));
    } else {
      statements.push(database.prepare(
        `UPDATE stripe_webhook_events
          SET processed_at = CURRENT_TIMESTAMP
          WHERE event_id = ? AND processed_at IS NULL AND changes() > 0`
      ).bind(event.id));
    }

    const credentialMutations = onboardingTokenMutation(event, onboardingInvite);
    if (credentialMutations) {
      for (const mutation of credentialMutations) {
        statements.push(database.prepare(mutation.sql).bind(...mutation.parameters));
      }
    }

    if (outboxMutation) {
      statements.push(database.prepare(outboxMutation.sql).bind(...outboxMutation.parameters));
    }
  }

  await database.batch(statements);
  const storedEvent = await database.prepare(
    "SELECT processed_at FROM stripe_webhook_events WHERE event_id = ?"
  ).bind(event.id).first();
  return storedEvent?.processed_at != null;
}

export async function handleStripeWebhook(request, env, { stripeFactory = createStripeClient } = {}) {
  if (request.method !== "POST") return methodNotAllowed();

  const contentType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    return jsonResponse({ error: "Content-Type must be application/json." }, 415);
  }

  const secretKey = env.STRIPE_SECRET_KEY?.trim();
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim();
  if (
    !isTestSecretKey(secretKey)
    || !webhookSecret?.startsWith("whsec_")
    || !env.NORTHMARK_DB
  ) {
    return jsonResponse({ error: "Stripe webhook processing is not configured." }, 503);
  }

  const body = await readRawBody(request, MAX_WEBHOOK_BODY_BYTES);
  if (body.error) return jsonResponse({ error: body.error }, body.status);

  const signature = request.headers.get("stripe-signature");
  if (!signature) return jsonResponse({ error: "Missing Stripe signature." }, 400);

  const stripe = stripeFactory(secretKey);
  let event;
  try {
    event = await stripe.webhooks.constructEventAsync(
      body.value,
      signature,
      webhookSecret,
      undefined,
      createStripeCryptoProvider()
    );
  } catch {
    return jsonResponse({ error: "Invalid Stripe webhook signature or payload." }, 400);
  }

  if (!event || typeof event.id !== "string" || typeof event.type !== "string" || event.livemode !== false) {
    return jsonResponse({ error: "Only valid Stripe test-mode events are accepted." }, 400);
  }

  if (!handledEventTypes.has(event.type)) return jsonResponse({ received: true });

  const processed = await processStripeEvent(env.NORTHMARK_DB, event, {
    ownerEmail: env.NORTHMARK_OWNER_EMAIL,
    siteUrl: env.SITE_URL
  });
  if (!processed) {
    return jsonResponse({ error: "The webhook event could not be applied and will be retried." }, 500);
  }

  return jsonResponse({ received: true });
}
