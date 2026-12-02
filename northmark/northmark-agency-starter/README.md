# Northmark agency website

The Northmark public-facing website is built with Astro and Tailwind CSS.

## Before launch
- Northmark is a working name; verify trademark and domain availability.
- Set `SITE_URL` to the canonical domain in each build environment; do not
  hardcode a deployment hostname in `astro.config.mjs`.
- Configure the Formspree endpoint before building or running the site:
  1. From `northmark/northmark-agency-starter`, run:
     ```sh
     cp .env.example .env
     ```
  2. Confirm `.env` contains `FORMSPREE_ENDPOINT=https://formspree.io/f/xppdrbjaI` (the supplied Formspree endpoint).
  3. Restart `npm run dev`, or set `FORMSPREE_ENDPOINT` in your production host's build environment and rebuild/redeploy.
- `FORMSPREE_ENDPOINT` is used as the form's submission URL. The endpoint is necessarily visible in the rendered page so the browser can submit to Formspree; do not put private credentials or API keys in this variable.
- Verify a submission using the Formspree inbox and publish accurate privacy details before launch.
- Confirm introductory pricing and document deliverables, hosting, support responsibilities, and exclusions in the written project scope.
- Portfolio examples are fictional concept studies, not client projects. Keep them clearly identified unless replaced with authorized, accurate case studies.
- Review all copy, accessibility, and responsive layouts on the final production domain.

## Run locally
```bash
npm install
npm run dev
```

The Astro development server serves the static site at `http://localhost:4321`.

To run the built site with the local Cloudflare Pages Functions runtime:
```bash
npm run build
npm run dev:pages
```

Wrangler serves the `dist` directory and loads the local-only D1 binding from
`wrangler.jsonc`. The Pages Functions runtime is available at
`http://localhost:8788`. If you want to initialize the migration in Wrangler's
local D1 storage, run:
```bash
npx wrangler d1 migrations apply northmark-local --local
```

This migration command uses local storage only; it does not create or modify a
Cloudflare D1 database. `.dev.vars.example` lists local Pages Functions
settings and secret variable names. Copy it to `.dev.vars` only when local
variables are needed; `.dev.vars` is ignored by Git.

## Stripe test-mode checkout

Checkout is created by Cloudflare Pages Functions. The browser sends only a
package or plan identifier; the server selects the configured Price ID and
returns a Stripe-hosted Checkout URL. The Stripe API key is never sent to the
browser.

For local work:

1. Copy `.dev.vars.example` to `.dev.vars` yourself. Add a Northmark **test-mode**
   restricted API key with the minimum permissions needed to read Prices,
   create Checkout Sessions, and retrieve Checkout Sessions. Add the test
   webhook signing secret only when testing webhooks. Never put either secret
   in `.env`, source files, or chat.
2. Keep the six supplied test Price IDs and set `SITE_URL=http://localhost:8788`.
   Do not substitute live Price IDs or keys.
3. Apply the migration to Wrangler's local D1 storage, build, and run Pages:
   ```sh
   npx wrangler d1 migrations apply northmark-local --local
   npm run build
   npm run dev:pages
   ```
4. To forward test events locally, authenticate the Stripe CLI separately if
   needed, then run `stripe listen --forward-to localhost:8788/api/webhooks/stripe`.
   Copy the listener's `whsec_...` value directly into your local `.dev.vars`;
   do not share it. The CLI is not required for unit tests or checkout code.

Configure the Stripe webhook endpoint to deliver
`checkout.session.completed`, `checkout.session.async_payment_succeeded`,
`checkout.session.async_payment_failed`, `checkout.session.expired`,
`customer.subscription.created`, `customer.subscription.updated`,
`customer.subscription.deleted`, `customer.subscription.paused`,
`customer.subscription.resumed`, `invoice.paid`,
`invoice.payment_succeeded`, `invoice.payment_failed`, and
`invoice.payment_action_required`. Signatures are verified against the raw
request body. Event IDs and D1 updates are committed in one D1 batch. Checkout
requests reuse a browser-generated idempotency key across retries, which is
stored with the pending order/subscription and also sent to Stripe. An open
Checkout Session is resumed instead of creating another one. Events whose D1 mutation finds no
matching record remain unprocessed and return an error so Stripe retries them;
if Stripe exhausts retries, resend the event from Workbench after resolving the
record mismatch. Unsupported event types are acknowledged without being stored.
Paid package orders store the verified Checkout Session's amount, currency,
customer name, and email. Missing customer details remain null; totals that do
not match the configured package price are not accepted as paid orders.
Maintenance subscription state is updated from Checkout, subscription, and
invoice events; billing-period timestamps are stored when Stripe includes them.
Out-of-order status events are guarded by their Stripe creation times. Failed
or action-required invoices move a non-canceled subscription out of `active`.

## Transactional email and customer lifecycle

Migration `0007_email_notifications.sql` adds customer name and email fields to
subscriptions and creates the `email_outbox` table. Each outbox row has a unique
business-level notification key, recipient, email type/template ID, serialized
template data, delivery status, attempt count, last error, timestamps, and a
`next_attempt_at` retry schedule. The retry index supports due-message scans.
Migration `0008_invoice_ordering_and_outbox_leases.sql` adds per-invoice event
ordering state, a timestamp for subscription contact freshness, and the
`lease_expires_at` field plus index for processing leases. Migration
`0009_customer_lifecycle.sql` adds project and onboarding statuses, hashed
customer access tokens, reminder scheduling, onboarding submissions/files,
order status history, and retry/provider metadata for email delivery.

Validated paid package events enqueue a customer receipt, a one-time secure
onboarding invitation, and an owner order notice when recipient addresses are
available. Initial maintenance invoices enqueue a subscription confirmation
and owner notice; later paid invoices enqueue customer receipts. Failed and
action-required invoices enqueue customer notices, while failed maintenance
payments also notify the owner. Subscription cancellation events enqueue
customer and owner notices. Subscription contact details are captured from
Checkout and refreshed only by sufficiently recent trusted invoice events.
The D1 outbox insertion is in the same batch as the validated Stripe mutation
and processed-event marker. Invoice notices are gated on the current invoice
state, and business-level keys prevent duplicate intents across related events.

The scheduled Worker in `workers/email-dispatcher/index.js` sends outbox
messages directly through the Resend HTTP API. It atomically claims batches,
uses finite processing leases, retries transient failures with backoff, and
reclaims expired leases. Resend's idempotency retention is 24 hours; a stable
key is derived from each notification key, and automatic retries stop after
that window to avoid a possible duplicate when the provider's outcome is
unknown. Terminal delivery failures are logged by the Worker and appear in the
owner dashboard's per-order email activity. Configure Cloudflare Worker log
alerts for `Northmark email outbox` so terminal failures are reviewed promptly.
Review the Resend activity and the owner dashboard's email record when
investigating a terminal failure. There is no manual outbox replay endpoint;
do not reset a terminal row or retry an uncertain send, since that could
duplicate delivery. Until a controlled replay process exists, resolve
confirmed non-delivery through the normal customer follow-up workflow.
Successful delivery records the provider ID and removes the raw onboarding
link from the delivered email payload. Missing Resend configuration does not
claim messages. The Stripe webhook never calls Resend, so email failures
cannot undo payments or cause Stripe retries.

The local Worker uses `wrangler.email-dispatcher.jsonc` and a five-minute
schedule. Staging uses the separate `wrangler.email-dispatcher.staging.jsonc`;
production configuration is not changed. Stripe test-mode restrictions remain
unchanged.

Onboarding links carry a random 256-bit bearer token in the URL fragment. The
server stores only a SHA-256 hash in D1; the browser removes the fragment from
the visible URL and uses an Authorization header. Reminder messages issue
additional independent tokens, leaving earlier links valid until their
30-day expiry. Onboarding data is scoped to the paid order. File uploads are
limited to 10 MiB each and 20 per order, and accept JPEG, PNG, WebP, PDF, or
plain text; the R2 bucket is private and files are served only after
authorization. Customer bearer-token access to onboarding data and files ends
when the onboarding is submitted, even if the token has not yet expired.

The owner dashboard is available at `/admin/orders`; Pages middleware protects
the dashboard route, and its APIs independently validate the Cloudflare Access
JWT signature, issuer, audience, and configured owner email. Configure an
Access application for `/admin/*` and `/api/admin/*`—a hidden URL is not an
access control. Project status changes are validated, recorded in
`order_status_history`, and enqueue customer/owner notices atomically.

Invoice event state is ordered by Stripe event creation time. For events with
the same creation time, paid takes precedence over action-required, which takes
precedence over payment-failed; event IDs break ties between events with the
same status. Only the current event that changes an invoice's state can enqueue
its notification. Older events are still recorded as processed when their
subscription and invoice state exist, preventing endless Stripe retries.
`invoice.paid` and `invoice.payment_succeeded` share the same receipt key, so
they cannot create duplicate receipt intents. Migration 0008 backfills ordering
state only for the latest invoice currently stored on each subscription; older
historical invoice states are not available in the pre-existing schema.

Invoice customer details refresh the subscription contact fields only when the
invoice's creation time is at least as recent as the stored contact timestamp
and that invoice event is current. This prevents an older invoice snapshot or a
stale event for the same invoice from replacing newer contact data. Checkout
contact data is timestamped with its Stripe event.

### Environment and local validation

Set these as Wrangler secrets/vars for the relevant runtime; never commit
credentials:

- Pages Functions: `STRIPE_SECRET_KEY` (test restricted key),
  `STRIPE_WEBHOOK_SECRET`, the six `*_PRICE_ID` values, `SITE_URL`,
  `NORTHMARK_OWNER_EMAIL`, `CF_ACCESS_TEAM_DOMAIN`, and `CF_ACCESS_AUD`.
- Email Worker: `RESEND_API_KEY`, `RESEND_FROM_EMAIL` (for example
  `Northmark <hello@northmarkweb.org>`), `NORTHMARK_REPLY_TO`, `SITE_URL`, and
  `NORTHMARK_OWNER_EMAIL`.

### Isolated staging deployment

Staging has dedicated configurations; do not change the local
`wrangler.jsonc` or `wrangler.email-dispatcher.jsonc` to target staging:

- Pages: `wrangler.pages.staging.jsonc` binds `NORTHMARK_DB` to
  `northmark-staging` (`77fe914f-b872-4e13-945a-649eba271b98`) and
  `NORTHMARK_UPLOADS` to `northmark-customer-files-staging`. Its Pages project
  name is `northmark-staging` and Pages build output is `./dist`.
- Email Worker: `wrangler.email-dispatcher.staging.jsonc` is named
  `northmark-email-dispatcher-staging`, binds the same staging D1 database,
  has no scheduled trigger by default, and uses the staging-only entrypoint
  that forces `EMAIL_DISPATCHER_ENVIRONMENT=staging` before dispatch.
- Astro reads `SITE_URL` from the build environment. Set it separately for
  every build; staging must use `https://staging.northmarkweb.org`, and
  production must use its production hostname. If `SITE_URL` is unset, Astro
  has no configured canonical site URL rather than using a staging URL.

Configure the separate Cloudflare Pages project with repository
`fosterstockton/business`, project name `northmark-staging`, and project root
`northmark/northmark-agency-starter`. Set the staging branch to
`staging/northmark`, the build command to
`SITE_URL=https://staging.northmarkweb.org npm run build`, and the build output
directory to `dist`. The project-root `functions/` directory must remain in
place so Pages includes its Functions. For a local build, run:

```sh
SITE_URL=https://staging.northmarkweb.org npm run build
```

Do not run `wrangler pages deploy` from the project root with
`--config wrangler.pages.staging.jsonc`: Wrangler Pages does not accept a
custom config path, and the project's standard `wrangler.jsonc` is intentionally
the local configuration. Use the staging Pages project's Git integration to
build and deploy the selected branch. In the Pages dashboard, manually attach
the staging D1 database as `NORTHMARK_DB`, the staging R2 bucket as
`NORTHMARK_UPLOADS`, and set the runtime variable `SITE_URL` to
`https://staging.northmarkweb.org`. These bindings must match
`wrangler.pages.staging.jsonc`.

Deploy the email Worker from the project root with its dedicated configuration
after setting the required allowlist and Worker secrets:

```sh
npx wrangler deploy --config wrangler.email-dispatcher.staging.jsonc
```

Configure the Pages custom domain as `staging.northmarkweb.org`. Before
accepting test checkouts, configure a Cloudflare Access application and policy
covering `staging.northmarkweb.org/admin/*` and
`staging.northmarkweb.org/api/admin/*`.

Configure these values manually in the staging Cloudflare environment; do not
put credentials in Wrangler files or this repository:

- **Pages runtime secrets:** a Stripe restricted **test-mode** key in
  `STRIPE_SECRET_KEY` and the staging endpoint's Stripe test webhook signing
  secret in `STRIPE_WEBHOOK_SECRET`.
- **Pages variables:** the six matching Stripe **test** Price IDs,
  `NORTHMARK_OWNER_EMAIL`, `CF_ACCESS_TEAM_DOMAIN`, and `CF_ACCESS_AUD`.
  Set `SITE_URL=https://staging.northmarkweb.org` both as a Pages build
  environment variable and a Pages runtime variable.
- **Stripe Dashboard:** create a test-mode webhook endpoint at
  `https://staging.northmarkweb.org/api/webhooks/stripe` and enable the event
  types listed in the Stripe test-mode checkout section. Keep live-mode keys,
  Price IDs, and endpoints out of staging.
- **Email Worker secret:** `RESEND_API_KEY`, configured only as a Worker
  secret. Configure `RESEND_FROM_EMAIL` with an address on the verified
  `northmarkweb.org` domain and set `NORTHMARK_REPLY_TO`.
- **Email Worker required variable:** set
  `STAGING_EMAIL_RECIPIENT_ALLOWLIST` to comma-separated controlled test
  recipients in the staging Worker’s Variables and Secrets. It is intentionally
  absent from the checked-in config; the dispatcher fails closed before it
  claims messages if this variable is missing, empty, or invalid. Confirm the
  variable is present before enabling the scheduled Worker.
- **Cloudflare resources:** create/configure the separate Pages project, the
  named staging D1 database and private R2 bucket, the staging hostname/DNS,
  and Access policy in Cloudflare. The Wrangler files only bind to the
  supplied resource identifiers; they do not create resources.
- **Staging D1 schema:** apply migrations `0001_initial_schema.sql` through
  `0009_customer_lifecycle.sql`, in numeric order, to the staging D1 database
  before using Pages Functions or the dispatcher. Do not apply them from this
  task's setup instructions without verifying the target is the staging DB.

The staging Wrangler files document the intended bindings and runtime
variables. Pages Git deployments use the Pages dashboard settings above.
Deploying the email Worker with its dedicated config applies that Worker's
bindings and vars, but deliberately does not enable a Cron. Enable the
five-minute Cron only after the staging marker, controlled recipient allowlist,
and staging secrets have been verified in the Worker environment. Review the
selected config and project name before every deployment. Do not deploy the
local or production configuration as staging.

`NORTHMARK_OWNER_EMAIL` is an address, not a secret. The sender must use the
verified `northmarkweb.org` domain. Keep the Resend API key out of the Pages
frontend and configure it only as a Worker secret. `.dev.vars.example` lists
variable names but contains no credentials.

Run the local SQLite-backed integration tests and production build with:

```bash
npm test
npm run build
git diff --check
```

For local Pages testing, copy `.dev.vars.example` to `.dev.vars`, use only
Stripe test credentials, set `SITE_URL=http://localhost:8788`, apply all
migrations to local D1, build, and run `npm run dev:pages`. Use the Stripe CLI
test listener described above to forward signed events. Tests mock Resend and
do not send email. Do not configure a real Resend key locally unless you
intentionally want the scheduled Worker to deliver messages. The owner API
remains protected; do not add a development authentication bypass.

To exercise a paid package and customer onboarding locally:

1. Install dependencies with `npm ci`; copy `.dev.vars.example` to `.dev.vars`.
   Set a Stripe test secret key, the matching test Price IDs, and
   `SITE_URL=http://localhost:8788`. Keep `RESEND_API_KEY` empty.
2. In a separate terminal, run
   `stripe listen --forward-to localhost:8788/api/webhooks/stripe`. Copy the
   printed `whsec_...` value into `STRIPE_WEBHOOK_SECRET` in `.dev.vars`, then
   restart the Pages process after the remaining setup.
3. Apply migrations to the local database:
   `npx wrangler d1 migrations apply northmark-local --local`.
4. Run `npm run build`, then `npm run dev:pages`. Open
   `http://localhost:8788/pricing`, select a package, and complete Checkout
   using a Stripe test payment method. Confirm the order and email intents
   exist in local D1; a success-page redirect alone is not proof of payment.
5. To retrieve a locally stored onboarding link when real email delivery is
   disabled, run:

   ```bash
   npx wrangler d1 execute northmark-local --local --command \
     "SELECT json_extract(template_data, '$.onboardingUrl') AS onboarding_url
      FROM email_outbox
      WHERE email_type = 'onboarding_invitation'
      ORDER BY created_at DESC LIMIT 1"
   ```

   Treat the output as a private bearer link: open it only in your own browser
   and never paste it into chat, tickets, or logs. Save a draft, upload allowed
   sample files, submit the questionnaire, and verify the order state and
   owner notification intent in local D1. No emails are delivered in this flow.
6. Exercise dispatcher behavior with `npm test`; those tests mock Resend.
   Actual owner dashboard/API authorization depends on Cloudflare Access and
   should be verified on a non-production Access-protected staging hostname.
   There is intentionally no local authentication bypass.

The Worker can be run locally with `npm run dev:dispatcher`. It requires
Resend sender configuration and will deliver due messages if a real API key is
present; leave the key unset for no-send development. Onboarding reminders
are queued 3 days after payment, then 4 and 7 days after the previous queued
reminder, up to three total, and stop after onboarding is submitted.

The success return page is informational only; it does not confirm a payment.
Orders are marked paid only from a verified Stripe event. Northmark must still
confirm that its Stripe webhook endpoint is configured correctly before
accepting customer payments.

For a subscription Payment Link shared manually from Stripe, explicitly add
Payment Link metadata `northmark_app=northmark`,
`northmark_plan=starter|business|professional`, and
`northmark_source=payment_link`. Stripe copies Payment Link metadata to the
resulting Checkout Session. To associate it with a project, add
`northmark_project_id` with that project's internal UUID. For reliable
subscription lifecycle metadata, also set the same Northmark fields in
`subscription_data.metadata` when creating the link through the API. Stripe
does not add project metadata automatically; untagged links cannot be
associated with Northmark's records. Do not rely on an unverified browser
success/cancel redirect for project association.

Custom projects remain individually quoted and invoiced manually in Stripe.
Do not expose an invoice-creation endpoint until Cloudflare Access
authentication and authorization are designed and verified. Automated
invoicing would also need an authorized staff workflow, project/customer
association, amount and currency validation, invoice status webhooks,
idempotency, and audit logging. A customer portal is not part of this phase.

Stripe Tax remains disabled until Northmark determines its registration and
collection obligations. Origin validation is not rate limiting; configure an
actual Cloudflare rate limit before making public checkout endpoints broadly
available. Before a production subscription rollout, add operational handling
for refunds, disputes, and fraud-warning events as appropriate.

## Production build
```bash
npm run build
npm run preview
```

Astro and Cloudflare deployment documentation:
- https://docs.astro.build/
- https://developers.cloudflare.com/pages/framework-guides/deploy-an-astro-site/
