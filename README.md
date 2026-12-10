# BackendFactory

## ssg-web-api ###

The NestJS application lives in `apps/ssg-web-api` and listens on port 3001
by default. Its database health endpoint is `GET /internal/health`.

Copy `apps/ssg-web-api/.env.example` to `apps/ssg-web-api/.env`, then start
its local PostgreSQL database (host port 5433):

```sh
docker compose -f apps/ssg-web-api/docker-compose.yml --env-file apps/ssg-web-api/.env up -d
npx nx serve ssg-web-api
```

Use `npx nx build ssg-web-api` to build. Prisma targets are
`prisma-generate`, `prisma-validate`, `prisma-migrate-dev`, and
`prisma-migrate-deploy`; for example, `npx nx run ssg-web-api:prisma-generate`.
Builds generate the application-local Prisma Client automatically.
The example credentials are for local development only.

The application was renamed from `skv-web-api`. Its local `.env`, Prisma
migrations and implementation sources moved with it. Database credentials,
database names and the legacy Docker Compose project/volume identity remain
unchanged so existing imported products and database containers are reused.
The Postman collection is `apps/ssg-web-api/postman/ssg-web-api.postman_collection.json`.

### Verified BORICA checkout

Development and production run the same customer checkout, reservation,
signature verification, reconciliation and notification logic. Customer routes
do not depend on `DEV_STAFF_AUTH_ENABLED`. The old `/api/dev/checkout` simulation
and `/api/test-payment` routes have been removed. Legacy sandbox database rows
are retained as history, excluded from customer reads and payments; old sandbox
outbox jobs are suppressed rather than sent as real payment confirmations.

Review and apply migrations through `20261123120000_add_unpaid_checkout_hold` before
enabling `CHECKOUT_ENABLED=true`. No migration is automatically run at startup.
The new bank tables are separate from historical sandbox attempts/events.
Existing paid/stock facts are never rewritten to retrofit the new policy.

#### Configuration

See [the application environment example](apps/ssg-web-api/.env.example).
Configure explicit positive values for `CHECKOUT_QUOTE_TTL_SECONDS`,
`ORDER_ACCESS_GRANT_TTL_SECONDS`, `ORDER_ACCESS_SESSION_TTL_SECONDS`,
`ORDER_ACCESS_LOOKUP_TTL_SECONDS`, `PAYMENT_RECONCILE_INTERVAL_SECONDS`
(5-3600 seconds) and `BORICA_REQUEST_TIMEOUT_MS` (1000-60000 ms).
Quote/access TTLs are not reservation expiry policies.

Set terminal/merchant ID/name, `BORICA_PRIVATE_KEY_BASE64` for outgoing signatures
and `BORICA_GATEWAY_PUBLIC_KEY_BASE64` for gateway response verification.
The latter must be base64 of the **complete official RSA-2048 PEM public key**,
including its BEGIN/END lines, never the merchant private key or an archive.
Startup validates both keys and rejects using the same key for signing and
verification. Parsing establishes format, not provenance: operators must
authenticate the bank's current environment-specific key and rotate it before
the bank's rollover. A test key is not suitable for production.

`BORICA_GATEWAY_URL` must be exactly:

- Non-production: `https://3dsgate-dev.borica.bg/cgi-bin/cgi_link`
- Production: `https://3dsgate.borica.bg/cgi-bin/cgi_link`

Set `PUBLIC_SITE_ORIGIN`, `BORICA_BROWSER_RETURN_URL` and `ORDER_ACCESS_URL`;
the latter two must share the public origin without credentials/query/fragment.
Use HTTPS outside localhost. Configure a random base64-encoded 32-byte
`ORDER_ACCESS_ENCRYPTION_KEY_BASE64`, retain it across restarts, and handle
rotation together with outstanding encrypted access grants.
Configure the terminal BACKREF as the externally reachable
`POST /api/payments/borica/callback` for this deployment/database.

Checkout terms links use the same validated, localized route projection as the
public policy endpoint. Legacy policy URLs retain their stored origin in the
immutable record, but responses use `PUBLIC_SITE_ORIGIN`; malformed URLs and
incorrect policy paths remain unavailable. New policy publication still requires
the current configured origin.

Enable `OUTBOX_WORKER_ENABLED` and configure standard `SMTP_*` and `MAIL_FROM`
for enquiries and staff payment notifications. Set `MAIL_TO` to a
comma-separated list of staff addresses; duplicates are removed
case-insensitively. Each verified payment queues a separate staff email per
address, without a customer order-access link. Existing already-queued payments
are not backfilled. The Bulgarian staff email includes purchased unit barcodes,
model codes, customer contact and receiving details. New orders snapshot the
staff product data at commitment; older orders use labelled current catalogue
and stock data when snapshots are missing. Checkout does not currently collect
selected sizes, invoice details, postal codes or separate delivery notes.
Treat staff emails and any local captures as sensitive customer information.

Customer payment confirmations, order-access links, and other customer order
emails use `PURCHASE_SMTP_HOST`, `PURCHASE_SMTP_PORT`, `PURCHASE_SMTP_SECURE`,
`PURCHASE_SMTP_USER`, `PURCHASE_SMTP_PASSWORD`, `PURCHASE_SMTP_FROM` and
`PURCHASE_SMTP_REPLY_TO`. For the SSG account use `mail.ssg.bg`, port 587 with
`PURCHASE_SMTP_SECURE=false` (STARTTLS is required), or port 465 with `true`
(implicit TLS); configure the username as `sales`, From as `sales@ssg.bg` and
Reply-To as `office@ssg.bg`. Both From and the SMTP envelope sender use
`PURCHASE_SMTP_FROM`. Supply the password through the deployment secret
environment. Optionally set `PURCHASE_SMTP_FROM_NAME` for the customer-visible
sender name; it does not change the From address or SMTP envelope sender.
Never guess or repeatedly test credentials: this provider blocks
IPs after three failed logins in seven days. The outbox retries failed sends,
so disable the worker and resolve authentication failures promptly.
Verified-payment confirmations include the purchased product images from the
order snapshot when their URLs match the configured media CDN. They still
include the order details when an image is unavailable or blocked by the
recipient's email client.

Production checkout requires both SMTP configurations, `MAIL_TO`, and the
outbox worker. Customer order SMTP does not fall back to standard SMTP if the
purchase account is missing. Non-production subjects have `[DEV]` prefixes.
Development SMTP sends to the intended recipient; standard enquiries also BCC
`MAIL_TO`, but customer order emails and staff payment notifications do not.
Local/test SMTP and private capture route to the first `MAIL_TO` address; use
controlled test inboxes. SMTP is at-least-once: a deterministic Message-ID does
not guarantee provider-side deduplication.

#### Stock and payment policy

Quotes do not reserve. Order commitment atomically revalidates all exact units,
prices, fulfilment and terms and reserves every unit, or rolls back everything.
Reservations use conditional stock updates and database constraints.
New orders receive a persisted payment-hold deadline exactly 10 minutes after
creation. A background worker checks every five seconds and atomically expires
orders without a bank attempt, releasing only exact units still held by that
order with no recorded sale. Conflicting stock is retained and flagged for
staff review. Worker downtime or errors delay physical release; initiation is
still rejected at the deadline. The worker must be running for automatic release.
Orders created before the migration have no deadline and retain their previous
manual-review policy; there is no automatic backfill.

Once a bank attempt exists, the deadline does not release stock. The bank
outcome must be reconciled, including after browser closure; failed or unresolved
orders require staff/manual recovery before release. SSG must approve a separate
policy before introducing an unresolved-attempt deadline or automatic retry.
No sale, acceptance, dispatch or automatic refund follows from payment alone.

Initiation revalidates the committed order's own exact reservations and the
EUR 2,000 ceiling. There is one attempt per order. Same/different-key replays
return the current result, never another form. A lost response is recovered by
reading the result and reconciliation, not by resubmitting or creating another
order. A definitive failure directs the customer to support; automated payment
retry/new attempts and a staff release UI are not implemented.

If initiation fails before an attempt is committed (`attemptRef: null`), fix
the server failure and repeat initiation with the original owner session,
order reference and idempotency key only while the hold remains active.
A rolled-back initiation does not consume the key. After expiry initiation
returns `409 PAYMENT_HOLD_EXPIRED`; a new quote and order require renewed review
and acceptance. For an existing bank attempt, never create a replacement order
or attempt to recover an unknown outcome.
The terminal advisory lock uses `$executeRaw` because PostgreSQL returns `void`
for the lock function, which Prisma cannot deserialize through `$queryRaw`.

The order-commit response includes `hold: {expiresAt, state: "active"}` as a
creation snapshot; idempotent replays preserve that snapshot. Fetch the owner
order or payment result for current state. Their `hold.state` is `active`,
`expired`, `payment_pending`, `payment_verified`, `payment_failed`, or `legacy`;
`hold.expiresAt` is the deadline or null for older orders. Payment result
`nextAction: "create_new_order"` applies to expired orders without a bank attempt.
Payment outcome `pending` with a null attempt does not mean payment started.
`payment_verified` reflects the bank result, not order acceptance or dispatch.

All callbacks must pass RSA-SHA256/PKCS#1 MAC_GENERAL verification and match
the attempt, terminal, order, nonce, amount and EUR currency. Only
`ACTION=0`, `RC=00` records payment. Signed evidence is append-only, duplicate
events are deduplicated, and paid outcomes are never downgraded.
Callbacks redirect with HTTP 303 to the static frontend return URL; browser
parameters/public order numbers are not proof or access credentials.

The reconciliation worker uses the guide's section 6.2 `TRTYPE=90` request
signature (TERMINAL, TRTYPE, ORDER, fresh NONCE), requests `TRAN_TRTYPE=1`,
and verifies the signed response and request context. No browser is required.
Negative responses remain unresolved until a matching status inquiry after
the documented 15-minute GUARDTIME plus one-minute buffer. Missing/mismatched
money, transport/signature errors and not-found responses never mean unpaid.
After the bank's 24-hour inquiry window, unresolved attempts require manual
review and retain stock. Workers use recoverable database leases.

Late verified success is still recorded, even outside today's cart limit.
Missing/conflicting reservations or success after a prior definitive failure
raise controlled staff review without restoring sold stock or refunding.
The financial transaction commits before notification preparation; the worker
repairs missing notification intents without querying the bank again.

The guide's token/RFU profile extensions fail closed. A bounded plain-text
`CARDHOLDERINFO` is exposed as `customerMessage` with
`customerMessageVerified: false`: it is not covered by the documented MAC.
The frontend must display it as untrusted text only (no HTML, links, automatic
actions or interpretation as payment evidence). Invalid messages are logged
and omitted without discarding a verified financial event.
Production readiness still requires bank/merchant acceptance tests, validated
deployed credentials/key provenance, operational monitoring and manual recovery.

#### Frontend sequence

1. `POST /api/guest-session`; retain cookie and guest CSRF token.
2. `POST /api/checkout/quotes` with the body below. Review authoritative totals
   and terms; quote creation does not reserve stock.
3. `POST /api/orders` with `quoteId`, `quoteVersion: 1`,
   `acceptedTermsVersion`, `accepted: true` and a unique `Idempotency-Key`.
4. `POST /api/orders/:orderRef/payment-attempts` with a unique `Idempotency-Key`
   and no body. Save `orderRef` before navigating. Submit the first response's
   `form.method`, `form.url` and hidden inputs for every `form.fields` entry
   as a native HTML form once. Do not AJAX-fetch the bank page, log its signed
   fields or collect card numbers/CVV in this application.
5. On the frontend return page read
   `GET /api/orders/:orderRef/payment-result`. Outcomes are `pending`, `paid`
   or `failed`, with `nextAction` and, for paid, `verifiedPaidMinor`.
   Do not infer success from navigation; stop polling on `contact_support`.
6. Verified payment queues the BG/EN payment email and a one-time order-access
   link. Exchange only after explicit user action as described below.

The request contains `items` (`unitId`, `quantity: 1`), `contact` (`firstName`,
`lastName`, `email`, `phone`), `cardholder` (`name` in Latin script, `email`,
`billingAddress`), `receiving` and `locale`. Receiving uses `country: "BG"`
and `method: "econt_address"`, `"econt_office"` or `"store_pickup"`. Delivery
also requires `recipientName` and `phone`. Address delivery requires `locality`
and `address`; office delivery requires string `cityId` and `officeCode` from
the Econt lookups below, not free-form `locality` or `office`. This changes the
old free-form office quote contract; old office quotes must be recreated.
Pickup has no delivery fields. The endpoint snapshots validated
customer and cardholder details; do not send card numbers or security codes.
Bulgarian national phone numbers such as `0888000000` are normalized to
`+359888000000` for both buyer and recipient. The cardholder's
`billingAddress` is limited to 50 characters. Delivery methods also accept an
optional plain-text `receiving.deliveryNote` of up to 1000 characters;
blank notes are omitted. The quote snapshots it, the customer order response
returns it as `receiving.deliveryNote`, and the staff payment email includes
it. Pickup does not accept a non-empty delivery note. Older orders cannot
recover notes that were never saved.
For address delivery, optional `receiving.postalCode` (up to 20 characters)
and `receiving.addressSupplement` (up to 300 characters) are likewise
snapshotted and shown in the customer order and staff email. They are not
accepted for office delivery or pickup.

For Econt office delivery:

1. `GET /api/checkout/localities?locale=bg|en` returns
   `{localities:[{id,name,postcode,region}]}`. Optional `q` filters the
   localized name, postcode or region. IDs are strings. The frontend may load
   once and filter locally.
2. Select a locality, clear any previous office, and call
   `GET /api/checkout/offices?localityId=<id>&locale=bg|en`. This returns
   `{offices:[{id,code,name,address,locality,cityId,locationType}]}`; display
   `name` and `address`. `locationType` is `staffed_office`, `drop_box` or
   `unknown`. It uses Econt's `isAPS`, `isMPS` and `isDrive` flags; mobile,
   drive-through, missing or inconsistent flags return `unknown`. The type
   does not change delivery eligibility. Require a selected office before proceeding.
3. Submit the locality `id` as `receiving.cityId` and office `code` as
   `receiving.officeCode`. The quote snapshots the provider's localized
   locality, office name, address and location type, plus the stable IDs. Order commitment
   checks the same immutable snapshot against Econt again. If the selection
   disappears, moves or its details change, recreate the quote.

An invalid or unavailable selection returns HTTP 400 with `code:
VALIDATION_ERROR` and `details: {"receiving.officeCode":"office_unavailable"}`.
Malformed or missing input fields produce the standard field validation
errors. An Econt outage or invalid provider response returns HTTP 503; do not
treat it as an empty list. Lookups are public, rate-limited, and do not send
customer data to Econt. As agreed, presence in the current city-specific
`getOffices` response defines selectable; Econt's published response has no
independently verified active-status field. A provider change after the final
lookup cannot be made atomic with the local database transaction.

Quotes enforce the inclusive EUR 2,000 aggregate ceiling and zero delivery
fee. An over-limit cart returns `payable: false`, `CART_TOTAL_LIMIT_EXCEEDED`,
`limitMinor: 200000` and `currency: "EUR"` without writing a quote.
Selected-locality-only delivery is unavailable because catalogue locality
identifiers are not mapped to Econt city IDs. Quotes do not reserve stock.

- `POST /api/orders`: commit a reserved order using `quoteId`,
  `quoteVersion`, `acceptedTermsVersion`, `accepted: true`, and an
  `Idempotency-Key` header.
- `POST /api/orders/:orderRef/payment-attempts`: create the one permitted
  bank attempt using an `Idempotency-Key` header. The first successful
  response contains the signed POST form for the hosted bank page. Replays
  and existing attempts return the current payment result, not a new form.
- `GET /api/orders/:orderRef/payment-result` and `GET /api/orders/:orderRef`:
  read the owner's payment result and customer-safe order snapshot.
- `POST /api/customer-order/access-requests`: submit `orderNumber`, `email`,
  `locale` and a UUID `requestId`; the response is neutral for matches and
  non-matches.
- `POST /api/customer-order/access-session`: exchange the emailed
  `grantToken` for an HttpOnly, one-order cookie; `GET /api/customer-order`
  reads the corresponding customer-safe order snapshot.

All customer endpoints require the guest session cookie, approved Origin and
`X-CSRF-Token`. A frontend should remove the emailed grant from the URL fragment
before making the exchange. Cross-site third-party cookie blocking still requires
same-site deployment or a securely designed same-origin bridge.

### Dev deployment to AWS Lightsail

Pushes to `dev` that change this application, shared libraries/tooling, or root
build configuration run
[Deploy ssg-web-api (dev)](.github/workflows/deploy-ssg-web-api-dev.yml).
Manual runs must also select `dev`; other branches do not deploy.
The deployment runs as a direct job with `environment: ssg-web-api-dev` and reads
its environment secrets through `${{ secrets.NAME }}`. No repository-secret
copies or `secrets: inherit` are required. It validates that all five secrets
are available before installing dependencies, without printing their values.
The workflow builds with Nx,
ships only compiled output and its generated runtime manifest/lockfile over
verified SSH, installs production dependencies on the server, applies pending
Prisma migrations, and starts/restarts the application's PM2 process.
The artifact also includes this application's schema, migration history and
Prisma config, plus a separate lockfile for the migration CLI using the
repository's installed Prisma version. No Docker, AWS access keys, or source
checkout on the server is needed.
The webpack build already generates the runtime lockfile; this workflow does
not use the separate Nx `prune` target.
The SSG webpack configuration explicitly includes `@prisma/client` as a runtime
dependency because the generated Prisma Client's runtime import is not inferred
by Nx's project graph. Packaging checks literal external imports in the compiled
bundle against the isolated runtime installation before uploading a release.

One-time server setup (Ubuntu Lightsail with a static public IP):

1. Install Node.js 24, npm and PM2, plus `curl`, `tar`, and `util-linux` (`flock`).
   All must be on the deployment user's non-interactive SSH `PATH`.
2. Use the user that owns your PM2 daemon (for example, `deploy`), with an SSH
   key and an application-owned
   directory:
   ```sh
   sudo install -d -m 700 -o deploy -g deploy /srv/ssg-web-api
   ```
3. As that user, configure PM2 reboot persistence:
   ```sh
   pm2 startup
   ```
   Execute the privileged setup command PM2 prints. The workflow runs `pm2 save`
   after healthy deployments. Use the same user and `PM2_HOME` for SSH deployment,
   administration and startup; do not run deployment PM2 commands with sudo.
   The process name is `ssg-web-api`. Its
   [ecosystem config](tools/deploy/ecosystem.config.cjs) ships with each release.
   If the earlier application-specific systemd service was installed, disable
   and stop it before switching so it cannot compete for port 3001.
4. Provision the application's PostgreSQL database and grant its deployment
   database user the permissions needed to apply migrations. Each deploy runs
   `prisma migrate deploy` on Lightsail using only this application's
   `DATABASE_URL` from `APP_ENV`. No pending migrations is a successful no-op.
   Review committed SQL before pushing; destructive migrations require explicit
   approval and backups. Use additive, backward-compatible migrations because
   the old application remains running while migrations apply.
5. Configure an HTTPS reverse proxy to `127.0.0.1:3001`. Do not expose port 3001,
   PostgreSQL, or `/internal/health` publicly. Allow SSH in the Lightsail firewall
   from your deployment runner (use a fixed-egress runner if strict IP allowlisting
   is required).

   For nginx, include [the SSG upload limit snippet](tools/deploy/ssg-web-api-nginx-uploads.conf)
   inside this application's existing `server` block. It sets
   `client_max_body_size 51m`: five 10 MiB files plus up to 64 KiB metadata and
   multipart overhead. Remove any smaller override in the matching upload
   `location`; nginx uses the most specific setting. Do not change other sites.
   The proxy is server-managed; application deployment does not install this
   snippet automatically. The deployment package includes a copy; after
   deploying, run on the server:

   ```sh
   sudo install -m 644 /srv/ssg-web-api/current/ssg-web-api-nginx-uploads.conf /etc/nginx/snippets/ssg-web-api-uploads.conf
   # Add inside the existing SSG server block:
   # include /etc/nginx/snippets/ssg-web-api-uploads.conf;
   sudo nginx -t && sudo systemctl reload nginx
   ```

   An nginx HTML 413 means the request was rejected before NestJS/authentication;
   application file/count limits still apply after increasing the proxy limit.

Create the GitHub **Environment** `ssg-web-api-dev`, restrict its deployment
branches to `dev`, and add these **environment secrets**:

| Secret | Value |
| --- | --- |
| `SSH_HOST` | Lightsail static IPv4 address or DNS hostname |
| `SSH_USER` | `deploy` |
| `SSH_PRIVATE_KEY` | Dedicated deployment private key |
| `SSH_KNOWN_HOSTS` | Server's known-hosts entry, verified using a trusted console; do not blindly trust a live `ssh-keyscan` |
| `APP_ENV` | Complete multiline application environment file |

`APP_ENV` uses dotenv syntax: one `KEY=value` per line,
without `export` or variable interpolation. Start from the application's
[environment example](apps/ssg-web-api/.env.example), set `PORT=3001`, configure
the dev database and frontend CORS origin, and replace all example credentials.
For this development instance, use `NODE_ENV=development` and keep
`DEV_STAFF_AUTH_ENABLED=false` and `OUTBOX_WORKER_ENABLED=false` unless those
development features are explicitly configured.
Production staff authentication is configured separately as described below.
If local capture is intentionally enabled in a development environment, keep
its private directory under `/srv/ssg-web-api/shared`, never in a release
directory.

Deployments are serialized per application/environment and additionally locked
on the server. A failed restart or database health check restores the previous
build and environment; a failed first deployment removes the PM2 process and fails
the action. Expect a brief restart interruption, not zero-downtime deployment.
PM2 deletes/recreates only this application's process to avoid retaining removed
environment variables. Migration failure aborts before changing the running
application; applied migrations are never automatically rolled back, including
partially applied SQL. Resolve migration failures explicitly before redeploying.
Old releases are retained for recovery; periodically remove only confirmed
inactive releases to manage disk usage. Inspect service logs on the server,
not public action logs, since they can contain operational details.
If deployment fails its health check, inspect the application's retained PM2
error/output logs under the deployment user's `PM2_HOME` (usually `~/.pm2/logs`).
The action reports connection/HTTP failures without printing response bodies;
a PM2 `online` status alone does not prove the application finished startup.

### Production deployment to AWS Lightsail

[Deploy ssg-web-api (production)](.github/workflows/deploy-ssg-web-api-prod.yml)
runs when a pull request targeting `prod` is merged. Closing an unmerged pull
request or pushing directly to `prod` does not deploy. Protect `prod` against
direct pushes and require reviewed pull requests. Merges performed by a
workflow using `GITHUB_TOKEN` do not trigger this workflow; use an authorized
human or appropriately scoped GitHub App for promotion. The workflow checks out the
exact merge commit and skips a release if `prod` has already advanced. A
deployment already in progress is not interrupted. GitHub does not provide
environment secrets to `pull_request` workflows from forks, including
Dependabot pull requests; promote such changes through a same-repository pull
request before deploying.

Before the first merge that can trigger deployment:

1. Create a **separate production Lightsail instance** and production
   PostgreSQL database. Follow the DEV server setup above for Node.js 24,
   npm, PM2, SSH, the application directory, HTTPS proxy and firewall. Never
   point the production deployment at the DEV host or database.
2. On the production server only, as the deployment user, create the
   production marker after `/srv/ssg-web-api` is provisioned:

   ```sh
   install -d -m 700 /srv/ssg-web-api/shared
   printf '%s\n' 'ssg-web-api-production' > /srv/ssg-web-api/shared/production-deployment-marker
   chmod 600 /srv/ssg-web-api/shared/production-deployment-marker
   ```

   The workflow checks this marker over verified SSH before uploading anything.
   Do not create it on DEV.
3. In GitHub, create the **environment** `ssg-web-api-prod`, restrict its
   deployment branches to `prod`, and configure required reviewers and prevent
   self-review where supported. Add environment secrets `SSH_HOST`, `SSH_USER`,
   `SSH_PRIVATE_KEY`, `SSH_KNOWN_HOSTS`, and `APP_ENV`, using production-only
   values. Verify the SSH host key through a trusted channel. GitHub may create
   an unprotected environment automatically if it does not already exist, so
   configure protections before allowing deployment.
4. Set `APP_ENV` as the complete production dotenv configuration, including
   `NODE_ENV=production`, `PORT=3001`, production `DATABASE_URL`, frontend
   origins, and production media and SMTP settings. Keep development staff
   authentication, development publication and local test mail disabled.
   The workflow rejects a non-production environment or port before migration.
   Changes to the server's environment file alone are overwritten by the next
   deployment; update the GitHub environment secret instead.
5. Before enabling checkout, complete the bank's production acceptance and
   configure its real terminal, credentials, signing and verification keys,
   gateway, callback, return URLs, access encryption key, SMTP and outbox.
   Do not copy DEV bank or
   database credentials into production.
6. Review every pending migration, take and verify a restorable database
   backup, and validate checkout hold/payment concurrency before deployment.
   The workflow uses the same server script as DEV: it applies pending
   migrations before restarting PM2, and application rollback never reverses
   applied migrations. Keep checkout disabled until these prerequisites and
   the bank integration are approved.

The workflow builds, typechecks and lints the selected commit, then uses the
existing release, health-check and application rollback process. GitHub Actions
and production server access are required to verify the first deployment; a
local build does not prove the server, secrets, migration or bank setup.

#### Production Postman staff authentication

This is an opt-in, single-operator credential pair for trusted server-side or
Postman use, not a browser login. It grants the configured staff principal
access to all currently reachable routes protected by `StaffTokenGuard`; it
does not provide per-operation permissions. Both credentials are long-lived
secrets: the second header is not a session-bound CSRF token or MFA. Restrict
production admin access and rate-limit attempts at the gateway or firewall.
Never put these credentials in frontend code, shared Postman collections,
logs, or source control. Rotate both on exposure or operator change.

Create a dedicated, enabled `staff` Principal in the production database through
an approved administrator workflow; record its UUID. It must remain enabled
and of kind `staff` on every request. Disabling it revokes access without
changing the credentials. Production authentication never creates the
principal or grants database permissions automatically. For a first-time
setup, an authorized database administrator can insert one explicitly:

```sql
INSERT INTO "Principal" ("id", "externalSubject", "kind", "displayName", "updatedAt")
VALUES (gen_random_uuid(), 'prod:postman-operator', 'staff', 'Production Postman operator', now())
RETURNING "id";
```

If that subject already exists, inspect it rather than running an upsert that
could re-enable an intentionally disabled principal. This SQL is not run by
the application or deployment workflow.

Set these in the `ssg-web-api-prod` GitHub environment's `APP_ENV` secret:

```dotenv
PROD_STAFF_AUTH_ENABLED=true
PROD_STAFF_AUTH_TOKEN=<32 random bytes, lowercase hex>
PROD_STAFF_CSRF_TOKEN=<different 32 random bytes, lowercase hex>
PROD_STAFF_PRINCIPAL_ID=<enabled staff principal UUID>
```

Generate each token independently using `openssl rand -hex 32` in a private
terminal. Do not reuse DEV credentials. The production guard uses
`X-Prod-Staff-Token` and `X-CSRF-Token` headers. For Postman, `Origin` may be
omitted; when present it must match `CORS_ORIGINS`. The DEV guard continues to
require `X-Dev-Staff-Token`, `X-CSRF-Token`, and an allowed `Origin`.
Production authentication cannot be enabled outside `NODE_ENV=production`.

Authentication alone does not enable production catalogue publishing or image
uploads. Set `PROD_CATALOGUE_PUBLISH_ENABLED=true` on the production server to
opt in to catalogue uploads/publication/visibility and website media uploads.
Metadata-only media registration remains disabled in production. The internal
stock-fact routes use the production staff credentials independently of the
catalogue publication flag.

To add another application, create its own direct workflow, GitHub environment,
server directory and unique PM2 process name (derived from the application name).
Use the SSG workflow as a starting point, updating its name, app path filter,
branch guard, concurrency group, environment, `APP`, `APP_PORT`, `HEALTH_PATH`,
and secret-validation environment name. Reuse
[the server deployment script](tools/deploy/lightsail.sh) and
[PM2 ecosystem config](tools/deploy/ecosystem.config.cjs).
The application must emit
`main.js`, `package.json`, and `package-lock.json` under `dist/apps/<name>` and
provide a health endpoint returning HTTP 2xx with `{"status":"ok"}`.
It must also own a Prisma config and migration directory, since the deployment
workflow runs migrations for each deployment.
Keep every application's database, secrets and process isolated.

### Frontend catalogue, search and enquiries

| Requirement | API |
| --- | --- |
| BG/EN published products, descriptions, material/gemstone specifications and approved CDN images | `GET /api/catalog`, `GET /api/products/:id`, `GET /api/products/resolve` |
| Current prices, availability and eligible selectable physical units | Product `commercial_result` and detail `stock_choices` |
| Categories, filter options/counts, sorting, pagination and totals | `GET /api/catalog`, `GET /api/dictionaries` |
| Product search with independent product/content paging and counts | `GET /api/search` |
| Refresh local favourites or HOME selections | `POST /api/products/batch` (maximum 50 UUIDs; no favourites storage) |
| Contact, callback and similar-jewellery enquiries | `POST /api/enquiries`, `POST /api/enquiries/attempt-status` |
| Published editorial pages and HOME assembly | `GET /api/content`, `GET /api/content/:id`, `GET /api/home` |
| Stores, site contacts and published policies | `GET /api/stores`, `GET /api/stores/:code`, `GET /api/site-contacts`, `GET /api/policies/:kind` |
| Configured consent and production SEO feed | `GET /api/cookie-config`, `GET /api/seo/urls` |

Public product reads exclude drafts, hidden products and missing requested
translations. Prices and stock choices use the existing commercial evaluator:
staged import units are not live available stock. `PUBLIC_SITE_ORIGIN` and
`MEDIA_CDN_BASE_URL` must be configured; missing required routes/media or failed
dependencies fail explicitly rather than manufacturing available products.
Batch lookup deduplicates IDs in first-occurrence order; unknown/hidden or
untranslated IDs return `unavailable`, with no N+1 per-product database reads.

#### Staff category ordering

Staff use `GET /api/admin/catalogue/category-orders/:category` and
`PUT /api/admin/catalogue/category-orders/:category` with the existing staff
authentication. A category is an active `jewellery_type` dictionary code, or
`necklaces_and_pendants` for the combined necklace and pendant page. `ring`
means ordinary rings only; `engagement_ring` and `wedding_band` remain separate.
The read returns `{category, version, items:[{ssg_code,name_bg,name_en,
publication_status,jewellery_type}]}` in saved order; an unset list has version
0. Replace it with:

```json
{
  "request_id": "category-order-edit-unique-id",
  "expected_version": 0,
  "product_codes": ["SSG-EXAMPLE1", "SSG-EXAMPLE2"]
}
```

Use the version just read and a fresh request ID for each edit; on a timeout,
retry the identical request with the same ID. A stale version returns 409.
Duplicate, unknown, unpublished/hidden or differently categorised products
return 400 with `details.ssg_code` and `details.reason`; the old list is
unchanged. An empty array restores ordinary ordering. Lists are limited to
10,000 codes. Read again before editing, especially if a saved product has
since become hidden or changed category.

The public catalogue uses the shared order for `category=<category>` or the
existing `jewellery_type=<type>` filter. Other active filters still apply.
Explicit `sort=price_asc` or `price_desc` ignores the saved order. To replace a
frontend merge of two responses, request one
`GET /api/catalog?locale=bg&category=necklaces_and_pendants` (or `locale=en`)
and render its paginated `items` in order. Subtype filtering can additionally
use `jewellery_type=necklace` or `pendant`. The API is `no-store`; any separate
storefront cache must refresh according to its own policy.

#### Search

```http
GET /api/search?locale=en&q=gold&product_page=1&content_page=1&page_size=24
```

`locale` and `q` are required. The trimmed NFC query is at most 200 characters;
empty/whitespace queries return two empty groups without scanning the database.
Page numbers default to 1; page size defaults to 24 and is limited to 100.
There is no minimum nonempty query length (one character is accepted).
Products match localized published names/descriptions using literal,
case-insensitive substring matching, public specifications, or an exact SSG
model code with or without the `SSG-` prefix, then use the existing product
projection. For English `ring`/`rings` and Bulgarian `пръстен`/`пръстени`,
intentional word matches in product names precede incidental matches; both
Bulgarian forms match the `пръстен` stem.
The response contains `query`, `locale`, `products` and `content`; each group
has `items`, `total`, `page` and `page_size`. Stable ID ordering within each
relevance group and a
repeatable-read snapshot keep pages and counts consistent within each request.
Search sends `X-Robots-Tag: noindex`.

The content group searches published titles/intros and plain-text section
fields, plus localized store names/addresses and current published policies.
HOME/contact wrappers are intentionally excluded; private evidence, link target
IDs and untranslated/unpublished content are not searched. Optional content
preview thumbnails are currently `null`. Content matching is performed
server-side over published localized records; a large editorial catalogue
would need an indexed search projection.

For enquiries, first `POST /api/guest-session` with `{}` and an allowed
`Origin`. Keep its Secure HttpOnly cookie and send its `csrf_token` as
`X-CSRF-Token` with the same `Origin`. Browser requests must use
`credentials: 'include'`; credentialed CORS accepts only configured origins.
`SESSION_COOKIE_SAME_SITE` accepts `lax` (the default) or `none`; invalid values
fail startup. Prefer HTTPS frontend/API domains on the same site with `lax`.
For cross-site HTTPS deployments such as Amplify calling CloudFront, set
`SESSION_COOKIE_SAME_SITE=none` in the deployed backend environment and
deploy/restart the updated API. Cookies remain Secure, HttpOnly and host-only;
Origin and CSRF validation are unchanged. Bootstrap a fresh session after the
change and verify that the browser stores/sends the cookie. Third-party-cookie
blocking may still require same-site custom domains or a same-site proxy.
HTTP localhost can be used where the client accepts Secure localhost cookies;
other plain HTTP environments cannot.

```json
{
  "request_id": "33333333-3333-4333-8333-333333333333",
  "request_type": "general",
  "name": "Example Customer",
  "email": "customer@example.com",
  "phone": "+12025550123",
  "topic": "general",
  "message": "",
  "language": "en",
  "origin_route_id": "R001",
  "opening_action": "home_enquiry"
}
```

`request_type` remains `general`, `callback` or `similar_jewellery_creation`;
it is not the selected subject. Use `general` for all seven subjects below.
The frontend joins first/last name into the existing `name` field; do not send
new first/last-name fields. `name`, international `phone` and `email` are
required for every request type. No boutique, appointment or purchase fields
are required. `message` can be omitted or empty: both store exactly `""` and
have the same idempotency hash, with no generated subject/placeholder text.
Optional fields must be omitted, not `null`. Similar-jewellery enquiries require
`context: {"type":"product","id":"<published jewellery UUID>"}`.
Optional contexts also accept published `content` UUIDs and the `store` IDs
`sofia`/`nessebar`. A product is identified only by its actual UUID; title,
model codes (`Product.ssgId`, not legacy IDs) and localized internal URL are
resolved and snapshotted server-side. Do not send a title or URL as identity.
No product context is required for a generic gemstone consultation.

| Field | Actual validation after trim/NFC normalization |
| --- | --- |
| `request_id` | UUID; retain for the entire attempt |
| `name` | Required plain text, 1–200 characters |
| `email` | Required email, 1–320 characters; domain lowercased |
| `phone` | Required valid international phone number, 3–40 characters |
| `topic` | Required plain text, 1–250 characters |
| `message` | Optional plain text, 0–10000 characters; newlines/tabs allowed |
| `language` | `bg` or `en` |
| `origin_route_id` | Registered route ID, 1–80 characters |
| `opening_action` | Lowercase identifier `[a-z][a-z0-9_]{0,79}` |
| `context`, `origin_entity` | `{type:"product"\|"content"\|"store",id}`; ID 1–80 characters, UUID for products/content |

Validation errors return HTTP 400 with `code: "VALIDATION_ERROR"` and
`details` mapping field paths to validator/reason codes, for example
`{"phone":"isPhoneNumber","context.id":"isUuid"}`. Values/contact data are
not echoed in errors.
Client-supplied recipients, unknown properties and invalid nested fields are
rejected.

#### Subjects and existing service records

`GET /api/enquiries/topics?language=bg|en` returns the seven localized labels,
canonical `topic` values, `request_type: "general"`, applicable published
service `context` and `available`. Discover Content UUIDs from that endpoint
rather than hardcoding environment-specific IDs. Unavailable service topics
are flagged, not replaced with invented content. `topic` remains a bounded
string (not a new Prisma enum); legacy free-text topics are still accepted.

The existing deployment was checked on 2026-11-13; these UUIDs are shared by BG/EN:

| BG label | EN label | `topic` | Applicable Content UUID |
| --- | --- | --- | --- |
| Общо запитване | General enquiry | `general` | None |
| Лична консултация | Personal consultation | `consultation` | `c75a92bf-26c6-4096-93ee-207420a0d15a` |
| Бижу по поръчка | Bespoke jewellery | `bespoke` | `c6662c44-fe9c-4675-a0f2-e0e16a64981e` |
| Експертна оценка | Expert assessment | `assessment` | `46e997d0-2c0a-4f21-a3c0-32f6360230da` |
| Сертификати и документи | Certificates and documents | `documents` | `a8c9659e-6880-4500-8055-ffb6a9740164` |
| Избор на скъпоценен камък | Choosing a gemstone | `gemstone_selection` | Reuses consultation: `c75a92bf-26c6-4096-93ee-207420a0d15a` |
| Корекция и поддръжка | Resizing and maintenance | `maintenance` | None; no dedicated published service record exists |

`consultation`, `bespoke`, `assessment` and `documents` reuse the current
service records' `special.enquiry_topic` values. `gemstone_selection` and
`maintenance` are canonical topic strings added by this flow, not new service
records. The backend derives the final service context from the selected
canonical topic, even when `context` holds a fixed product UUID. A supplied
content context must match that service. General/maintenance enquiries do not
require a service Content UUID.

#### Original source versus final purpose

Keep `origin_route_id`, `opening_action`, `origin_entity` and `language` fixed
from the moment the form opens. Change only `topic` and the final service
`context` when the visitor changes subject; retain any fixed product UUID.
Minimal new DTO fields are `opening_action` and `origin_entity` (same entity
shape as `context`). Updated forms must send `opening_action`; omission remains
accepted for legacy clients and is stored as null, never fabricated.
`origin_entity` identifies the original product/content/store page, not the
newly selected service. Static page owners are inferred from the current route
when possible. Dynamic page routes require `origin_entity` when an opening
action is supplied. Every supplied entity must be published/available in the
submitted language and its origin URL must match the original registered route.
Only that opening source is recorded, not referrers, query strings or browsing
history. Old rows are not backfilled with guessed provenance.

Examples (add the required contacts/request ID to each):

- HOME: `origin_route_id: "R001"`, `opening_action: "home_enquiry"`,
  `topic: "general"`, no product/context required.
- Diamond article → assessment: `origin_route_id: "R030"`,
  `opening_action: "knowledge_consultation"`,
  `origin_entity: {type:"content",id:"<diamond knowledge UUID>"}`,
  `topic: "assessment"` and optionally its assessment content context.
  The original article remains separate from the final assessment service.
- Favourites: `origin_route_id: "R053"`,
  `opening_action: "favourites_enquiry"`,
  `context: {type:"product",id:"<selected product UUID>"}`.
  The favourites route and selected product both survive later topic changes.
- Product page: `origin_route_id: "R025"` (jewellery) or `"R028"` (loose stone),
  `opening_action: "product_enquiry"`, matching product `origin_entity` and
  product `context`. Final service and fixed product can coexist.
- Generic gemstone advice: `origin_route_id: "R026"`,
  `opening_action: "gemstone_consultation"`, `topic: "gemstone_selection"`;
  no product required.

The existing staff-authenticated admin workflow now includes
`GET /api/admin/enquiries?page=1&page_size=24` (page 1–21474836, page size 1–100) and
`GET /api/admin/enquiries/:id`. Detail includes contacts/message, language,
opening action, original route/path/entity, final product/service snapshots
and notification status. These use the existing `StaffTokenGuard` with its
development-only Origin/CSRF tokens; they are not public guest lookups.

New submissions return HTTP 201 and `{"state":"received","reference":"<UUID>"}`.
The inquiry, one durable notification intent and one audit event commit
atomically. Reusing the same `request_id` in the same live guest session with
the same normalized payload returns the original receipt (HTTP 200), even if
publication/configuration later changes. A different payload returns HTTP 409.
Do not generate a fresh ID after a timeout: send
`{"request_id":"<original UUID>"}` to `POST /api/enquiries/attempt-status`.
It returns the receipt or `{"state":"unknown_result"}`; the latter is
unconfirmed, not a confirmed failure. Keep the same request ID and payload
when checking/retrying. It never exposes
another guest's submission or sends mail. No enquiry body/contact details are
returned publicly or logged.

Spam protection combines Origin/CSRF checks, strict bounded validation,
durable serialized limits (5 new enquiries/minute and 20/hour per guest;
20/minute and 100/hour per IP) and a bounded in-process per-IP limiter with
separate one-minute budgets: 20 writes (quotes, orders, payment attempts,
enquiries and their status, order-access requests), 30 guest bootstraps,
60 reads (payment-result polling, order views) and 60 Econt lookups. Exceeded
limits return HTTP 429 with `Retry-After` set to the seconds left in that
budget's window (exposed to cross-origin clients);
replays do not consume durable submission quotas. Durable IP markers use a
SHA-256 scope, not raw addresses. Old markers for an active IP are pruned on
successful submissions; inactive scopes remain in `ActionRequest` until an
approved retention cleanup is implemented.
`TRUST_PROXY=false` is the safe default. For the documented same-host reverse
proxy, set `TRUST_PROXY=loopback`, prevent direct public access to the API port,
and ensure the proxy supplies the real client address. Never blindly trust
client-supplied forwarding headers. With trust disabled behind a proxy,
clients intentionally share the proxy's IP quota.

Set the server-side `ShopSettings.coordinatorEmail` to a valid configured
recipient before accepting enquiries (otherwise HTTP 503 with no saved
submission). **Real email delivery is not implemented/enabled.** As selected
for this development scope, the existing outbox uses private local capture:
enable `OUTBOX_WORKER_ENABLED=true` only in development and set an absolute,
owner-only `OUTBOX_CAPTURE_DIRECTORY` outside any public/release directory.
With the worker disabled, notifications stay queued durably. Capture failures
remain retryable and do not invalidate a committed receipt. `received` means
stored successfully, not delivered to an external mailbox. A reviewed real
mail provider adapter is still required before production email activation.
Apply `20261113120000_extend_enquiry_context` through the normal deploy flow.
It adds nullable provenance/snapshot columns and allows product plus final
service context on the same enquiry; old records remain unchanged.

Deployment check on 2026-11-13: the API at `http://63.188.34.212` serves the
existing BG/EN service mappings, but guest bootstrap returns 403 for
`Origin: https://dev.dwvs3v8mkdpq2.amplifyapp.com`, so live submission/replay
verification is blocked and no verification enquiries were created.
Set that exact origin (without a trailing slash) in deployed `CORS_ORIGINS`;
`PUBLIC_SITE_ORIGIN` alone does not grant CORS/CSRF access. Also provide an
HTTPS API/proxy for the HTTPS frontend: the HTTP IP URL is mixed
content and cannot support this Secure guest cookie. Prefer a same-site
deployment, or configure `SESSION_COOKIE_SAME_SITE=none` for cross-site HTTPS.
Do not
remove cookie security or Origin/CSRF checks to work around deployment setup.

### Public website content, configuration and SEO

| Endpoint | Request |
| --- | --- |
| `GET /api/content` | `locale`, `type`, optional `parent_id`, `page`, `page_size` |
| `GET /api/content/:id` | Content UUID; `locale` |
| `GET /api/publications` | `locale`, optional `group`, `year`, `topic`, `search`, `publisher`, `page` |
| `GET /api/publications/landing` | `locale` |
| `GET /api/home` | `locale` |
| `GET /api/stores` | `locale` |
| `GET /api/stores/:code` | `sofia` or `nessebar`; `locale` |
| `GET /api/site-contacts` | `locale` |
| `GET /api/policies/:kind` | Policy kind; `locale`, optional `version` |
| `GET /api/cookie-config` | `locale` |
| `GET /api/seo/urls` | Optional `after_id`, `limit` |

Locale is `bg` or `en`. Content list responses are `{items,total,page,page_size}`;
details include resolved public sections/links, public type-specific fields,
related published products, alternate URLs and truthful publication dates.
`related_products` resolves the ordered product targets in a content record's
`related_products` links slot (falling back to the legacy product relation when
that slot is empty). `children` lists explicit `children` links first, then
published direct descendants from `parent_id` not already linked.
Only published translations and current routes are eligible. Private editorial
evidence and source JSON identifiers are not exposed as public content.
Internal targets are resolved against published entities; external links and
source media must pass the configured-origin/approved-media checks.

`GET /api/publications` returns all eligible `article`, `case_study` and `press`
records, ordered by `event_at` newest first (stable ID tie-break), 12 per page.
Filters apply to the requested locale's title/intro and shared group, year,
topic and media-only publisher. `available_filters` is computed before the
requested filters. Cards use their internal localized article route; publisher
sources are returned only in the article detail. `GET /api/publications/landing`
returns one selected lead (or the newest event when none is available), up to
two stories and three media records; pinned records precede unpinned records
within each group. Article details return up to two recommendations: explicitly
selected articles first (either group), followed by shared-topic and newest
records in the current article's group.

The HOME `stories` section's `articles` array is an independent selection:
only published/current-route articles with `show_on_home: true` are returned,
ordered by `home_order`. Missing locale publications are omitted, never
replaced. The guarded CMS endpoint
`GET /api/admin/website/publications/selection-status` reports whether all
three positions are populated by BG/EN-available articles.

HOME uses the configured published HOME record, not a fabricated landing page.
Its `{locale,sections}` response preserves the source's 11 section keys and
adds `content_blocks` to each section. The HOME translation's ordered source
blocks map as follows: block 0 to `hero`, block 1 to `consultation_stores`, and
blocks 2 onward to `categories` (the current content has category copy followed
by five category images). These blocks are projected with approved media URLs;
they are separate from linked records/products/stores. `content` remains null
unless a section has independently configured content as described below.
HOME `primary_image` is null in `/api/content/:id`; a category image must not be
mistaken for a hero image. `/api/home` provides the mapped content directly, so
no second HOME detail request is needed.

HOME also accepts optional localized `special_data.hero_slides`, independent of
the eight existing translation blocks. `/api/home` exposes the chosen locale's
slides as `sections.find(section => section.key === "hero").slides`; absent
configuration returns `[]`. Existing `content_blocks` and all links are retained.
The frontend should render configured slides as the carousel; block 0 remains
available as shared/fallback copy, not an additional slide.

The Home heritage section accepts independent BG/EN heading and body in
`special_data.heritage`, without editing the About page. Add the following
property to the existing `special_data` in a fresh full-preservation
`PUT /api/admin/website/content/home` (retain `kind`, `section_keys`, other
special data, translations and links, and use the fresh `updated_at`):

```json
"heritage": {
  "bg": {
    "heading": "Зад бижутата",
    "body": "Опознайте хората, вдъхновението и вниманието към детайла, които стоят зад Sea of Silver & Gold."
  },
  "en": {
    "heading": "Behind the jewellery",
    "body": "Meet the people and discover the inspiration and attention to detail behind Sea of Silver & Gold."
  }
}
```

Both locales are required if configured; headings are limited to 250
characters and bodies to 3000. The renderer reads the selected locale from
`sections.find(section => section.key === "heritage").content.heading` and
`.body`. If not configured, `content` remains null. Existing `links` and
`content_blocks` are unchanged. Deployment and publishing the example values
are separate operations.

To attach two slides, add this property to the **existing** `special_data`
object of a fresh full-preservation HOME PUT (keep `kind` and `section_keys`).
Replace the copy with approved text or copy the existing block 0's `heading`
and `text`; no translation block needs to be inserted, removed or reordered:

```json
{
  "hero_slides": {
    "bg": [
      {
        "media_id": "a5949919-4673-42fc-a88e-27bf4605c19a",
        "heading": "<approved Bulgarian slide 1 heading>",
        "text": "<approved Bulgarian slide 1 text>",
        "cta": { "label": "Всички бижута", "target": { "kind": "route", "route_id": "R002" } }
      },
      {
        "media_id": "ebca9a0a-6ea5-4640-8791-8ce3cace9be0",
        "heading": "<approved Bulgarian slide 2 heading>",
        "text": "<approved Bulgarian slide 2 text>",
        "cta": { "label": "Пръстени", "target": { "kind": "route", "route_id": "R003" } }
      }
    ],
    "en": [
      {
        "media_id": "a5949919-4673-42fc-a88e-27bf4605c19a",
        "heading": "<approved English slide 1 heading>",
        "text": "<approved English slide 1 text>",
        "cta": { "label": "All jewellery", "target": { "kind": "route", "route_id": "R002" } }
      },
      {
        "media_id": "ebca9a0a-6ea5-4640-8791-8ce3cace9be0",
        "heading": "<approved English slide 2 heading>",
        "text": "<approved English slide 2 text>",
        "cta": { "label": "Rings", "target": { "kind": "route", "route_id": "R003" } }
      }
    ]
  }
}
```

Both locale arrays are required and must have equal lengths. Slide and product
counts are variable, not fixed; the existing 10 MiB JSON request-body limit
still applies. Array order is the display order. Add/remove/reorder matching
entries in both locales. A stable optional `key` identifies a slide: when keys
are supplied, every slide in both locales must have a unique key and the same
key sequence. Old slides without keys remain supported and return `key:null`.
Each slide requires an approved media UUID and `heading`, `text`, `cta`;
the last three can be null. Heading/text limits are 255/3000 characters.
A non-null CTA requires `label` and a supported `target`; public output resolves
it to `{label,url}`. Optional `product_ids` is an ordered, duplicate-free list of
published product UUIDs. Public output returns their localized ProductSummary
objects in the same order as `products`; omitted/empty lists return `[]`.
Unavailable/untranslated products reject a write rather than silently dropping
cards. Removing a slide/product reference never deletes the product or media.
Public slides return `{key,media,heading,text,cta,products}`, with localized
alt text, responsive URLs and disclosure flags inside `media`.
The UUIDs above are the existing uploaded assets, whose illustrative flag is
false. If they depict illustrative model composites, re-upload with the new
flag below and substitute the newly returned UUIDs before attaching them.

For example, `hero.content_blocks` contains the first localized HOME section;
`categories.content_blocks` contains the category copy and image blocks:

```json
{
  "key": "categories",
  "content": null,
  "content_blocks": [
    { "kind": "text", "heading": "Categories", "text": "Localized copy" },
    {
      "kind": "image",
      "media": {
        "id": "<media UUID>",
        "urls": { "default": "<CDN URL>", "w200": "<CDN URL>", "w400": "<CDN URL>", "w800": "<CDN URL>", "w1600": "<CDN URL>" },
        "width": 1600,
        "height": 1067,
        "alt": "Localized alternative text",
        "ai_disclosure_required": false,
        "on_model_illustrative": false
      },
      "caption": null
    }
  ],
  "products": [],
  "records": [],
  "stores": [],
  "links": []
}
```

Bulgarian and English HOME responses have this same structure with localized
text, alt text and URLs; link targets use their corresponding localized route.
Stores expose localized verified public data and approved media. Site contacts
resolve configured store codes and verified links; no coordinator mailbox or
other internal commerce configuration is returned. Policies return the requested
published version, or the current published version when omitted.
Cookie configuration resolves its exact published cookies-policy version.
Optional analytics/marketing providers and persistence duration must come from
approved configuration; they are never added automatically.

SEO returns `{items,next_cursor}` containing current published URLs,
alternates and nullable truthful `lastmod`. Continue with the returned cursor as
`after_id`; redirects, hidden/unpublished owners and unsupported paths are not
listed. Development returns 404 with `X-Robots-Tag: noindex, nofollow, noarchive`,
so a public development sitemap cannot be exposed accidentally.
All these endpoints validate query parameters and use no-store freshness.
Missing/invalid required source data fails explicitly; implementation does not
populate HOME, policy, contact or store content in your database on reads.

### SEO stage 1: product/content persistence and publication dates

The additive `20261114120000_add_localized_seo_and_editorial_dates` migration
is required before running this code. It retains existing public dates,
initializes private publication markers for existing published translations,
and leaves unknown article-update dates null. It does not repair historical
dates or infer an article edit from the legacy `modified_at`.

- `PATCH /api/admin/catalogue/:id/draft` accepts optional
  `draft.seo_translations`, a complete two-entry BG/EN array. Each entry contains
  `locale`, `seo_title` (nullable, up to 250 characters), `seo_description`
  (nullable, up to 1,000 characters), and `og_image_id` (nullable asset UUID).
  Duplicate locales, unknown fields and an array-level null are invalid.
  An override must reference a selected image in that product revision.
  Omission preserves stored SEO, including when cloning a released revision;
  explicit field-level null clears the override. New records initialize null.
  Staff reads return the complete array. Saving never changes public SEO/dates.
  Explicit publication applies SEO and advances only changed locale dates,
  retaining original publication dates and existing slug rules.
- `PUT /api/admin/website/content/:key` retains existing localized
  `seo_title`/`seo_description` and accepts optional
  `translations[].og_image_id`. Omission preserves the stored image; null clears
  it. Overrides use the existing approved product/editorial media resolver,
  including approval of the owning release. Invalid media rolls back the write.
- Product and content detail responses add `seo_title`, `seo_description` and
  `og_image` (content already returned the two SEO strings). These strings are
  stored overrides, not a new fully resolved `page_seo` contract. The product
  social-image fallback is its approved main image; content uses its existing
  primary section image or null. These fields are read with the body in the
  existing repeatable-read transaction. No new public endpoint is introduced.
- Content detail additionally returns nullable `article_modified_at` for
  `article`/`case_study`; other content types return null. Legacy `modified_at`
  still means the page's `public_modified_at`. First publication sets original
  publication/page dates but leaves the article-update date null. Later
  substantive title/intro/body/author changes advance the article date;
  SEO/social-image-only changes and related-card/navigation destinations do not.
- Content saves compare canonical public projections per locale. Unchanged
  saves, idempotent replays and unpublished-only saves retain public dates.
  Private committed fingerprints retain the last released comparison across
  unpublish/edit/republish; republishing does not reset original publication.
  HOME comparison also uses its assembled primary sections, excluding footer-only
  changes. Admin reads add a separate read-only `publication_dates` array; do not
  send that root field in a PUT. Editable `translations` remain directly reusable.

Audit, concurrency checks, date changes and the existing durable
`cache_invalidate` intent remain in the same transaction. An intent is **not**
proof of frontend propagation; no cache delivery handler is added by this stage.
The existing production-only sitemap gate is unchanged in this stage.

Still pending from the broader SEO assignment: authenticated `date_history`
imports/corrections and provenance/audit, date-only content/feed contracts,
store/policy SEO, unified resolved `page_seo` and revision keys for all templates,
cross-page dependency propagation, frontend invalidation delivery, stable feed
snapshots and the agreed development feed/preview exposure. These proposed
queries/endpoints are not accepted merely because the reference contract lists
them. Image re-encoding equivalence and the full significant-change QA matrix
also require the later publication/dependency work; this stage does not claim
the entire SEO brief is implemented.

### Development website content management

All routes below use `StaffTokenGuard`. Development uses
`DEV_STAFF_AUTH_ENABLED=true`, `X-Dev-Staff-Token`, `X-CSRF-Token` and an
allowed `Origin`; production uses the Postman credentials described above.
Production editorial media upload requires `PROD_CATALOGUE_PUBLISH_ENABLED=true`.
Saves update
the public data directly when a translation has `published: true`; no separate
publication call is required. Unpublished translations stay out of public
responses. Existing product import/media/publication endpoints remain unchanged.

| Operation | Endpoint |
| --- | --- |
| Upload, process and approve editorial/boutique images | `POST /api/admin/website/media` |
| Read/upsert a page by its stable key | `GET / PUT /api/admin/website/content/:key` |
| Read/upsert Sofia or Nessebar store details | `GET / PUT /api/admin/website/stores/:code` |
| Read/upsert both language versions of a policy | `GET / PUT /api/admin/website/policies/:kind/:version` |
| Read/update public contacts, cookie configuration or coordinator email | `GET / PATCH /api/admin/website/settings` |

Every write needs a UUID `request_id`. A matching actor/resource/request/payload
replays the original result; a changed payload under that request ID returns
409. Use a new request ID for edits. Writes are atomic and enqueue the existing
cache-invalidation outbox intent; delivery requires a configured handler.
Editorial media is separately stored from product media and requires the
`20261110140000_add_website_editorial_media` migration. Do not apply migrations
outside the normal reviewed deployment process.

Editorial upload is multipart form data, gated by staff authentication and
`DEV_CATALOGUE_PUBLISH_ENABLED=true` outside production or
`PROD_CATALOGUE_PUBLISH_ENABLED=true` in production. Add a text part
named `metadata` containing `{"request_id":"<UUID>","images":[...]}` and one
file part named `image_<client_key>` per image. Each image entry has
`client_key`, localized `alt_bg`/`alt_en`, and `processed_with_ai`. Upload
between one and five single-frame JPEG/PNG/WebP images, each at most 10 MiB.
Website images, including archival originals, have no 1600-pixel minimum.
The API strips source metadata and generates aspect-preserving WebP variants
bounded by 200/400/800/1600 pixels, without enlargement or padding. For a
400 x 300 original, the 800 and 1600 slots remain 400 x 300; response width
and height report actual dimensions. This does not relax catalogue jewellery
image requirements. Invalid website images return `INVALID_IMAGE` with
`details.client_key` and `details.rule` identifying decoding, format,
multi-frame, dimension or processing failures. The API stores the original
privately, and returns an approved `media.id` plus BG/EN public variants.
Publishing the media makes the assets usable, but does not publish a page or
store; reference the returned UUID in a published content section or store.
Use a new request ID for new bytes/metadata. Approved records cannot be patched,
but S3 credentials with overwrite/delete access can still change stored objects.
An optional per-image boolean `on_model_illustrative` defaults to false;
set it to true for illustrative model composites. `processed_with_ai: true`
sets `ai_disclosure_required: true`, independently of the illustrative flag.
Existing approved assets cannot be patched: re-upload their original files
with a new `request_id` and the correct flags, then replace their references.

#### Editable HOME slider and product cards

An editable slider fragment for `special_data` is shown below (replace the
product UUIDs with published BG/EN products). This is **not** a complete HOME
PUT: retain `kind`, `section_keys`, both translations, all eight existing blocks
and all existing ContentLinks from a fresh admin GET. Use its `updated_at` and
a new request UUID. Move the entire keyed entries in both arrays to reorder;
remove an entry from both to remove a slide; reorder `product_ids` independently
to reorder each slide's cards. Nothing depends on there being two slides or
two products:

```json
{
  "hero_slides": {
    "bg": [
      {
        "key": "collection",
        "media_id": "a5949919-4673-42fc-a88e-27bf4605c19a",
        "heading": "Колекция",
        "text": "Открийте избраните бижута.",
        "cta": null,
        "product_ids": ["37836043-8ac9-4fe7-ace6-c2cb125e1472", "2828ae48-88f1-4c08-a874-80dea5824eb0"]
      },
      {
        "key": "rings",
        "media_id": "ebca9a0a-6ea5-4640-8791-8ce3cace9be0",
        "heading": "Пръстени",
        "text": "Намерете своя пръстен.",
        "cta": { "label": "Пръстени", "target": { "kind": "route", "route_id": "R003" } },
        "product_ids": []
      }
    ],
    "en": [
      {
        "key": "collection",
        "media_id": "a5949919-4673-42fc-a88e-27bf4605c19a",
        "heading": "Collection",
        "text": "Discover selected jewellery.",
        "cta": null,
        "product_ids": ["37836043-8ac9-4fe7-ace6-c2cb125e1472", "2828ae48-88f1-4c08-a874-80dea5824eb0"]
      },
      {
        "key": "rings",
        "media_id": "ebca9a0a-6ea5-4640-8791-8ce3cace9be0",
        "heading": "Rings",
        "text": "Find your ring.",
        "cta": { "label": "Rings", "target": { "kind": "route", "route_id": "R003" } },
        "product_ids": []
      }
    ]
  }
}
```

In Postman, **Replace HOME slider preserving current content** accepts
`homeSliderJson` as the localized `{bg:[...],en:[...]}` object, fetches current
HOME, and changes only `special_data.hero_slides` in a full-preservation PUT.
Set both arrays to `[]` to remove every slide. The sample copy is illustrative,
not approved website content; existing media disclosure flags remain unchanged.

#### Editorial upload examples
For example:

```json
{
  "client_key": "hero",
  "alt_bg": "<approved Bulgarian alt text>",
  "alt_en": "<approved English alt text>",
  "processed_with_ai": true,
  "on_model_illustrative": true
}
```

Examples of references:

```json
{"kind":"image","media_id":"<media UUID>","caption":null}
```

```json
{"kind":"link_cards","items":[{"label":"Rings","text":null,"target":{"kind":"route","route_id":"R003"},"media_id":"<media UUID>"}]}
```

```json
{"media_ids":["<media UUID>"]}
```

Upload example (select an actual image at `./hero.jpg`; do not commit staff
tokens):

```sh
curl --fail-with-body --request POST "$BASE_URL/api/admin/website/media" \
  --header "Origin: $FRONTEND_ORIGIN" \
  --header "X-Dev-Staff-Token: $DEV_STAFF_AUTH_TOKEN" \
  --header "X-CSRF-Token: $DEV_STAFF_CSRF_TOKEN" \
  --form 'metadata={"request_id":"<new UUID>","images":[{"client_key":"hero","alt_bg":"<approved Bulgarian alt text>","alt_en":"<approved English alt text>","processed_with_ai":false}]}' \
  --form 'image_hero=@./hero.jpg'
```

Use the returned `assets[0].id` as the UUID in the image examples above.
The response includes `media.bg` and `media.en` projections with URLs and the
localized alt text. The same UUID can be used in a store's `media_ids`.

For page/store creation, send `expected_updated_at: null`. For edits, GET first
and pass its `updated_at` as `expected_updated_at`; stale edits return 409.
PUT replaces the entire editable record, including both BG/EN translations and
the complete ordered link array. Omitted links are removed, not merged.
GET output includes read-only fields: do not send `id`, `updated_at`, or
`replayed` back in a PUT.
Website source-validation failures return safe `details` including `field`
and `cause_code`, plus `locale`/`route_id` when available. For example a missing
category target can identify `links[33]`, locale `bg`, route `R003`, cause
`LINK_TARGET_UNAVAILABLE`. Section errors identify the translation/section
index; no content bodies, tokens, database errors or stack traces are returned.

The Postman request **Preserve HOME and add catalogue links (optional hero
slides)** fetches current HOME immediately before writing, constructs only the
editable fields, preserves both translations/all source blocks/all existing
links, and appends any missing R003-R007/R002 category links. It uses the fresh
timestamp and a new UUID. Optional environment variables `heroMediaId1` and
`heroMediaId2` add two localized slides using existing hero copy; both must be
set together. Review the intended additions before executing it.

Homepage example (`PUT /api/admin/website/content/home`):

```json
{
  "request_id": "<new UUID>",
  "expected_updated_at": null,
  "type": "home",
  "parent_id": null,
  "author_id": null,
  "special_data": {
    "kind": "home",
    "section_keys": [
      "hero", "categories", "campaigns", "selected_products",
      "engagement_wedding", "knowledge", "services", "heritage",
      "stories", "consultation_stores", "footer"
    ]
  },
  "translations": [
    {
      "locale": "bg", "path": "/", "published": true,
      "title": "SSG", "intro": null,
      "seo_title": null, "seo_description": null, "sections": []
    },
    {
      "locale": "en", "path": "/en/", "published": true,
      "title": "SSG", "intro": null,
      "seo_title": null, "seo_description": null, "sections": []
    }
  ],
  "links": [
    {
      "slot": "selected_products", "sort_order": 1,
      "target": { "kind": "product", "id": "<published product UUID>" },
      "label_bg": null, "label_en": null
    }
  ]
}
```

Then `GET /api/home?locale=en` returns the selected product summaries in the
`selected_products` section's `products` array, including live prices/media.
It also projects HOME translation blocks into `hero.content_blocks`,
`consultation_stores.content_blocks`, and `categories.content_blocks`, as
described above. Static catalogue route targets R002-R007 resolve to their
localized registered URLs without needing a database-owned `PublicRoute`.
It does not automatically select every published product. Hero/category/etc.
content can be represented by links to published content records in those
slots. The existing HOME response keeps `content: null` and exposes linked
records/products/stores/links in each section. Only one HOME record is allowed.

Other page types use the same request envelope: `hub`, `selection`, `knowledge`,
`service`, `article`, `case_study`, `press`, `author`, `guide`, `faq`, `contact`.
`type` cannot be changed after creation. `special_data.kind` must match the
type; use the existing source contract:

| Type | Additional `special_data` keys |
| --- | --- |
| `hub`, `selection` | `selector_key` (nullable string) |
| `knowledge` | `topic_code`, `gemstone_codes`, `bg`, `en`; each language object has `name`, `heading`, `lead`, exactly two `detail_paragraphs` |
| `service` | `topic_code`, `scope_bg`, `scope_en`, `enquiry_topic` |
| `article`, `case_study` | `group: "stories" \| "media"`, `publisher` (required only for media), `event_at` (nullable year/month/date/timestamp), `sources` (URL array), `evidence_ref` (nullable private string) |
| `press` | `group: "stories" \| "media"`, `publisher` (required only for media), `event_at` (nullable year/month/date/timestamp), `sources` (nonempty URL array) |
| `author` | `verified_role_bg`, `verified_role_en` (nullable), `portrait_id` (nullable approved media UUID) |
| `guide` | `unit_codes` (string array) |
| `faq`, `contact` | No extra keys |

Translation `sections` accept the existing `text`, `image`, `link_cards`,
`data_table` and `faq` source JSON shapes validated by
[PublicContentService](apps/ssg-web-api/src/app/modules/public-content/public-content.service.ts).
For example: `{"kind":"text","heading":null,"text":"Confirmed plain text."}`.
Image sections reference existing approved assets:
`{"kind":"image","media_id":"<approved UUID>","caption":null}`.
No raw HTML or arbitrary/unverified media is accepted.
Content images are referenced by UUID, not uploaded through these JSON endpoints.

Link targets are exactly one of:
`{kind:"product",id}`, `{kind:"content",id}`, `{kind:"store",code}`,
`{kind:"route",route_id}`, `{kind:"external",url}`.
Related entities/media must already exist and internal link targets must
resolve publicly in both supplied locales. Parent/author references are checked;
hierarchy cycles, unavailable targets and duplicate slot/order pairs are rejected.
Create referenced pages first, then update the HOME record to link them.
Editorial records also require `show_on_home`/`home_order`, `is_featured`,
`is_pinned`/`pin_order`, and shared `topics` in `special_data`. HOME accepts at
most three unique positions (1–3); featured is globally unique; pin positions
are unique within each group. `related_products` accepts up to three distinct
published product links, and `related_articles` up to two distinct published
article links from either group. An article's ordered `translations[].sections` array
is the editable layout. Use `{"kind":"sources"}` and `{"kind":"about"}`
markers to place the existing shared source list and localized `about` ContentLink
in that order without duplicating their data. Runway content can retain two
image blocks, three text blocks, then its sources/About link without inventing
copy or linking products.
Use approved localized image captions/alt text, translation-specific SEO and
routes. Editorial URL paths use `/светът-на-ssg/...` in BG and
`/en/world-of-ssg/...` in EN; the indexes are `/светът-на-ssg` and
`/светът-на-ssg/всички` (EN `/en/world-of-ssg` and `/en/world-of-ssg/all`).
About links use `/за-ssg` and `/en/about-ssg`. These are internal routes, not
development redirects.
The migration retains the old Bulgarian route rows as `gone` and inserts new
current rows; it does not mutate immutable route identity or create redirects.

The editorial selection fields are explicit even when disabled:
`show_on_home: false`, `home_order: null`, `is_featured: false`,
`is_pinned: false`, `pin_order: null`, and `topics: []`. When pinned,
`pin_order` is a positive integer; otherwise it is null. When selected for
HOME, `home_order` is 1–3; otherwise it is null. The migration normalizes the
existing Press `source_date` to shared `event_at` and `source_url` to the
article `sources` array, so CMS edits must not send duplicate legacy fields.
Publication grouping is independent of the immutable internal content type:
change `special_data.group`, not `type` or `special_data.kind`. Include
`publisher` for media and omit it for stories. Group changes do not change
routes, HOME selections or explicitly selected related articles.
The `20261112143000_correct_existing_publication_groups` data migration corrects
the six existing SSG story/media records and selects Runway as the landing lead.
It preserves their internal types, IDs, HOME flags/order, sources, translations,
media and links. Empty databases are skipped with a notice; partially present
records or mismatched media IDs/keys abort the transaction for review.
The registered catalogue listing routes R002-R007 are static frontend destinations
and resolve directly; they do not represent database-published content records.
Route paths are locale-aware (`/en/...` for English), must be unoccupied,
and cannot be renamed through this endpoint: historical route identity is
immutable. Existing route ownership is never reassigned.

Store PUT uses `{request_id,expected_updated_at,public_data}`.
`public_data` requires `bg` and `en`, each with `name`, `address`,
`opening_hours` and `seasonal_note` (last two nullable), plus top-level nullable
`phone`, `email`, optional `emails` (up to five unique addresses; `email` remains
the backward-compatible primary address), `maps_url` and an approved-media
UUID array `media_ids`.
Only the existing `sofia`/`nessebar` codes are supported; no stock or sales are
created when editing a store. Public store responses include both `email`
(primary, for compatibility) and `emails` (always an array). For Nessebar,
the approved pair is `["nesebarg@ssg.bg","nesebarm@ssg.bg"]`; use the first as
the compatibility `email`. `/api/site-contacts` returns its own contact
`emails` and includes the localized store objects with their `emails` arrays.
To include Nessebar in `/api/site-contacts`, include `"nessebar"` in
`site_contacts.store_codes`.

Nessebar write fragment:

```json
{
  "email": "nesebarg@ssg.bg",
  "emails": ["nesebarg@ssg.bg", "nesebarm@ssg.bg"]
}
```

Policy PUT uses `{request_id,expected_current_version,translations}` with
exactly BG/EN entries `{locale,title,text,url}`. `url` is the absolute public
website URL, not the API URL; it must use the configured website origin,
the correct locale path (`/en/...` for English), and no query or fragment.
`expected_current_version` is null for initial
creation or the current version label for replacement. Saving makes both
translations published/current and retains older versions as non-current.
Policy text/identity is immutable even before publication: edits require a
new version label. Matching text on an existing version can be upserted.
When replacing the current cookies policy, an existing configured
`cookie_config.policy_version` is advanced atomically and the settings version
increases; both language policy versions are created together.
Public policy URLs (including HOME/FAQ links, cookie configuration and SEO
alternates) use `PUBLIC_SITE_ORIGIN` and the registered path for that policy
kind/locale. A stored historical HTTP(S) origin does not require changing
immutable policy text or accepted versions. The stored path must still match
the registered policy route; malformed URLs, credentials, query strings,
fragments and wrong kind/locale paths are rejected. New policy writes still
require the current configured origin.

Settings PATCH requires `{request_id,expected_version}` and at least one of
`site_contacts`, `cookie_config`, `coordinator_email` (nullable).
GET returns the current `version`; stale updates return 409.
It cannot change currency, purchasing allowlists, prices or `ready`, and
requires an existing `ShopSettings` row.
`site_contacts` contains nullable `phone`/`email`, optional `emails` (up to
five; the first must match `email` when both are supplied), `store_codes` and
`verified_links` (`label_bg`, `label_en`, `url`).
`cookie_config` contains `version`, `policy_version`, `necessary_enabled:true`,
`optional_categories`, `providers` and nullable `persistence_days`.
Each provider requires `id`, `category` (`analytics`/`marketing`), `name`,
`purpose_bg`, `purpose_en`. Save the matching published cookies policies before
configuring cookies. These writes do not invent consent choices or policy text.

### Catalogue draft editing, visibility and reviewed-media registration

#### Complete the set

The admin detail `draft.related_set_product_ids` is an ordered array of up to
five distinct jewellery product UUIDs. The owning product must be jewellery;
each target must exist and cannot be the owner. Links are directional, and
targets may be drafts or hidden. In `PATCH /api/admin/catalogue/:id/draft`,
omit the field to preserve the selection, send an ordered array to replace or
reorder it, or send `[]` to clear it. Saving only changes the draft; publish
the draft through `POST /api/admin/catalogue/:id/publish` to make it public.

`GET /api/products/:id?locale=bg|en` returns `complete_the_set`, an array in
the saved order containing the existing product-card shape: `id`, `name`,
`locale`, `url`, `primary_image`, and `commercial_result` (including
`display_price`, `primary_action`, fulfilment options and `can_submit_order`).
Other existing summary fields are also present. The selection is shared by
both locales; unpublished or hidden targets are excluded. Each piece keeps
its own price and purchase eligibility. `related_products` (Similar jewellery)
holds up to four products: explicit related links first, then other products
of exactly the same `jewellery_type` (also returned on the detail) that are
published with current BG and EN pages and a main image, in that type's
category order and then by ID, identical in both locales. Frontends should hide the section when the array is empty and use
the title „Допълнете комплекта“ / “Complete the set” above Similar jewellery.

The additive `20261127120000_add_revision_set_products` migration is required.
Existing products start with empty selections; no existing related links are
reinterpreted.

#### Model display price without inventory

Draft save and product import accept optional
`model_price: {"amount":"230.00","currency":"EUR"}`. Use a positive fixed-point
decimal with exactly two fractional digits; binary floating-point prices are
not accepted. Omit the field to retain the previous value, or send null to
clear it. The price belongs to the revision and becomes public only after
explicit publication. Existing models are not assigned inferred prices.

For a model without stock units, use `sales_mode: "enquiry_only"` and
`price_visibility: "visible"` (import: `requested_sales_mode` and
`requested_price_visibility`). Import never enables direct purchase for a
model without barcodes. Archived models remain hidden-price unless explicitly
changed; draft/publication archive-exit confirmation requirements still apply.
The public `commercial_result.display_price` uses the approved model EUR
price only when there are no stock records. It never substitutes for a
missing/sold/unavailable unit price and never enables quote, order, reservation
or payment eligibility. Hidden-price and archive catalogue behavior is unchanged.
Price sorting/filtering includes these enquiry-only models; fulfilment filters
still require real eligible units.

The fineness-applicability migration fixes commit-time matching against
namespaced dictionary values such as `material.platinum`. It preserves grades,
dictionary identities and existing products. Previously failed imports need
review and retry after deployment; they are not automatically committed.
Rows already marked `invalid` cannot be committed again: preflight only the
failed/uncreated models with new request IDs, review the new report, then
commit that new batch. Do not resubmit successfully committed models.

| Operation | Endpoint |
| --- | --- |
| Replace the editable draft without releasing it | `PATCH /api/admin/catalogue/:id/draft` |
| Read the current report of an actor-owned import batch | `GET /api/admin/catalogue/imports/:id` |
| Hide or restore a previously published product | `POST /api/admin/catalogue/:id/visibility` |
| Register already-processed image metadata | `POST /api/admin/catalogue/:id/media-releases` |

These use the same development staff/Origin/CSRF guard as catalogue reads.
Draft save requires `{request_id,expected_version,draft,confirm_archive_exit?}`:
`draft` is a full replacement using the admin detail draft fields, including
nullable values and empty arrays. It validates dictionaries/composition,
fulfilment, product-owned approved image selections, and restriction reasons.
It returns the complete `AdminProduct`, creating a draft from the released
revision when needed. Saving never changes live routes or publishes.
Archive exit requires explicit `confirm_archive_exit:true` plus a reviewed reason
and note; verification of a barcode alone is not archive-exit authority.

### Structured jewellery specifications

`PATCH /api/admin/catalogue/:id/draft` additionally accepts
`draft.specifications`. Specifications belong to the revision, not physical
stock units. The additive `20261111110000_add_jewellery_specifications`
migration adds nullable JSONB storage, published-revision immutability and
starter BG/EN dictionary entries. Deploy it through the reviewed migration flow.
No existing product, stock measurement or website content is backfilled.

- `weight_g` is the overall product weight, not a sum inferred from components.
  Each component can separately carry its own `weight_g`.
- `materials` and `stone_groups` are ordered, repeatable arrays. Each stone's
  type, weight, colour, grade, clarity and shape stay on the same object.
- `components` have unique stable `key`, `name_bg`, `name_en` and all the same
  piece-level fields (but no nested components). Use them for women's/men's
  bands, earrings or other set pieces.
- Missing scalar values become `null`, never zero. Decimal measurements are
  positive JSON strings: grams allow three decimal places, carats four.
  Null means unknown; no component weights or carats are automatically summed.
- `pearl_type_codes`, `finish_codes`, `construction_detail_codes` are repeatable
  dictionary references. Optional `construction_details_bg/en` hold additional
  localized plain text.
- Omit the whole `specifications` field to preserve it on an existing/cloned
  draft; send `null` to clear it. A supplied object replaces its entire structured
  specification, including components. Other legacy draft fields still use the
  existing full-replacement contract.
- Existing top-level legacy `materials`/`gemstone_codes` and composition states
  remain unchanged for backwards compatibility. Catalogue filters/facets use
  the union of legacy and structured material/stone codes.

Read dictionary choices with `GET /api/dictionaries?locale=bg` and `locale=en`.
Groups are `material`, `material_colour`, `gold_karat`, `fineness`, `gemstone`,
`stone_colour`, `stone_grade`, `stone_clarity`, `stone_shape`, `pearl_type`,
`finish`, `construction_detail`. Codes are case-sensitive; only active existing
codes are accepted, with `applies_to` checked where the parent material/stone
is known. The migration adds starter choices, not an exhaustive vocabulary.
The existing dictionary maintenance mechanism can add more choices.

The `20261117160000_add_black_material_colour` migration adds the active
`material_colour` code `black`, labelled `Черно` / `Black`. Black gold remains
`material_code: "gold"` with `colour_code: "black"` in
`specifications.materials` or `specifications.components[].materials`.
Use the item's actual fineness and karat codes (for example `gold_585` and `14`
only for a 585/14-karat item); colour never changes or infers metal purity.

Catalogue imports also accept optional `data.products[].specifications`, using
the same shape and active/applicable dictionary validation as draft saving.
Import preflight reports invalid codes, and commitment revalidates them before
persisting the structured revision snapshot. Omission preserves an existing
draft/current revision's specifications; `null` clears them. Public responses
expose localized `{code,label}` objects, including `materials[].colour` and
`components[].materials[].colour`; the legacy top-level materials contract
does not gain a colour field.

Complete draft-save example (replace the product URL, `expected_version` and
request UUID with current values). For an existing draft, copy its current
fields, image UUIDs and fulfilment configuration instead of replacing them
with the empty selections below. This example saves an incomplete enquiry-only
draft; attaching approved product media and explicit publication remain separate:

```json
{
  "request_id": "c1ff9866-c746-49f1-933a-25c3a251cf34",
  "expected_version": 1,
  "draft": {
    "product_type": "jewellery",
    "jewellery_type": "ring",
    "name_bg": "Комплект брачни халки",
    "name_en": "Wedding band set",
    "description_bg": "Описание на комплекта.",
    "description_en": "Description of the set.",
    "materials_state": "unknown",
    "materials": [],
    "gemstones_state": "unknown",
    "gemstone_codes": [],
    "sales_mode": "enquiry_only",
    "price_visibility": "hidden",
    "fulfilment_methods": [],
    "delivery_scope": null,
    "delivery_locality_ids": [],
    "pickup_location_codes": [],
    "media_release_id": null,
    "image_ids": [],
    "change_reason_code": null,
    "change_reason_note": null,
    "specifications": {
      "weight_g": "10.250",
      "materials": [],
      "stone_groups": [],
      "pearl_type_codes": [],
      "finish_codes": [],
      "construction_detail_codes": [],
      "components": [
        {
          "key": "womens_band",
          "name_bg": "Дамска халка",
          "name_en": "Women's band",
          "weight_g": "4.125",
          "materials": [
            { "material_code": "gold", "colour_code": "white", "gold_karat_code": "18", "fineness_code": "gold_750" },
            { "material_code": "gold", "colour_code": "rose", "gold_karat_code": "18", "fineness_code": "gold_750" }
          ],
          "stone_groups": [
            { "stone_code": "diamond", "carat_weight": "0.2500", "colour_code": "colourless", "grade_code": "G", "clarity_code": "VS1", "shape_code": "round" },
            { "stone_code": "sapphire", "carat_weight": null, "colour_code": "blue", "grade_code": null, "clarity_code": null, "shape_code": "oval" }
          ],
          "pearl_type_codes": [],
          "finish_codes": ["polished"],
          "construction_detail_codes": ["solid"],
          "construction_details_bg": "Двуцветна халка.",
          "construction_details_en": "Two-tone band."
        },
        {
          "key": "mens_band",
          "name_bg": "Мъжка халка",
          "name_en": "Men's band",
          "weight_g": null,
          "materials": [
            { "material_code": "gold", "colour_code": "white", "gold_karat_code": "18", "fineness_code": "gold_750" }
          ],
          "stone_groups": [],
          "pearl_type_codes": [],
          "finish_codes": ["brushed"],
          "construction_detail_codes": [],
          "construction_details_bg": null,
          "construction_details_en": null
        }
      ]
    }
  }
}
```

For pearl jewellery, for example set `pearl_type_codes:["akoya"]` on the product
or the relevant component. Measurements and all other fields may remain unknown.
The Postman draft-save request also accepts this full contract in `draftJson`.

Public product detail, catalogue, product-batch, related-product and HOME slider
product summaries include localized `specifications`. Dictionary references
project to `{code,label}` objects (`material`, `colour`, `fineness`, `gold_karat`,
`stone`, `grade`, `clarity`, `shape`); components return localized `name`.
Measurements remain decimal strings/null; `construction_details` is localized.
Old products return `specifications:null`. Saving drafts never changes these
public responses until the normal publish endpoint succeeds.

Catalogue and search accept a URL-encoded JSON `specification_filter`. For
example, the following catalogue filter requires **one diamond group** with
VS1 clarity and 0.1-0.5 carats on the women's band; it cannot combine the type
from one group with the clarity/weight of another:

```sh
curl --get "$BASE_URL/api/catalog" \
  --data-urlencode 'locale=en' \
  --data-urlencode 'specification_filter={"component_key":"womens_band","stone":{"stone_code":"diamond","clarity_code":"VS1","carat_min":"0.1","carat_max":"0.5"}}'
```

Supported filter fields: `weight_g_min/max` (overall product weight only),
`component_key`, `material` (any material-entry code fields), `stone` (any
stone-group fields plus `carat_min/max`), `pearl_type_codes`, `finish_codes`,
`construction_detail_codes`. Min/max are inclusive and unknown measurements
do not match a range. Material constraints match one material entry; stone
constraints match one group. When both are supplied they must match the same
piece. Arrays use OR within the field and AND across fields.
Existing `material_codes`/`gemstone_codes` still match any component and appear
in catalogue facets alongside the new specification dictionary groups.

`GET /api/search?locale=en&q=...` also matches localized specification labels,
codes, component names, measurements and construction text. Supply the same
`specification_filter` to constrain its product results; content results remain
independent. Empty search queries retain their existing empty-result behavior.

Visibility body: `{request_id,expected_version,publication_status,reason,note}`.
The requested status is `hidden` or `published`, never `draft`.
Restoration requires an existing released current revision, valid current routes
and publication-ready media. Visibility writes require
`DEV_CATALOGUE_PUBLISH_ENABLED=true` outside production or
`PROD_CATALOGUE_PUBLISH_ENABLED=true` in production. In production, restoration
verifies the selected S3 derivatives before making the product visible; hiding
does not depend on S3 availability.
Hiding preserves editorial data and URL history while excluding the product
from public reads. It is not deletion or a draft publication operation.

Media registration body: `{request_id,version,receipt_sha256,images}`.
Version is `v` plus a positive integer; the receipt is 64 lowercase hex characters.
Each image requires `logical_image_id`, `role`, `original_relative_path`,
`alt_bg`, `alt_en`, `processed_with_ai`, `on_model_illustrative`, and exactly
four square 200/400/800/1600 WebP/sRGB `derivatives` with object key, dimensions,
byte count and SHA-256. Legacy registration paths are
`SSG-ID_org/IMAGE_ID.jpg` and `products/SSG-ID/vN/IMAGE_ID-SIZE.webp`;
the multipart upload endpoint retains its product UUID/release UUID paths.
Both formats use the existing public media projection.
Success returns `{release_id,approved,assets:[{id,logical_image_id}]}` (201 first,
200 replay). Registration does not attach the release: select its release/asset
IDs in draft save, then publish explicitly.

**Registration approval is development metadata-only**, behind
`DEV_CATALOGUE_PUBLISH_ENABLED`. Reviewer attribution and the supplied receipt
hash are stored, but no receipt artifact/signature or storage bytes are verified;
the audit explicitly records that limitation. It does not establish authentic
human review or production-ready storage. Prefer multipart upload when the
backend should actually process and upload image files.
Matching write retries return original results; changed payloads and stale
versions conflict. Unknown body/query properties are rejected.

### Admin catalogue draft reads

`GET /api/admin/catalogue` lists catalogue products with optional `q` (SSG ID,
product UUID, numeric public URL ID or BG/EN draft/current title),
`publication_status` (`draft`, `published`, `hidden`), `page` (default 1) and
`page_size` (default 24, maximum 100). Paging is stable; names come from the draft
when one exists, otherwise the current published revision.

`GET /api/admin/catalogue/:id` returns the allowlisted `AdminProduct` contract:
the optional draft and its actual revision UUID, current published revision
UUID, slug previews, verified units, distinct committed/claimed but unpromoted
staged-unit count and actionable draft validation errors. Unknown UUIDs return
404; unsupported queries return 400. These GETs never create drafts, promote
units, approve media or publish products. Read-time media checks inspect stored
metadata; they do not replace byte verification at publication.

`slug_preview.bg` and `slug_preview.en` are the proposed full relative product
paths, using the draft title when present and otherwise the published title.
Each ends in the product's unchanged, case-preserved `ssg_id`. Catalogue and
product detail responses return the current absolute URLs. After the route
migration, `GET /api/products/resolve` returns a 301 and the current canonical
URL for previously published numeric paths and older title paths. The frontend
must use that location for its own permanent redirect.

Both endpoints require the configured development staff tokens and a live enabled staff Principal
and return `Cache-Control: private, no-store`. Public product endpoints continue
to exclude drafts. No public origin/CDN configuration is needed to read drafts.
The Postman collection includes an **Admin catalogue** folder: run **List draft
products**, copy an item UUID into `productId`, then run **Read admin product
and draft**.

For local development, the opt-in staff adapter uses the existing configured
Origin and `X-Dev-Staff-Token`/`X-CSRF-Token` headers. The same token pair authorizes
all catalogue administration and import endpoints, including publication; no
per-operation database permission grants are required. The fixed development
Principal is created automatically for audit attribution with no permissions
granted. Existing permission arrays are left untouched and ignored by these
endpoints. Disabled or non-staff Principals are still rejected on every request.
`DEV_STAFF_AUTH_ENABLED=true` is required for the development adapter.
Production uses the separately configured Postman staff credentials above.

### Explicit catalogue publication

`POST /api/admin/catalogue/:id/publish` explicitly publishes the exact current
draft. Import/commit never publishes automatically. Enable it with
`DEV_CATALOGUE_PUBLISH_ENABLED=true` outside production or
`PROD_CATALOGUE_PUBLISH_ENABLED=true` in production. Development publication
checks metadata only. Production publication reads and decodes each selected
S3 WebP derivative, checking its length, dimensions and SHA-256 against the
draft metadata before committing the exact verified revision.

The SSG product-path migration changes existing routes before the new release
is activated. Pause catalogue publication during deployment and verify the
release afterwards: rolling the application back does not reverse migrations,
and older code can publish numeric routes again. The migration stops on missing
published route data or route conflicts rather than discarding history. It does
not invalidate frontend caches; refresh cached product URLs and sitemap data
after deployment.

The endpoint uses the configured staff authentication and CSRF checks.

First call `GET /api/admin/catalogue/:id`. Use its current `version` and
`draft_revision_id`, not guessed values:

```http
POST /api/admin/catalogue/<product UUID>/publish
Content-Type: application/json
Origin: <configured frontend origin>
X-Dev-Staff-Token: <development staff token>
X-CSRF-Token: <development staff CSRF token>
```

```json
{
  "request_id": "55555555-5555-4555-8555-555555555555",
  "expected_version": 2,
  "revision_id": "22222222-2222-4222-8222-222222222222"
}
```

Success returns HTTP 200 with the complete `AdminProduct`, incremented
`version`, `publication_status: "published"`, consumed `draft: null` /
`draft_revision_id: null` and the selected `published_revision_id`.
The original same-key/same-payload result replays even after the version has
changed; changed payload under the same key returns 409. Foreign, missing,
superseded or stale draft selections return 409. Unknown body/query fields
are rejected.

Both translations, applicable dictionary/composition/fulfilment fields and
change reasons must pass validation. An approved product-owned `MediaRelease`
and its selected approved images must already be attached to the draft, with
one main image first, four valid WebP derivative metadata entries and BG/EN
alt text. Metadata paths are checked using the same public projection as
product reads; **the metadata-only development flag is not evidence that the
files exist or are approved by a human**. Missing media returns 409
`MEDIA_NOT_READY`. Attach real files to an existing draft using the multipart
endpoint below, then publish separately. The backend measures file sizes/hashes.

No verified stock is needed for an enquiry-only, hidden-price catalogue
product. Purchase eligibility still uses live verified units and shop settings,
never staged import rows. Selected-locality delivery remains unavailable.
Exiting a currently published archive requires `confirm_archive_exit: true`
plus the reviewed draft change reason and nonblank note.

Publication atomically freezes the draft, supersedes the prior revision,
switches the current pointer, creates BG/EN canonical routes, appends an audit
record and queues a durable `cache_invalidate` intent. Changed title slugs
redirect old paths directly to the owner's current path; unchanged slugs do
not change routes. Historical paths cannot be reused, including when reverting
to a former title slug, under the current route immutability rules; this fails
with 409 rather than bypassing those rules. Unknown legacy first-publication
dates remain unknown; unchanged localized content retains its modification
date. Any failure rolls the entire publication back.

Public catalogue/detail/batch/search responses send `Cache-Control: no-store`,
so the FE sees committed state without relying on an external cache worker.
No cache-invalidation consumer is introduced: those outbox jobs remain pending
with the worker off or fail explicitly with the existing
`JOB_HANDLER_UNAVAILABLE` behavior if enabled without a handler.
Configure `PUBLIC_SITE_ORIGIN` and `MEDIA_CDN_BASE_URL` before publishing.
No schema migration is required.

### New-product catalogue import

#### Multipart media attachment

`POST /api/admin/catalogue/:id/media` accepts actual image files, separately
from product import. It requires staff authentication and
`DEV_CATALOGUE_PUBLISH_ENABLED=true` outside production or
`PROD_CATALOGUE_PUBLISH_ENABLED=true` in production.
Configure `AWS_S3_ACCESS_KEY_ID`, `AWS_S3_SECRET_ACCESS_KEY`, and
`AWS_S3_BUCKET_URL` (HTTPS S3 bucket URL, not a CDN URL or path prefix).
The S3 region is `eu-central-1`. `MEDIA_CDN_BASE_URL` is the public derivative
base URL; configure its storage access policy outside this application.
Credentials need scoped PutObject/DeleteObject access to the product and
website media prefixes, plus GetObject for derivative verification. Originals
under `private/products/` and `private/website/` must not be publicly readable;
only `products/` and `website/` derivatives should be readable through your CDN.
Use the production bucket and HTTPS CDN URL in production; object keys use
release-specific UUID paths without a `prod/` prefix. The API does not change
bucket ACLs, policies or CORS. Uploads use conditional writes, but credentials
capable of unconditional overwrite or deletion can still change existing objects;
the user has accepted this risk. Verification is point-in-time, not a guarantee
of future object integrity or CDN delivery.

Multipart field `metadata` contains JSON:

```json
{
  "request_id": "6d5d640b-0670-4343-8300-2c73511a3b55",
  "expected_version": 1,
  "images": [
    {
      "client_key": "front",
      "role": "main",
      "sort_order": 1,
      "alt_bg": "Предна страна на брошката",
      "alt_en": "Front of the brooch",
      "processed_with_ai": false,
      "on_model_illustrative": false
    }
  ]
}
```

For that metadata, the matching binary part must be named `image_front`.
Use one `image_<client_key>` field per image, not filenames or parallel array
positions. Do not send product ID, source URLs, derivative metadata or approval
status inside the JSON; the product UUID is in the URL. Reject unknown fields.

```bash
curl -X POST 'http://localhost:3001/api/admin/catalogue/<product UUID>/media' \
  -H 'Origin: http://localhost:3000' \
  -H 'X-Dev-Staff-Token: <staff token>' \
  -H 'X-CSRF-Token: <CSRF token>' \
  -F 'metadata=<paste the JSON above>' \
  -F 'image_front=@/absolute/path/to/brooch.jpg'
```

Do not manually set Content-Type: the multipart client supplies the boundary.
Accepts 1..5 JPEG/PNG/WebP files, up to 10 MiB each, one metadata field up to
64 KiB; decoded images are limited to 40 million pixels and one frame. The
longest source side must be at least 1600px. The backend auto-orients, strips
derivative EXIF metadata, flattens transparency onto white, and generates
square 200/400/800/1600 sRGB WebP variants using white padding without upscaling
the image content. It measures generated bytes/hashes and uploads to
release-specific server-selected keys. Original bytes are stored under the
private prefix.

Returns HTTP 200 `AdminProduct` with incremented version and its draft UUID.
Existing images are preserved in a new release; new sort orders
must follow existing ones. Exactly one main image remains first at order 1.
At most 50 images may be selected in total. If no draft exists, it clones the
current revision including translations/composition/fulfilment into a draft.
The live pointer/status stay unchanged; publish the returned draft separately.
Matching retries (same metadata and file bytes) return the stored result without
re-upload; changed payload is 409. Concurrent/stale version changes cannot
attach to the wrong revision. A per-process processing slot bounds memory;
busy processing returns 503 and can be retried.

Uploads precede the database transaction. Known rolled-back uploads are
cleaned up; cleanup/dependency ambiguity is explicitly logged for reconciliation
and never deletes files referenced by a committed release. Crashes can leave
orphans: provision periodic S3 reconciliation/lifecycle management separately.
Staff upload approves the media record; no separate human-review workflow is
implemented.
S3 failures log only bounded error identifiers, HTTP status, network error code
and configured region, never the raw AWS exception, credentials or request.
For upload failures, check the code: `AccessDenied` indicates IAM/bucket policy
or KMS permissions; `InvalidAccessKeyId`/`SignatureDoesNotMatch` indicates
credentials/signing; `NoSuchBucket` indicates the bucket; `PermanentRedirect`
or `AuthorizationHeaderMalformed` may indicate a region mismatch.
No migration is required. Previously staged image imports remain committable,
but new import JSON rejects the `images` field.

Use [the full local media upload example](apps/ssg-web-api/postman/local-media-import.example.json)
with `POST /api/admin/catalogue/imports`, then commit the returned batch/SSG ID,
read the created admin product, attach actual files with the multipart endpoint,
then publish its returned version/draft UUID. Use a new request UUID for a new import.
The expanded example also includes two synthetic unit barcodes, gold/silver
composition and one legacy reference with a historical EUR price.
The fixture omits fineness codes because the current database fineness trigger
uses a different applicability format from the seeded dictionary; that existing
schema issue is not changed by media upload.
Multiple legacy IDs for one product require a separate equivalence review and are
rejected by import preflight. Units remain
unverified (`stock_status: null`, no current prices or verification dates)
and staged, not live purchasable inventory. Historical prices are not current
sale prices. Use only in a local test database; replace fixture barcodes and
legacy IDs for another import to avoid ownership conflicts.

`POST /api/admin/catalogue/imports` now accepts nested products without
client-supplied `ssg_id` values:

```json
{
  "request_id": "33333333-3333-4333-8333-333333333333",
  "data": {
    "products": [
      {
        "product_type": "jewellery",
        "jewellery_type": "brooch",
        "name_bg": "Example brooch BG",
        "name_en": "Example brooch",
        "description_bg": "Synthetic draft description BG.",
        "description_en": "Synthetic draft description.",
        "materials_state": "unknown",
        "gemstones_state": "unknown",
        "gemstone_codes": [],
        "requested_sales_mode": "enquiry_only",
        "requested_price_visibility": "hidden",
        "fulfilment_methods": [],
        "delivery_locality_ids": [],
        "pickup_location_codes": [],
        "change_reason_code": "data_check",
        "units": [],
        "materials": [],
        "legacy_links": []
      }
    ]
  }
}
```

Keep `units`, `materials` and `legacy_links` inside each product, even when empty. Their row
fields are unchanged except that `ssg_id` is removed. The previous five-sheet
request shape and explicit SSG IDs are rejected by request validation.
This corrected POST contract creates new-product drafts, not updates selected
by an existing SSG ID. Existing products/identifiers are not renamed, and
previously staged five-sheet batches can still be committed.

Preflight allocates cryptographically random uppercase hexadecimal identifiers
such as `SSG-A7F29C4E` (eight characters after the prefix), checking existing
products and staged imports and retrying collisions. IDs are durably staged,
not catalogue products yet. `products` in the response follows input order so
each generated ID can be matched to its source product. Repeating the same
actor/request ID and normalized payload returns the same batch and IDs;
changing the payload under that request ID returns 409. A new request ID
allocates new IDs and is not a retry.

Commit using the returned batch and IDs:

```json
{
  "request_id": "44444444-4444-4444-8444-444444444444",
  "ssg_ids": ["SSG-A7F29C4E"],
  "expected_product_versions": [
    { "ssg_id": "SSG-A7F29C4E", "version": null }
  ]
}
```

Send this to `POST /api/admin/catalogue/imports/<returned batch_id>/commit`;
the example ID is illustrative, not reusable. Commit continues accepting
legacy numeric SSG IDs for already staged batches. Preflight remains limited
to 1000 products, 10000 rows per related collection across the batch and
10 MB; commit accepts up to 50 products. Validation reports retain sheet/row
coordinates after flattening related arrays in product input order.
Omit `images` from new imports. Attach files through the separate multipart
endpoint; missing media still blocks publication.
No database migration is needed.

### Verified inventory and restricted stock facts

| Operation | Endpoint |
| --- | --- |
| Promote a committed import barcode into a verified physical unit | `POST /api/admin/catalogue/staged-units/promote` |
| Replace verified price/measurement facts only | `PATCH /api/admin/stock/:stock_item_id/details` |
| Record documented physical absence | `POST /internal/stock/:stock_item_id/physical-absence` |
| Record a documented actual store sale | `POST /internal/stock/:stock_item_id/store-sale` |

Admin operations use the configured opt-in staff authentication. Promotion
requires a committed batch row containing the genuine barcode,
matching `BarcodeIdentity` ownership and no existing operational `StockItem`.
It never overwrites existing stock, exits archive mode or publishes a product.
Original staging payloads remain immutable; admin staged counts are derived from
whether each claimed barcode now has a verified unit.

Promotion body (synthetic shape; replace all identifiers and facts with verified
data before use):

```json
{
  "request_id": "<stable request UUID>",
  "batch_id": "<committed import UUID>",
  "ssg_id": "<returned SSG ID>",
  "barcode": "<genuine imported barcode>",
  "location_code": "sofia",
  "stock_status": "available",
  "price": null,
  "currency": null,
  "weight_g": null,
  "stone_weight_ct": null,
  "dimensions_mm": null,
  "verified_at": "<actual verification ISO timestamp>",
  "source_ref": "<verification evidence reference>",
  "transfer_to": null,
  "reservation_reference": null,
  "sale": null
}
```

All keys above are required, including nullable keys. Price/currency must both
be null or a positive decimal string and ISO currency code. Measurements must
be positive decimal strings; dimensions accept only `length`, `width`, `height`,
`inner_diameter`, `circumference`. Embedded gemstone weight is not accepted as
`stone_weight_ct` for jewellery. Verification/sale timestamps cannot be future.
`reserved` requires `reservation_reference`; `in_transit` requires a different
`transfer_to` store; other statuses forbid those respective fields.
`sold` requires `sale` with `channel`, nullable `store_location`, `document_ref`,
`sold_at`, positive `amount`, `currency` and nullable `seller_provenance`.
Store sales require a store; historical online sales use a null store.
Promotion returns `stock_item_id`, `product_id`, `barcode`, `status`, `replayed`;
first creation is 201 and matching replay is 200.

Unit details uses `request_id`, `expected_version`, all nullable price/fact
fields shown above, `verified_at`, `source_ref`, `reason` and `note`.
It cannot change barcode, product, status, location, reservation or sale history.
Its response is `{stock_item_id, version, price, facts}`. Existing quote/order
snapshots and actual sale amounts remain unchanged.

The `/internal/stock` routes use the same `StaffTokenGuard` as import, commit,
promotion and publication. In development, enable `DEV_STAFF_AUTH_ENABLED` and
send `X-Dev-Staff-Token`, `X-CSRF-Token` and an allowed `Origin`. In production,
enable `PROD_STAFF_AUTH_ENABLED`, configure its enabled staff principal and send
`X-Prod-Staff-Token` and `X-CSRF-Token`; `Origin` may be omitted, but must be
allowed if provided. The authenticated staff principal is recorded as the actor;
no separate `stock_fact_write` grant is needed for these HTTP routes. The former `DEV_STOCK_FACT_AUTH_*`,
`DEV_STOCK_FACT_CSRF_TOKEN`, `DEV_STOCK_FACT_PRINCIPAL_ID` and
`X-Dev-Stock-Token` are no longer used.
`STOCK_FACT_SOURCE_CODE` is optional for staff and defaults to `dev-staff-stock`
outside production and `prod-staff-stock` in production. Keep the chosen
source identifier stable to preserve source-event deduplication.
Non-HTTP service callers still require an enabled service principal with
`stock_fact_write` and a configured source identifier.
Keep these internal routes restricted by deployment networking.

Absence body: `{request_id, expected_version, source_event_id, evidence_ref,
reason, note}`. Sale body: `{request_id, expected_version, source_event_id,
store_code, document_ref, sold_at, amount, currency, seller_provenance?}`.
Both return `{stock_item_id, version, status, fact_event_id, replayed}`.
Actor request keys and trusted source events are independently deduplicated;
changed facts under the same key conflict. A genuine sale with an old observed
version is reconciled against current stock rather than discarded; contradictory
sale evidence returns 409.

Stock facts update affected checks/order attention in the same transaction,
retain acceptance history and suppress unsafe unleased acceptance notifications.
In-flight notifications retain the existing final stock recheck and uncertain
delivery reconciliation behavior. Absence blocks unsold stock; it never records
a sale. All actual units sold triggers commercial-only autoarchive, preserving
visibility, routes, original dates, media, text and any separate editorial draft.
No-current products remain unpublished. Product versions increase on factual
writes; public lastmod and invalidation change only for changed public output.
No automatic transfer/release or general stock lifecycle UI is added.

The non-destructive
`20261107114000_allow_incomplete_drafts_and_hidden_revisions` migration permits
incomplete jewellery drafts and commercial replacement of a hidden current
revision. It replaces the immediate single-draft index with an equivalent
deferred exclusion constraint: a commercial revision can assemble its children
within the transaction while a separate editorial draft is retained, but only
one draft may exist at commit. Released jewellery still requires a valid type and complete approved
media/translations. Deferred pointer/revision checks validate the final row state,
not intermediate snapshots while a commercial revision is assembled.
Only `publicModifiedAt` may change on a current public translation; published
text, identity, original dates and evidence remain immutable.
Apply the migration on deployment; it was verified only on
an isolated database, not on your configured local or Lightsail database.

### Development outbox worker

The worker is disabled by default. To run private local capture (no external
email), set `OUTBOX_WORKER_ENABLED=true` and `OUTBOX_CAPTURE_DIRECTORY` to an
absolute directory outside the repository and public/media roots. Existing
directories must be private (owner-only permissions). Capture files contain
personal data and must never be committed or served publicly.

Run `npx nx serve ssg-web-api` to start the worker with the application.
`OUTBOX_POLL_INTERVAL_MS`, `OUTBOX_LEASE_MS`, `OUTBOX_MAX_ATTEMPTS`,
`OUTBOX_RETRY_BASE_MS` and `OUTBOX_RETRY_MAX_MS` configure polling, leases and
bounded exponential backoff; defaults are in the application's `.env.example`.
Shutdown waits for the current iteration.

Currently, `inquiry_received` (`inquiry-v1`), `customer_payment_received`
(`payment-v1`) and `customer_order_confirmed` (`acceptance-v1`) render escaped
BG/EN HTML and plain text from stored inquiry/order/payment/acceptance snapshots.
Staff enquiry mail uses one localized responsive template and matching plain
text, with a Sofia-local received time, validated customer `Reply-To`, localized
`MAIL_FROM` display name, approved snapshotted context media/codes, and trusted
frontend links. It does not send customer emails. Development SMTP sends to the
enquiry's configured staff recipient and BCCs `MAIL_TO`; local/test SMTP and
private capture remain restricted to `MAIL_TO`. Production sends only to the
configured staff recipient. Enquiry
subject selection uses the stored canonical topic and selected product context;
the original source page remains separate.
Customer notifications only use the original order email and locale. Payment
copy does not promise acceptance; acceptance lists the exact accepted and
not-accepted subsets and subtotal, with financial clarification for partial
acceptance. Before an unsent acceptance notification, current accepted-unit
reservation conflicts suppress the message and flag `accepted_stock_conflict`
on the order. Already captured mail is reconciled before this check; sent
evidence is never retracted. A later stock fact can still race the external
capture after the final check. Atomic private capture uses the message UUID as
its idempotency key and reconciles existing captures after interrupted
attempts. `sent` means accepted by local capture, not externally delivered.

Other job kinds require registered domain handlers; until wired they fail
with `JOB_HANDLER_UNAVAILABLE`, never successful no-op dispatch. Handlers
must use immutable snapshots and idempotent processing. Email handlers must
reconcile uncertain provider acceptance before retrying; do not register a
network sender without that guarantee. No production adapter is installed,
and enabling this development worker in production is rejected.

Monitor `OutboxMessage.status/lastError/attempts` and `DeliveryAttempt` plus
the sanitized worker logs. Exhausted failures require operational review;
an expired in-flight lease remains recoverable, including the final attempt.
Failures never release inventory or change order/payment facts; an unsafe
acceptance notification only appends audited operational attention.

The stock-sale trigger correction migration fixes row-field selection when the
shared trigger runs on `StockItem` versus `StockSale`; it does not alter stock
data or remove indexes. The initial migration includes SQL-only foreign-key
indexes absent from Prisma's model metadata. Review generated migration diffs
and preserve these indexes rather than applying automatic `DROP INDEX` output.

<a alt="Nx logo" href="https://nx.dev" target="_blank" rel="noreferrer"><img src="https://raw.githubusercontent.com/nrwl/nx/master/images/nx-logo.png" width="45"></a>

✨ Your new, shiny [Nx workspace](https://nx.dev) is ready ✨.

[Learn more about this workspace setup and its capabilities](https://nx.dev/getting-started/intro#learn-nx?utm_source=nx_project&amp;utm_medium=readme&amp;utm_campaign=nx_projects) or run `npx nx graph` to visually explore what was created. Now, let's get you up to speed!

## Run tasks

To run tasks with Nx use:

```sh
npx nx <target> <project-name>
```

For example:

```sh
npx nx build myproject
```

These targets are either [inferred automatically](https://nx.dev/concepts/inferred-tasks?utm_source=nx_project&utm_medium=readme&utm_campaign=nx_projects) or defined in the `project.json` or `package.json` files.

[More about running tasks in the docs &raquo;](https://nx.dev/features/run-tasks?utm_source=nx_project&utm_medium=readme&utm_campaign=nx_projects)

## Add new projects

While you could add new projects to your workspace manually, you might want to leverage [Nx plugins](https://nx.dev/concepts/nx-plugins?utm_source=nx_project&utm_medium=readme&utm_campaign=nx_projects) and their [code generation](https://nx.dev/features/generate-code?utm_source=nx_project&utm_medium=readme&utm_campaign=nx_projects) feature.

To install a new plugin you can use the `nx add` command. Here's an example of adding the React plugin:
```sh
npx nx add @nx/react
```

Use the plugin's generator to create new projects. For example, to create a new React app or library:

```sh
# Generate an app
npx nx g @nx/react:app demo

# Generate a library
npx nx g @nx/react:lib some-lib
```

You can use `npx nx list` to get a list of installed plugins. Then, run `npx nx list <plugin-name>` to learn about more specific capabilities of a particular plugin. Alternatively, [install Nx Console](https://nx.dev/getting-started/editor-setup?utm_source=nx_project&utm_medium=readme&utm_campaign=nx_projects) to browse plugins and generators in your IDE.

[Learn more about Nx plugins &raquo;](https://nx.dev/concepts/nx-plugins?utm_source=nx_project&utm_medium=readme&utm_campaign=nx_projects) | [Browse the plugin registry &raquo;](https://nx.dev/plugin-registry?utm_source=nx_project&utm_medium=readme&utm_campaign=nx_projects)

## Set up CI!

### Step 1

To connect to Nx Cloud, run the following command:

```sh
npx nx connect
```

Connecting to Nx Cloud ensures a [fast and scalable CI](https://nx.dev/ci/intro/why-nx-cloud?utm_source=nx_project&utm_medium=readme&utm_campaign=nx_projects) pipeline. It includes features such as:

- [Remote caching](https://nx.dev/ci/features/remote-cache?utm_source=nx_project&utm_medium=readme&utm_campaign=nx_projects)
- [Task distribution across multiple machines](https://nx.dev/ci/features/distribute-task-execution?utm_source=nx_project&utm_medium=readme&utm_campaign=nx_projects)
- [Automated e2e test splitting](https://nx.dev/ci/features/split-e2e-tasks?utm_source=nx_project&utm_medium=readme&utm_campaign=nx_projects)
- [Task flakiness detection and rerunning](https://nx.dev/ci/features/flaky-tasks?utm_source=nx_project&utm_medium=readme&utm_campaign=nx_projects)

### Step 2

Use the following command to configure a CI workflow for your workspace:

```sh
npx nx g ci-workflow
```

[Learn more about Nx on CI](https://nx.dev/ci/intro/ci-with-nx#ready-get-started-with-your-provider?utm_source=nx_project&utm_medium=readme&utm_campaign=nx_projects)

## Install Nx Console

Nx Console is an editor extension that enriches your developer experience. It lets you run tasks, generate code, and improves code autocompletion in your IDE. It is available for VSCode and IntelliJ.

[Install Nx Console &raquo;](https://nx.dev/getting-started/editor-setup?utm_source=nx_project&utm_medium=readme&utm_campaign=nx_projects)

## Useful links

Learn more:

- [Learn more about this workspace setup](https://nx.dev/getting-started/intro#learn-nx?utm_source=nx_project&amp;utm_medium=readme&amp;utm_campaign=nx_projects)
- [Learn about Nx on CI](https://nx.dev/ci/intro/ci-with-nx?utm_source=nx_project&utm_medium=readme&utm_campaign=nx_projects)
- [Releasing Packages with Nx release](https://nx.dev/features/manage-releases?utm_source=nx_project&utm_medium=readme&utm_campaign=nx_projects)
- [What are Nx plugins?](https://nx.dev/concepts/nx-plugins?utm_source=nx_project&utm_medium=readme&utm_campaign=nx_projects)

And join the Nx community:
- [Discord](https://go.nx.dev/community)
- [Follow us on X](https://twitter.com/nxdevtools) or [LinkedIn](https://www.linkedin.com/company/nrwl)
- [Our Youtube channel](https://www.youtube.com/@nxdevtools)
- [Our blog](https://nx.dev/blog?utm_source=nx_project&utm_medium=readme&utm_campaign=nx_projects)
