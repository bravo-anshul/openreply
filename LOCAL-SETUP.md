# Local Setup Notes

How this fork was set up, what was changed from upstream, and how to bring it up
on a fresh machine.

Base commit: `80fa387` from <https://github.com/diwenne/openreply>.

The upstream guides ([README.md](README.md), [docs/setup.md](docs/setup.md)) are
still accurate for the Meta side. This file covers the local changes and the
things that are only obvious in hindsight.

---

## What this fork changes

Five changes, all applied to make a single-user local install work. Four of them
are fixes to real bugs rather than local hacks, and are worth keeping in any
deployment.

### 1. Password login instead of email magic links

Upstream signs in with emailed magic links, which needs a Resend account with a
verified sender domain before anyone — including you — can log in at all. That is
a lot of setup for a single-tenant self-host, so it was replaced with email +
password stored in Postgres.

| File | Change |
| --- | --- |
| [lib/password.ts](lib/password.ts) | New. scrypt hashing via `node:crypto` — no bcrypt/argon2 dependency, no native module to build. Stored as `scrypt$<N>$<salt>$<hash>`, so the cost can be raised later without invalidating existing passwords. Verified with `timingSafeEqual`. |
| [lib/auth.ts](lib/auth.ts) | Resend/Nodemailer providers replaced with a Credentials provider. |
| [app/login/page.tsx](app/login/page.tsx) | Email + password form, with an incorrect-credentials state. |
| [prisma/schema.prisma](prisma/schema.prisma) | Nullable `passwordHash` on `User`. |
| [scripts/set-password.ts](scripts/set-password.ts) | New. CLI to create a login or change a password. |

There is deliberately **no signup page**. Accounts are provisioned from the
command line:

```bash
npm run user:set -- you@example.com 'your-password'
```

**Consequence worth knowing:** Auth.js refuses a credentials-only setup on the
database session strategy — `@auth/core` throws *"Signing in with credentials
only supported if JWT strategy is enabled"*. So sessions moved from `database` to
`jwt`. Sessions now live in a signed cookie rather than the `Session` table,
which means **you cannot revoke a session server-side by deleting a row**. A
session stays valid until it expires (30 days) or `NEXTAUTH_SECRET` is rotated,
which invalidates all of them at once. Fine for single-user; reconsider if you
ever share the instance.

The `createUser` adapter event does not fire for credentials logins, so
`set-password.ts` calls `ensureWorkspaceForUser` itself. Without that a new user
has no workspace and every dashboard query fails.

### 2. The worker had no database connection

`npm run worker` ran `tsx worker/dm-worker.ts`. Next.js auto-loads `.env`; **tsx
does not**. So the worker booted, connected to Redis, and then failed every
Postgres call:

```
[DM Worker] Comment reconciliation failed: DATABASE_URL environment variable is required
```

The trap: `/api/health` still reported `worker.healthy: true`, because the
heartbeat is written to **Redis only** ([lib/ops/worker-health.ts](lib/ops/worker-health.ts)).
A worker that cannot reach Postgres looks perfectly healthy from that endpoint.

Fixed in [package.json](package.json) by adding `--env-file-if-exists=.env`. The
`-if-exists` variant matters: hosts like Render and Railway inject real env vars
and have no `.env` file, and plain `--env-file` hard-fails at boot when the file
is missing.

**`/api/health` returning ok is not proof the worker can send.**

### 3. Infinite redirect loop on a stale session cookie

[proxy.ts](proxy.ts) treated any session cookie as proof of being logged in,
without checking validity:

```
/dashboard + stale cookie → layout: auth() is null  → redirect /login
/login     + stale cookie → proxy: cookie exists!   → redirect /dashboard
```

The two redirects chase each other forever. Next.js runs them as client-side
navigations, so Safari eventually throws `SecurityError: Attempt to use
history.replaceState() more than 100 times per 10 seconds` — the browser
defending itself, which points nowhere near the cause.

Any expired cookie triggers this; switching from database to JWT sessions just
made every existing cookie stale at once.

Fix: [app/(dashboard)/layout.tsx](app/(dashboard)/layout.tsx) redirects to
`/login?stale=1` when it sees a cookie it cannot verify, and [proxy.ts](proxy.ts)
treats that marker as "this cookie is bad" — clearing all four session cookie
variants and rendering the login page instead of bouncing back.

### 4. `PUBLIC_BASE_URL` split from `NEXTAUTH_URL`

`NEXTAUTH_URL` was doing two unrelated jobs: telling Auth.js where the app lives,
*and* serving as the public origin for Meta's OAuth redirect and for tracked
links inside DMs.

That is fine when both are the same host, but not when the dashboard runs on
localhost behind a tunnel. Pointing it at the tunnel bounced every login away
from localhost; pointing it at localhost would have put `localhost` URLs inside
real DMs.

New `getPublicBaseUrl()` in [lib/env.ts](lib/env.ts) prefers `PUBLIC_BASE_URL`
and falls back to `NEXTAUTH_URL`, so **nothing changes for a normal deployment
where both are the same host**. The same fallback was applied to the three places
that built public URLs inline: [lib/tracking/message.ts](lib/tracking/message.ts),
[lib/reports/share.ts](lib/reports/share.ts),
[lib/workspace-invitations.ts](lib/workspace-invitations.ts).

Safe because every tracked-link build happens server-side — no client code can
bake a localhost URL into a real DM.

---

## Running on a fresh machine

### Prerequisites

- **Node 20.19+, 22.12+, or 24+** (Prisma 7 and Next 16 both require it; this
  install ran Node 25.2.1). The repo pins no version, so hosts that default to
  older Node will fail — see [docs/deploy-dokploy.md](docs/deploy-dokploy.md).
- **PostgreSQL 16** and **Redis**. Redis must speak the native protocol over TCP;
  an HTTP-only Redis will not work with BullMQ.
- **ngrok** or **cloudflared**, only if running locally — Meta needs a public
  HTTPS URL to reach.

`docker-compose up -d` starts Postgres and Redis if you have Docker. Without
Docker, on macOS:

```bash
brew install postgresql@16 redis
brew services start postgresql@16
brew services start redis
createdb openreply
```

### Install and migrate

```bash
git clone <your-fork> && cd openreply
npm install
cp .env.example .env        # then fill it in, see below
npm run db:generate         # Prisma client is gitignored; must be generated
npm run db:migrate
```

### Environment

Generate the four secrets:

```bash
openssl rand -base64 32     # NEXTAUTH_SECRET
openssl rand -base64 32     # CRON_SECRET
openssl rand -hex 32        # ENCRYPTION_KEY  (must be exactly 64 hex chars)
openssl rand -hex 16        # WEBHOOK_VERIFY_TOKEN (any random string)
```

| Variable | Notes |
| --- | --- |
| `NEXTAUTH_URL` | Where you browse the app. `http://localhost:3000` locally. |
| `PUBLIC_BASE_URL` | Public origin for Meta's OAuth redirect and DM tracked links. Set to the tunnel/domain. Omit if same as `NEXTAUTH_URL`. |
| `NEXTAUTH_SECRET` | Rotating this invalidates every session. |
| `CRON_SECRET` | Bearer token guarding the cron endpoints. |
| `ENCRYPTION_KEY` | Encrypts Instagram tokens. **Identical across web and worker**, or the worker cannot decrypt and every send fails. |
| `DATABASE_URL` | e.g. `postgresql://$USER@localhost:5432/openreply` for a brew install. |
| `REDIS_URL` | `redis://localhost:6379` |
| `INSTAGRAM_APP_ID` | **Not** the Facebook App ID shown on the Basic settings page. |
| `INSTAGRAM_APP_SECRET` | Instagram product page → Show. |
| `FACEBOOK_APP_SECRET` | App settings → Basic → Show. Both secrets are needed; webhook signatures are verified against either. |
| `WEBHOOK_VERIFY_TOKEN` | Must match what you paste into Meta. |
| `RESEND_API_KEY` / `EMAIL_FROM` | **Unused in this fork.** Magic links are gone. |

### Create your login

```bash
npm run user:set -- you@example.com 'your-password'
```

### Run it

Two processes, always. The web app receives webhooks; the worker sends the DMs.

```bash
npm run dev      # terminal 1 — http://localhost:3000
npm run worker   # terminal 2 — this is what actually sends
ngrok http 3000  # terminal 3 — only needed locally
```

Then set `PUBLIC_BASE_URL` to the tunnel URL and restart both processes.

### Meta app

Follow [docs/setup.md](docs/setup.md) — it is accurate. The order that worked:

1. App type **Business**, use case **"Manage messaging and content on Instagram"**.
   Not Facebook Login, not Marketing API.
2. Collect the three secrets into `.env`.
3. **App roles → Roles → Add People → select the `Instagram Tester` radio first**,
   *then* type the Instagram username and pick it from the autocomplete. Selecting
   the plain `Tester` role gives *"does not resolve to a valid user ID"*, because
   that role wants a Facebook account.
4. **Accept the invite inside the Instagram app** as that account: Settings and
   activity → Apps and websites → Tester invites. Skipping this gives
   "Insufficient Developer Role" at the consent screen.
5. Instagram business login → OAuth redirect URIs:
   `<PUBLIC_BASE_URL>/api/instagram/callback` — no trailing slash.
6. Configure webhooks: callback `<PUBLIC_BASE_URL>/api/webhook`, verify token from
   `.env`, subscribe to the **`comments`** field. If *Verify and save* is greyed
   out, re-paste the token — editing the callback URL clears that field.
7. Publish. Requires privacy / terms / data-deletion URLs, which the app serves at
   `<PUBLIC_BASE_URL>/privacy`, `/terms`, `/data-deletion`.
8. **Flip App Mode to Live.** Real comment webhooks are *never* delivered in
   Development mode — only the console's test button. This is the single most
   common "everything is set up and nothing happens".
9. Connect the account: Settings → Connect Instagram. Webhook subscription flips
   on automatically ([app/api/instagram/callback/route.ts](app/api/instagram/callback/route.ts)
   calls `subscribed_apps`), so the Off toggles in the Meta console need no
   manual action.

---

## Gotchas

### ngrok's free interstitial breaks the dashboard

Free ngrok serves a "You are about to visit..." warning page to **browser
user-agents**. API calls from the dashboard get that HTML instead of JSON, so
stat cards hang on their loading skeletons forever.

Meta is unaffected — its non-browser user-agent skips the interstitial — which is
why webhooks work while the dashboard looks broken.

Options: browse the dashboard on `http://localhost:3000` and let the tunnel serve
only Meta (what this install does, via `PUBLIC_BASE_URL`), or use **cloudflared**,
which has no interstitial. Note the interstitial also means a human opening your
public `/privacy` URL sees the ngrok warning rather than the policy.

### The ngrok URL changes on every restart

Every Meta URL — webhook, OAuth redirect, and the three legal pages — has to be
re-pasted. Webhooks then fail *silently*, since Meta just sees a dead host. Use a
reserved domain or a real deployment for anything long-lived.

### Instagram tokens expire after ~60 days

`/api/cron/refresh-tokens` renews them. On Vercel this is wired up in
[vercel.json](vercel.json). **Anywhere else, including locally, nothing runs it** —
so everything works perfectly for two months and then silently stops. The cron
endpoints are plain HTTP GETs guarded by a bearer token:

```bash
curl -f -H "Authorization: Bearer $CRON_SECRET" \
  "$PUBLIC_BASE_URL/api/cron/refresh-tokens"
```

Three of them: `refresh-tokens`, `attach-next-reel`, `snapshot-followers`.

### Publishing is not Advanced Access

A published app still holds **Standard Access**, which covers only Instagram
accounts that have a role on your app. Publishing makes the app live; it does not
widen who it applies to.

The distinction that matters day to day:

| Who | Needs a role on the app? |
| --- | --- |
| The account **sending** DMs (the connected one) | **Yes** — Instagram Tester, invite accepted |
| Anyone who **comments** and receives a DM | **No** |
| Someone connecting **their own** Instagram to your instance | Yes, and that needs full App Review |

So a normal follower commenting a keyword gets the DM with no App Review. Review
and business verification are only needed to let other people connect their own
accounts.

The failure mode when a role is missing is misleading: consent succeeds, the token
exchange returns a normal `IGAA…` token, and then every `graph.instagram.com` call
returns `Unsupported request - method type: get [code=100]`.

---

## Debugging

`/api/health` reports database, Redis, queue, and worker heartbeat — but remember
the heartbeat is Redis-only, so it can read healthy while the worker has no
database.

The tables tell you where a comment stopped:

| Table | Answers |
| --- | --- |
| `WebhookEvent` | Did Meta reach us at all? Empty means Development mode, a wrong callback URL, or a dead tunnel. |
| `DmLog` | Send status, matched keyword, error, public-reply status. |
| `ProcessedComment` | Dedup record — what has already been acted on. |
| `OperationalEvent` | Worker crashes and poll sweeps. Only written when a sweep enqueues something or errors, so empty is normal. |

Useful queries:

```sql
SELECT object, status, "errorMessage", "createdAt"
  FROM "WebhookEvent" ORDER BY "createdAt" DESC LIMIT 10;

SELECT status, "commenterName", "commentText", "matchedKeyword", "errorMessage"
  FROM "DmLog" ORDER BY "createdAt" DESC LIMIT 10;
```

A comment can be invisible to the API entirely: Instagram's Hidden Words / spam
filter removes comments from Graph API results, so the polling reconciler cannot
see them either. Disable that filter on the account to widen results.

---

## Operational notes

- **Webhooks are not the only path.** A polling reconciler in the worker sweeps
  each campaign's post every 5 minutes for comments webhooks missed — including
  classes of comment webhooks *never* fire for (collapsed "load more" comments,
  low-signal accounts). It only acts on comments the account owner has not already
  replied to, and is capped at 30 per campaign per sweep.
- **Replying to old comments** is bounded twice: Meta allows a private reply only
  within **7 days** of the comment, and `COMMENT_POLL_LOOKBACK_HOURS` defaults to
  **72**. Widening it toward 168 works but pulls more traffic through the
  comment API, which is rate-limited aggressively (error 368).
- **Rate limit.** 750 private replies/hour/account, matching Meta's documented
  cap, with overflow requeued rather than pushed through
  ([lib/utils/rate-limiter.ts](lib/utils/rate-limiter.ts)). It has zero headroom
  by design — lower `RATE_LIMIT_MAX` if you approach it, since other calls on the
  same account may share the bucket.
- **Account risk.** Everything goes through Meta's official private-replies API —
  no scraping, no browser automation, no password. The realistic risk is not the
  mechanism but **recipient spam reports**, so backfilling a large batch of old
  comments is the riskiest way to use this. Personalize with `{username}` and be
  conservative when pointing it at a backlog.

---

## Verified working

- `chotubot.io` connected; `instagramId` stored as Meta's `user_id`, which is what
  webhooks put in `entry.id`
- Webhook events delivered and `PROCESSED`
- A commenter who was **not** a tester on the app matched `TEST`, received the DM,
  tapped the follow-gate button, and got the link — both rows `SENT`
- 142/142 tests pass, typecheck and lint clean
