# Deploying to Render

Handoff guide for hosting this fork on [Render](https://render.com).

Read [LOCAL-SETUP.md](LOCAL-SETUP.md) first — it explains how this fork differs
from upstream (password login instead of magic links, and four bug fixes). This
file only covers hosting.

---

## What has to run

OpenReply is **two processes and two datastores**. This is the part people get
wrong: the worker is not optional and cannot be serverless.

| Piece | Render service type | Notes |
| --- | --- | --- |
| Web app | **Web Service** | Dashboard, OAuth callback, Meta webhook receiver |
| Worker | **Background Worker** | Consumes the BullMQ queue and sends the DMs. Must stay always-on |
| PostgreSQL | Render Postgres, or Supabase/Neon | |
| Redis | Render **Key Value** | Must speak the native Redis protocol over TCP. An HTTP-only Redis will not work with BullMQ |
| 3 crons | Render **Cron Job** ×3 | See [Crons](#crons-do-not-skip-this) — Render ignores `vercel.json` |

**The worker cannot be a Web Service.** Render's free web services spin down when
idle, and a queue consumer that sleeps stops sending DMs. Background Workers are
the always-on type, and they are **not on the free tier** — budget roughly $7/mo.
That is the floor for running this on Render.

If comments arrive and no DM is ever sent, check the worker first.

---

## Service configuration

### Web Service

```
Build Command:  npm run db:generate && npm run db:migrate && npm run build
Start Command:  npm start
```

### Background Worker

```
Build Command:  npm run db:generate
Start Command:  npm run worker
```

The worker's build must **not** run `npm run build` or `prisma migrate deploy`.
It does not need the Next.js bundle, and a build step that reaches the database
can fail at build time. Migrations belong to the web service's build.

### Node version

Set on **both** services:

```
NODE_VERSION=22
```

Prisma 7 and Next 16 require Node 20.19+, 22.12+, or 24+. The repo pins no
version, and platform defaults are often older — this is the first thing to break
if you skip it.

---

## Environment variables

Set on **both** the web service and the worker unless noted.

| Variable | Value |
| --- | --- |
| `NEXTAUTH_URL` | Your Render URL, e.g. `https://your-app.onrender.com` |
| `PUBLIC_BASE_URL` | Omit on Render — it is only needed when the public origin differs from `NEXTAUTH_URL`, which is a local-tunnel concern. It defaults to `NEXTAUTH_URL` |
| `NEXTAUTH_SECRET` | `openssl rand -base64 32` |
| `CRON_SECRET` | `openssl rand -base64 32` |
| `ENCRYPTION_KEY` | `openssl rand -hex 32` — **exactly 64 hex chars**, app throws on boot otherwise |
| `DATABASE_URL` | From your Postgres provider |
| `REDIS_URL` | From Render Key Value |
| `META_GRAPH_API_VERSION` | `v25.0` |
| `INSTAGRAM_APP_ID` | Meta app → Instagram product. **Not** the Facebook App ID |
| `INSTAGRAM_APP_SECRET` | Same page → Show |
| `FACEBOOK_APP_SECRET` | App settings → Basic → Show. Both secrets are needed |
| `WEBHOOK_VERIFY_TOKEN` | Any random string; must match what you paste into Meta |

`RESEND_API_KEY` and `EMAIL_FROM` are **not needed** — this fork uses password
login, not magic links.

### The one that silently breaks everything

**`ENCRYPTION_KEY` must be byte-identical on the web service and the worker.**

The web app stores the Instagram token encrypted; the worker decrypts it to send.
Different keys mean every send fails to decrypt, with no error until a DM is
attempted. Set it once and paste the same value into both services.

The same goes for `DATABASE_URL` and `REDIS_URL` — both processes must point at
the same datastores.

---

## Using Supabase for Postgres

Optional, but Render's free Postgres has historically been deleted after 30 days
(check current terms). Supabase's free tier does not expire that way.

Two things to get right:

- **Use the session pooler or a direct connection, not the transaction pooler.**
  Transaction mode (port 6543) breaks `prisma migrate deploy` — advisory locks and
  prepared statements do not survive it.
- **Prefer the pooler hostname for IPv4.** Supabase free-tier direct connections
  are IPv6-only. If the connection just hangs, this is why.

Prisma owns the schema here, so ignore Supabase's RLS, client libraries, and auth.
It is just a Postgres box with a nice viewer.

---

## Crons (do not skip this)

**Render ignores [vercel.json](vercel.json) completely.** The three schedules in
it do not exist unless you recreate them as Render Cron Jobs.

They are plain HTTP GETs guarded by a bearer token, so each cron job is a curl:

```bash
curl -f -H "Authorization: Bearer $CRON_SECRET" \
  "https://your-app.onrender.com/api/cron/refresh-tokens"
```

| Path | Suggested schedule |
| --- | --- |
| `/api/cron/refresh-tokens` | `0 5 * * *` |
| `/api/cron/attach-next-reel` | `0 6 * * *` |
| `/api/cron/snapshot-followers` | `0 7 * * *` |

**`refresh-tokens` is load-bearing.** Instagram long-lived tokens expire after
~60 days and that endpoint renews them. Miss it and everything works perfectly
for two months, then stops with no obvious cause.

---

## Meta app configuration

Full detail in [docs/setup.md](docs/setup.md) and the gotchas section of
[LOCAL-SETUP.md](LOCAL-SETUP.md). The Render-specific parts:

Point these at the Render domain:

```
OAuth redirect URI:  https://your-app.onrender.com/api/instagram/callback
Webhook callback:    https://your-app.onrender.com/api/webhook
Privacy:             https://your-app.onrender.com/privacy
Terms:               https://your-app.onrender.com/terms
Data deletion:       https://your-app.onrender.com/data-deletion
```

No trailing slash on the redirect URI. Subscribe the webhook to the **`comments`**
field.

Then, in order:

1. Add the Instagram account under **App roles → Roles → Add People**, selecting
   the **`Instagram Tester`** radio *before* typing the username, and picking it
   from the autocomplete. The plain `Tester` role wants a Facebook account and
   fails with *"does not resolve to a valid user ID"*.
2. **Accept the invite inside the Instagram app** as that account: Settings and
   activity → Apps and websites → Tester invites. Skipping this gives
   "Insufficient Developer Role" at the consent screen.
3. Publish the app, then **flip App Mode to Live**. Real comment webhooks are
   never delivered in Development mode.
4. Connect the account in the dashboard: Settings → Connect Instagram. Webhook
   subscription flips on automatically.

### Who needs a role on the app

| Who | Needs a role? |
| --- | --- |
| The Instagram account **sending** DMs | **Yes** — Instagram Tester, invite accepted |
| Anyone who **comments** and receives a DM | **No** |
| Someone connecting **their own** Instagram to this instance | Yes, plus full App Review |

So ordinary followers get DMs with no App Review. Review and business verification
are only needed to let *other people* connect their own accounts.

---

## First login

There is no signup page. Create the first account from the Render **Shell** on
the web service:

```bash
npm run user:set -- you@example.com 'a-strong-password'
```

Same command changes a password later.

---

## Free-tier caveat

If the web service is on Render's free tier it spins down when idle, and Meta's
webhook can hit a cold start and time out. Not fatal — Meta retries, and a polling
reconciler in the worker sweeps every 5 minutes to catch what was missed — but
DMs arrive minutes late instead of seconds. Since the worker is paid anyway, a
paid web service is the difference between "instant" and "eventually".

---

## Verifying the deploy

```
GET https://your-app.onrender.com/api/health
```

Reports database, Redis, queue, and worker heartbeat.

**`worker.healthy: true` is not proof the worker can send.** The heartbeat is
written to Redis only, so a worker that cannot reach Postgres still reports
healthy. Confirm with a real DM.

End-to-end test: create a campaign with keyword `TEST`, comment `TEST` **from a
different Instagram account** (the app ignores the owner's own comments, since
Meta rejects DMing yourself), and watch DM Logs.

If a comment does not produce a DM, the tables say where it stopped:

| Table | Answers |
| --- | --- |
| `WebhookEvent` | Did Meta reach us? Empty means Development mode, wrong callback URL, or a dead host |
| `DmLog` | Send status, matched keyword, error, public-reply status |
| `ProcessedComment` | Dedup record |
| `OperationalEvent` | Worker crashes and poll sweeps. Only written when a sweep acts or errors, so empty is normal |

---

## Operational limits

- **750 private replies per hour per Instagram account** — Meta's documented cap,
  enforced in [lib/utils/rate-limiter.ts](lib/utils/rate-limiter.ts). Overflow is
  requeued for 30 minutes, up to 3 attempts, then skipped. Zero headroom by
  design; lower `RATE_LIMIT_MAX` if you approach it.
- **Private replies only work within 7 days of the comment.** The polling
  reconciler looks back 72 hours by default (`COMMENT_POLL_LOOKBACK_HOURS`).
- **Backlog drains at 30 comments per campaign per sweep**, every 5 minutes.
- **Comments hidden by Instagram's Hidden Words / spam filter are invisible to the
  Graph API**, so neither webhooks nor polling can see them. Turn that filter off
  on an automated account.
- The real account risk is **recipient spam reports**, not the API. Everything
  goes through Meta's official private-replies endpoint — no scraping, no browser
  automation. Mass-DMing a backlog of old comments is the riskiest usage pattern.
