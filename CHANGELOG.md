# Changelog

A generated project never changes after it is created: these notes say what new projects get. To bring an older
project along, port the changes you need; the guides in [docs/](docs/) cover the ones that need care.

## 5.2.1 (2026-12-28)

- **The website's server no longer holds finished pages in memory.** `client/src/app/providers.tsx` set a query
  `gcTime` of 5 minutes. In the browser that is the default anyway; on the server it started a timer that kept every
  rendered page in memory for those 5 minutes, so a crawler could grow the site by hundreds of MB. To fix an existing
  project, delete that `gcTime` line and copy `client/src/app/__tests__/providers-server-memory.test.ts`.

## 5.2.0 (2026-12-18)

- **Black-and-white theme.** `client/src/styles/themes/default.css` drops the warm cream and terracotta for a
  monochrome palette: white page and near-black (`#0f0f10`) text and buttons in light mode, the reverse in dark,
  see-through greys for fills and borders, and colour only for status (success, warning, destructive, info) and
  charts. Token names are unchanged, so every component follows. The verification emails' button and link colour
  (email module) changes from `#c15f3c` to `#0f0f10` to match.
- **A new welcome page.** Left: a live check of the API (`/live`), the database (`/ready`) and the rest
  (`/health`), each with its response time and a one-line fix when it fails. Right: three first steps (add the
  sign-in pages, make yourself an admin, replace this page) with copyable commands. To remove it, replace
  `client/src/app/page.tsx` and delete `client/src/features/welcome/`. The theme toggle is now a small round
  sun/moon button, and the page credits create-tigra's author. The logo (`client/public/logo.png`) and the
  favicon (`client/src/app/icon.png`) are now the same greyscale image.
- **Server integration tests follow the 5.1.0 request-guard rules.** Three of them still expected the old behaviour,
  so `npm run test:integration` (and a generated project's CI) failed on 5.1.0: a signed-in member no longer uses up
  the anonymous rate limit, and an IPv6 block covers its whole /64. To fix a 5.1.0 project, copy
  `server/src/libs/__tests__/rate-limits.integration.test.ts` and
  `server/src/modules/admin/__tests__/admin-actions.integration.test.ts` from this version.

## 5.1.0 (2026-12-18)

- **Request guard: signed-in people are never banned with their office's address.** On a server built on this
  template, one person working fast got their whole office (one shared IP) auto-banned for an hour. Now:
  - a signed-in person (valid session cookie or Bearer token) has their own rate-limit allowance instead of sharing
    their address's (`src/libs/request-person.ts`); writes under `/api/v1/auth/` still count per address, so a
    session never buys more password guesses;
  - only anonymous writes earn IP ban strikes (no longer reads or signed-in people);
  - an automatic IP ban stops only anonymous callers; a manual block from the admin list still stops everyone;
  - a ban can alert your Telegram ops chat: optional `TELEGRAM_ALERT_BOT_TOKEN`, `TELEGRAM_ALERT_CHAT_ID`,
    `TELEGRAM_ALERT_TOPIC_ID` (the alert's own requests never reach logs or Sentry with the bot token).

  To bring an existing project along, follow "Porting" in `server/docs/rate-limits.md`.
- **IPv6 visitors are counted per /64.** Cloudflare passes the full IPv6 address, and anyone with a /64 (every VPS
  has one) could send each request from a new address in it, so no rate limit, login lockout or ban ever triggered.
  Every counter now uses `addressKey` (`src/libs/ip-address.ts`): IPv4 unchanged, IPv6 as its /64 network. A manual
  block typed as one IPv6 address blocks its /64, and unblocking removes every row of that /64 (also rows stored as
  a full address before). Records, session rows and logs keep the full address. To port: copy `addressKey` and use
  it wherever an address is counted (see step 3 of "Porting" in `docs/client-ip-behind-proxies.md`).

## 5.0.5 (2026-11-28)

- `npm run make-admin -- you@example.com` works in `server/`. Since 4.0 the script sat in the `"prisma"` block of
  `server/package.json` instead of `"scripts"`, so npm answered `Missing script: "make-admin"`. The production command
  (`node dist/scripts/make-admin.js you@example.com`) was not affected. To fix an existing project, move the
  `"make-admin": "tsx src/scripts/make-admin.ts"` line from `"prisma"` into `"scripts"`.
- README: the CLI's three module questions, the two background jobs it left out (replaced avatar files, the email
  queue), and where the colour tokens really are.

## 5.0.4 (2026-11-28)

Dependency security updates. `npm audit --omit=dev` (what runs in production) now finds nothing in the server and
4 moderate findings in the client, all one advisory; the generator itself has none.

- Client: `@sentry/nextjs` 10.78 (clears a critical middleware-bypass advisory for tunnel routes) and `zod` 4.6.7.
  `follow-redirects`, `fast-uri` and other packages deep in the tree are on fixed versions.
- Server: `fastify` 5.12.8, `@fastify/static` 10.1.12 and `zod` 4.6.7. Prisma 6 pins vulnerable `effect` and
  `deepmerge-ts` in its config loader; `overrides` in `server/package.json` move them to 3.22.5 and 8.0.2 (Prisma
  generates, migrates and passes the integration tests with them). They go away with Prisma 7.
- Dev tools: Vitest 4.1.12, ESLint 10.16 (server), shadcn 4.23 (client; its `tailwind.css` only adds opt-in
  utilities), with refreshed `vite`, `undici` and `hono`. The generator's `ts-morph` helper no longer brings a
  vulnerable `minimatch`.
- Both Dockerfiles use `node:24-alpine` with Node 24.22.3 (security release, npm 11.19.1 as before).
- Still reported, all needing a major upgrade: in the client, `glob` inside Sentry's build-time source-map plugin
  (fixed only in `@sentry/nextjs` 11); among dev tools, `minimatch` under typescript-eslint and `glob` under
  Testcontainers. None of them runs while the app serves requests.

To bring an existing project along: apply the same version changes in its `package.json` files (and the server's
`@prisma/config` overrides), run `npm install` with npm 11.19 or newer, then `npx prisma generate` and the project's
tests. Check `npm audit --omit=dev` in both apps afterwards.

## 5.0.3 (2026-11-27)

- New projects' `AGENTS.md` has a plain Project facts section. It used to name the maintainer's private tools.
- The guide `create-tigra add diagnostics` installs (`server/docs/diagnostics.md`) reads the diagnostics view with plain
  SQL from any read-only MySQL client, instead of the maintainer's private tooling.
- The repository is ready for contributions: `CONTRIBUTING.md`, `SECURITY.md` (private vulnerability reporting), issue
  and pull request templates and `CODEOWNERS`. The old Claude Code archive left the repository.

## 5.0.2 (2026-11-18)

- Give new apps a shared 1px inset focus outline. Keyboard navigation shows the outline from the first frame, and text fields also show it after a click or tap. Adjust the width and style in `client/src/app/globals.css`.

## 5.0.1 (2026-11-17)

- Pin Next.js and eslint-config-next to 16.4.6 in new projects. This includes the [security fixes released in Next.js 16.4.5](https://github.com/vercel/next.js/releases/tag/v16.4.5).

## 5.0.0 (2026-11-17)

### Compatibility

- The email-verification installer requires the new account transaction, mail queue, and client session code. Follow the [upgrade guide](docs/account-ban-vs-email-verification.md) before adding it to a 4.x project.
- The [server deployment guide](template/server/docs/deployment.md) describes the forward migrations and coordinated rollout for existing projects adopting session rotation, avatar cleanup, and account purge changes.
- Generated list endpoints cap page numbers at 1,000 and page sizes at 100. The admin and auth endpoints also enforce current account and session state during writes.

### Changes

- Queue password recovery and verification email in Redis. Make link issuance and redemption consistent across replicas, and commit credential revocation with account changes.
- Protect the last eligible admin, keep ordinary rate limits in place, and exempt authorized admin routes from quota counters and strikes.
- Keep browser sessions in sync across tabs and account switches. Prevent caching of authenticated responses and make avatar replacement and deletion visible on subsequent requests.
- Make scaffolding and optional module installation recoverable and keep local environment and build files out of the npm package. Test all eight combinations of email verification, metrics, and diagnostics in scaffold CI.
- Tighten outbound HTTP safeguards, health probes, and log redaction. Bound diagnostics queries and keep referrer and cookie data out of Web Vitals submissions.

## 4.1.0 (2026-11-10)

- Add optional performance metrics for Fastify requests, Node runtime health, named operations, and Next.js Web Vitals. The module stores five-minute aggregates in MySQL and provides a read-only admin API.
- Add optional error and warning tracking with sanitized diagnostic samples, an hourly MySQL view, and a read-only admin API for agent investigations.
- Choose either module independently in the wizard or install it later with `npx create-tigra add metrics` or `npx create-tigra add diagnostics`. Each module adds its own migration and maintenance guidance.
- Expand generated agent guidance on architecture and reuse. Search the relevant client or server code for the closest behavior and follow imports and callers before adding a new implementation.

- Focus rings show only for keyboard users. Radix menus and selects cancel the mouse press on their trigger and then
  move focus by script, so Chrome treated mouse use as keyboard use and drew focus rings (for example on a menu item
  under the pointer) until the first ordinary click. The client now keeps `<html data-input="pointer" | "keyboard">`
  (`lib/input-modality.ts`, mounted by `components/common/InputModalityTracker.tsx` in the root layout), Tailwind's
  `focus-visible:` variant stays off in pointer mode, and a global rule drops plain-CSS focus outlines in pointer
  mode. Text fields still show focus for mouse users too.
- Keyboard focus has one quiet style everywhere: a 1px accent line on the element's own edge and a faint accent tint
  inside, with nothing drawn outside the element (it replaces the 3px half-transparent rings). Accent-filled controls
  (primary and destructive buttons, hand-styled `bg-primary` / `bg-destructive` links) get the edge plus a 1px
  page-coloured line inside it, since their fill is the accent; menu items and select options keep their highlight
  only.
- Text fields lose the 3px glow too: focus turns the field's own border accent, an invalid field's border is red, and a
  focused invalid field also gets a faint red tint inside, so focus stays visible on a field with an error.
- To port into an older project: copy those two files, add `data-input="pointer"` to `<html>` and mount the tracker
  in `app/layout.tsx`, copy the `@custom-variant focus-visible` line and the four focus rules at the end of
  `app/globals.css` ("Focus rings", "Keyboard focus", "Filled controls", "Text fields"), and change any `focus:ring`
  (for example a dialog's close button) to `focus-visible:ring`. In `components/ui/input.tsx` (and a textarea, if
  you have one) keep only `focus-visible:border-ring` and `aria-invalid:border-destructive` from the focus and
  invalid classes. Remove any own `:focus-visible { outline }` a menu item or option has.

## 4.0.1 (2026-10-20)

Documentation only, no code changes.

- The README explains what create-tigra builds, area by area, how a request travels, the pages you add yourself,
  the everyday commands, `create-tigra add`, and where every guide lives.
- Generated projects get a root `README.md`, a `server/README.md` and a rewritten `client/README.md` (it was
  create-next-app's default text).
- `server/docs/testing.md` covers the client tests and the route-contract rule; `server/docs/logging.md` covers
  secret redaction.
- This changelog, now shipped in the npm package.
- The CLI fills the project's name, database and local ports into its new README.

## 4.0.0 (2026-10-20)

A full review of the template, area by area. Every change was tested on fresh projects with and without the
email-verification module, and the Docker images were built and run on Coolify.

### Breaking for new projects

- Generated apps need **Node 24 and npm 11.19+** (the 3.3.0 images ran Node 20). The images use `node:24-alpine`
  pinned by digest, and the tested lockfiles ship with every project and install with `npm ci`.
- Local and test MySQL is **8.4**.
- In production the server refuses to start without any migration, without `REDIS_URL`, or when Redis cannot be
  reached within 10 s of starting.
- `TRUST_CLOUDFLARE`, `DATABASE_POOL_MIN` and `DATABASE_POOL_MAX` are gone; `CLOUDFLARE_ORIGIN_SECRET` is new.
- Wrong input always answers `422 VALIDATION_FAILED` with the list of fields.
- The public `/api/v1/health` answers only its status; the full report moved to `GET /api/v1/admin/health`.
- Client: `src/middleware.ts` is now `src/proxy.ts` (Next 16's name), and the Redux store is created per visitor
  with `makeStore()` instead of being one exported `store`.
- `create-tigra add email-verification` is meant for 4.x projects: it copies tests that use the 4.x test helpers.

### Generator

- New projects ship their first migration (`0_init`); a check keeps it equal to the schema.
- The README no longer tells you to copy `.env.example` over the `.env` that holds the generated secrets.
- The CLI warns when Node is older than 24 or npm older than 11.19.

### Foundation and configuration

- `REDIS_URL` is required in production; on/off switches accept only `true` or `false`.
- `CLIENT_URL` is required in production only when emails can go out.
- Email verification is off unless the email module is installed.
- The production example uses `PORT=8000` and caps the database pool (`?connection_limit=5`).

### Request pipeline

- The client IP is verified before it is believed: behind Cloudflare, behind Coolify's Traefik, or direct
  ([guide](docs/client-ip-behind-proxies.md)).
- Rate limits for public use: clear wait times (`retryAfterSeconds`), a per-address email cap, overrides through
  env (`RATE_LIMIT_OVERRIDES`, `RATE_LIMIT_MULTIPLIER`); token flows answer a clear 503 while Redis is down.
- `CORS_ORIGIN` is checked at boot (bare origins only, with the fix printed).
- Auth cookies are never `SameSite=None`: the tokens are Strict and the session marker is Lax, so a link from
  another site no longer bounces a signed-in user to `/login`.
- A warning when production runs on plain http (the browser would drop the login cookies).
- Log redaction covers secrets at every level it promises; an inbound `X-Request-Id` is kept only when short and
  plain.

### Sessions and accounts

- Two tabs refreshing at once: exactly one wins and the other keeps its session.
- Refresh, reset and verification tokens are stored as SHA-256 fingerprints only.
- Signing out, signing out everywhere, a password reset and an admin revoke end the access token at once; a banned
  user's token answers `403 ACCOUNT_DEACTIVATED` at once.
- A password-reset link works once, even when used twice at the same moment.
- A wrong password on change-password or delete-account answers 422, not 401; changing your own password keeps
  this device signed in.
- Strangers can no longer use up a user's verification emails.

### Users and files

- Multipart fields are capped, so one upload cannot hold about 1 GB of memory; a file cut at the size limit
  answers 413.
- Avatar formats are judged by their bytes (JPEG, PNG, WebP, HEIC, AVIF); HEIC is proven to decode in the image
  build. Every avatar gets a new file name, and the old file goes only after the swap.
- A deleted account's photo stops being public at once; names are trimmed before their length is checked.
- The server warns at boot when uploads are not on a persistent volume.

### Admin API

- An admin cannot ban themselves, and the last admin cannot delete their own account.
- IP blocks use one canonical spelling, match however they were written, and cannot block an admin's own or a
  private address.
- Deleted accounts can be listed and restored during their 30 days.
- `make-admin` promotes an existing account to admin (the first admin, or recovery).
- User detail says `lastActiveAt`; the user list's filters work again.

### Background jobs

- Jobs run about a minute after every start, then on their schedule, so frequent deploys never postpone them
  (before, an app deployed at least daily never purged deleted accounts).
- Expired automatic IP blocks are pruned hourly; an account another process already purged is not a failure.

### Outbound requests and email

- `safeHttpClient` for URLs a user supplied: it refuses internal addresses on every redirect hop. The
  internal-address check no longer misses hex IPv4-mapped forms.
- Outbound URLs are logged redacted; failures carry their status and kind.
- Sending email gives up after 10 s, and recipients are logged masked. Production refuses the placeholder Resend
  key and sender.

### Health, logs and shutdown

- Memory is judged against the heap limit; a failing check logs the real error.
- The database and Redis are checked at most once per 5 s for all probes together.
- Request lines carry JSON fields in production and never keep the query string.
- Crashes and failed starts exit 1, and shutdown has an 8 s deadline (inside Docker's 10 s).

### Testing and CI

- The critical advisories in the shipped dependencies are cleared.
- Integration tests ship with every project (166, or 172 with the email module): every route's contract, plus identity, users, admin, jobs, health
  and email behaviour, against a real MySQL and Redis (Testcontainers, or services you already run). The route
  contract fails when a new route is never called.
- An honest coverage floor counts every file, on the server and now on the client.
- The server's lint refuses unawaited and misused promises.
- New projects ship CI, a weekly audit of production dependencies and Dependabot (security updates for npm and
  Actions, monthly base-image updates).

### Deployment

- The images run on any x86-64 CPU: sharp is built on a pinned libvips, so VPSes without x86-64-v2 work.
- curl health checks; plain (uncoloured) production logs.
- The client image build stops when `NEXT_PUBLIC_API_BASE_URL` is missing; the client health check is `/healthz`,
  which works even when the home page redirects.
- A Coolify checklist in the README and `server/docs/deployment.md`: what a deploy does, safe migrations (expand,
  deploy, contract), rollback, and the libvips build time.

### Guidance for AI agents

- The completion check reviews the patch actually handed over (`git diff HEAD` plus new files). Claude Code's
  `/security-review` is not that check: it only sees commits.
- The root `AGENTS.md` tells Codex to read the server and client files, which it does not load by itself.
- The agent files now carry the migration, job, deployment and test rules, and the security workflow covers the
  client's security code.

### Client

- A Vitest unit suite (session rules, the proxy, redirect safety, error parsing) runs in CI with a coverage floor.
- A refresh race lost to another tab is replayed instead of signing out; a ban mid-session signs out at once.
- Anonymous visitors make no API calls (it was two failing calls per page view).
- Protected paths match whole segments (`/administrator` is no longer treated as `/admin`).
- The server's field errors show under their fields; the register rules mirror the server's.
- The header is right on the first render, and hydration uses the server's state (a second tab could hit a
  hydration mismatch).
- The welcome page links to this repository.
