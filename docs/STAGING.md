# Staging (pre-prod) environment

Written 2026-12-19. Lane P of `docs/CUSTOMER_PLAN-2026-12-19.md`. This file is the runbook for
the owner's dashboard steps, the reference for how staging works, and (bottom half) the build
and validation briefs for the code in this change.

## What staging is

A second copy of the site on Vercel, built from the git branch `staging`, at its own address,
with its own database and its own secrets. It is behind Vercel login, so customers cannot
reach it. Changes go: feature branch → local full gate → `staging` → hosted smoke + own-eyes
→ owner's go → `main`.

## Facts read from the Vercel dashboard (2026-12-19, read-only)

- Plan: **Hobby**. Named custom environments are Pro-only, so staging uses the built-in
  **Preview** environment.
- **Every secret is shared between Production and Preview.** Project tab (8, "Production and
  Preview"): `BLOB_WEBHOOK_PUBLIC_KEY`, `BLOB_STORE_ID`, `BLOB_READ_WRITE_TOKEN`,
  `CRON_SECRET`, `DASHBOARD_SESSION_SECRET`, `DASHBOARD_PASSWORD`,
  `UPSTASH_REDIS_REST_TOKEN`, `UPSTASH_REDIS_REST_URL`. Shared tab (14, "All Environments"):
  `NEXT_PUBLIC_SITE_URL`, `DATABASE_URL`, `RESEND_API_KEY`, `RESEND_DOMAIN`,
  `RESEND_FROM_EMAIL`, `RESTAURANT_ORDER_EMAIL`, `RESTAURANT_CONTACT_EMAIL`,
  `NEXT_PUBLIC_RESTAURANT_CONTACT_EMAIL`, `TAX_RATE`, `RESTAURANT_HOURS`,
  `RESTAURANT_PHONE`, `NEXT_PUBLIC_RESTAURANT_PHONE`, `RESTAURANT_ADDRESS`,
  `RESTAURANT_NAME`.
- So every branch preview built so far (8 of them, June–July, per GitHub's deployment
  records) ran against the **production database** with the real staff password.
- Deployment Protection: Vercel Authentication ON, Standard Protection (previews need a
  Vercel login on the team). "Protection Bypass for Automation" is available.
- Production branch `main`; Preview = all other branches; no custom preview domain yet.
- Node.js version: **24.x** (local machine runs Node 20).
- Vercel flags `DATABASE_URL` and `RESEND_API_KEY` as "looks like a secret; consider
  rotating and saving as Secret".
- **Atlas** (read later on 12-19, owner signed in): project "Ginger Cuisine", one cluster
  `Cluster0`, FREE tier, MongoDB 8.0, data 847 KB of 512 MB. **One database user only:
  `tvtrvn`, role `atlasAdmin@admin` on all resources** — so the production site connects
  with full cluster-admin rights. Network access: `0.0.0.0/0` (Vercel needs it) plus one
  single IP.
- **Upstash** (same): two Redis databases — `gingercuisine-ratelimit` (AWS us-east-1, plan
  shown as **Pay as You Go**, cost $0.00 so far, 1.4K commands) and `allatone` (hibernated).

## Design

1. **Code guard (this change): a Preview deployment refuses to open the production
   database.** `lib/prisma.ts` checks, before the client is built: if `VERCEL_ENV` is
   `preview` and the database name in `DATABASE_URL` is the production one
   (`gingercuisine`), it throws. A mis-scoped variable then fails loudly instead of writing
   to production. Production and local runs are untouched.
2. **A visible "STAGING" marker** on every page when `VERCEL_ENV` is `preview`. No new
   environment variable is needed for it.
3. **Preview gets its own secrets** (owner's steps below): staging database, new staff
   password, new session secret, its own Redis. No email key, so staging sends no email.
4. **The e2e database wipe gets a name check**: it runs only against a database whose name
   ends in `_e2e`.
5. **Hosted smoke tests**: `npm run e2e:staging` runs a small Playwright set against the
   staging address (never against a production host).

Known difference from production: the strict CSRF host anchor only applies when
`VERCEL_ENV === "production"` (`lib/requireSameOrigin.ts`). Staging cannot prove it.

## Setting it up — who does what

Rule: Claude never types, copies or reads a password, key or token. Those steps are the
owner's. Everything else Claude does in the dashboards on request.

**Why no existing entry is edited.** The first plan was to limit each existing secret to
Production and add separate Preview values. Vercel's edit form for a secret shows an empty
value box, accepts a save with it empty, and its history only says "edited". On 12-19 a
throwaway variable was used to test this (created, edited, deleted); the test could not prove
that the stored value survives a scope-only save. A wrong guess would blank a production
secret at the next deploy, so no existing entry is touched. Instead the `staging` branch gets
its own values: Vercel documents that a branch-specific Preview variable overrides other
Preview variables with the same name. Other branch previews still receive the production
secrets, but the code guard stops them from opening the production database.

**Done by Claude on 12-19**
- Added `HOURS_SCHEDULE` (always open) and `LAST_ORDER_LEAD_MIN` = `0`, Preview only.

**Order of work from here**

1. Code in this change is validated, committed, and pushed as branch `staging` (owner's OK
   needed for the push). Its first build is EXPECTED TO FAIL: the guard sees the production
   database name on a Preview build. That failure is the guard working.
   **DONE 2026-12-20:** commit `951b9b2` on `chore/staging-env`, pushed to GitHub as
   `staging` (owner: "yes, commit and push staging"). Vercel built a Preview for it and
   reported **failure**, as expected; production stayed on `3228278` and healthy. Vercel's
   own build log was not read (browser not signed in). The same commit built locally as a
   Preview fails with the guard's message when the database is named `gingercuisine` and
   builds when it is named `gingercuisine_staging`.
2. Owner signs in to Atlas and Upstash in Chrome.
3. Atlas: **prepared by Claude on 12-19** — the Add New Database User form is filled
   (username `gc_staging`, description, `readWrite` on `gingercuisine_staging`, collection
   blank) and left open in a Chrome tab. **Owner** scrolls up in that form, clicks
   Autogenerate Secure Password, copies it, clicks Add User. If the tab has expired, the
   same four values re-create it in a minute.
   **DONE 2026-12-20:** the form had expired, so Claude re-filled it (no password) and the
   owner clicked Autogenerate, Copy and Add User. The users list shows `gc_staging`, SCRAM,
   `readWrite@gingercuisine_staging`, next to the unchanged `tvtrvn`.
4. **Owner** builds the staging database address: the production address with three changes —
   user `gc_staging`, the new password, database name `gingercuisine_staging` after the
   last `/`. Template without the password (host and options read from `.env.local`,
   nothing secret): `mongodb+srv://gc_staging:PASTE_PASSWORD_HERE@cluster0.fsa4mt2.mongodb.net/gingercuisine_staging?appName=Cluster0`
5. Upstash: **no step.** Staging reuses the production Redis values it already inherits
   (rate-limit counters only). A separate staging Redis was NOT created: the account's plan
   reads "Pay as You Go" and a new database could be billable. Owner's call later.
6. Vercel → Environment Variables → Add, Environments = Preview → branch `staging`:
   - Claude adds: `NEXT_PUBLIC_SITE_URL` = the staging address; `RESEND_API_KEY` =
     `disabled-on-staging` (a placeholder, so staging sends no email).
     **DONE 2026-12-20** (owner's OK), both type Config, scope "Preview · staging" only.
     Vercel marks `RESEND_API_KEY` "Needs Attention" because the name looks like a secret;
     the value is the placeholder. Both redeploy toasts were dismissed.
   - How the form behaves (seen 12-20): the Environments box starts on **Production**.
     Open it → Preview Branches → tick `staging` → back → Environments → **untick
     Production**. It must read just `staging` before Save. "Add new variable" puts
     several keys in one form with one Environments choice.
   - **Owner** adds, as Secret: `DATABASE_URL` (from step 4), `DASHBOARD_PASSWORD` (a new
     one, not the real one), `DASHBOARD_SESSION_SECRET` (new random text, 32+ characters).
     **DONE 2026-12-20:** Claude filled the three key names and the scope, the owner
     entered the values and saved. All three show as Secret, "Preview · staging". The eight
     "Production and Preview" entries are unchanged and no production deployment followed.
7. Vercel → Domains: Claude adds `gingercuisine-staging.vercel.app`, assigned to branch
   `staging`. **DONE 2026-12-20:** Preview, branch `staging`; it shows "No Deployment" and
   answers 404 until the first good `staging` build. Vercel's own log for the failed first
   build was read the same day: it stopped on the guard's message, as designed.
   `STAGING_URL` is already in this worktree's `.env.local` (Claude, 12-20).
8. Vercel → Deployment Protection → Protection Bypass for Automation: **owner** creates the
   secret and adds one line to `.env.local` on this Mac:
   `VERCEL_AUTOMATION_BYPASS_SECRET=<that secret>`, plus
   `STAGING_URL=https://gingercuisine-staging.vercel.app`.
9. Claude redeploys the `staging` preview, checks names and scopes (never values), runs
   `npm run e2e:staging`, and looks at staging at 375 / 768 / 1280.

**Later hardening (optional):** limit the existing secrets to Production. Do it only together
with a staged production deploy that proves the values survived.

**Optional, 2 minutes:** Storage → a Blob store `gingercuisine-staging` connected to Preview
only. Until then staging's photo uploads land in the production store (files only).

---

## Build brief (P2 — Sonnet builder)

Production site with real customers. Work ONLY in this worktree
(`/Users/thinh/Desktop/WORKSPACE/GingerApps/gingercuisine-stg`, branch `chore/staging-env`,
cut from main 3228278). NEVER touch `../gingercuisine-app` (uncommitted promo work).
No `git commit`, `git push`, `git stash`. No new dependencies. Do not spawn agents.
Read `~/.claude/CLAUDE.md` for the coding standards (simple first; no speculative options).

**Do not edit these files** (they carry uncommitted edits in the other checkout and any change
here would conflict): `AGENTS.md`, `CLAUDE.md`, `walkthrough.md`, `docs/HANDOFF.md`,
`docs/NEXT_SESSION_PROMPT.md`, `instrumentation.ts`, `lib/config.ts`, `lib/email.ts`,
`lib/orderStore.ts`, `lib/pricing.ts`, `lib/rateLimit.ts`, `lib/types.ts`,
`lib/validation.ts`, `prisma/schema.prisma`, `e2e/orders.spec.ts`, anything under
`components/order`, `components/cart`, `components/dashboard`, `app/api`,
`app/(site)/order`.

Blast radius already checked (GitNexus, upstream of `lib/prisma.ts`): MEDIUM, 6 direct
importers, 27 total. The change there must be purely additive.

### Slices (TDD: write each test first and see it fail)

1. **`lib/dbGuard.ts` (new, pure, no imports from the app) + `lib/dbGuard.test.ts`**
   - `dbNameFromUrl(url: string | undefined): string | null` — the path segment after the
     host, before `?`. `null` for undefined, empty, unparseable, or no database segment.
     Must handle `mongodb://` and `mongodb+srv://`, credentials with special characters
     that are percent-encoded, and query strings.
   - `PRODUCTION_DB_NAME = "gingercuisine"`.
   - `assertPreviewNotOnProductionDb(vercelEnv: string | undefined, databaseUrl: string | undefined): void`
     — throws an Error with a clear message when `vercelEnv === "preview"` and the name is
     `PRODUCTION_DB_NAME`. Does nothing in every other case (production, development,
     undefined env, staging name, e2e name, unparseable URL).
   - `assertE2eDatabase(url: string | undefined): void` — throws unless the name ends in
     `_e2e`.
   - The error messages must never contain the URL or any part of the credentials; name the
     database only.
   - Tests, in this order: degenerate inputs → happy paths → variations → the throw cases.
     Include a test that the thrown message does not contain a password placed in the URL.
2. **`lib/prisma.ts`** — call
   `assertPreviewNotOnProductionDb(process.env.VERCEL_ENV, process.env.DATABASE_URL)` once,
   before the client is constructed. Nothing else changes in that file.
3. **`e2e/reset-db.setup.ts`** — keep the existing skip when the variable is unset; when it
   is set, call `assertE2eDatabase(url)` before any delete.
4. **Staging marker** — new `components/StagingMarker.tsx` (server component, no client JS)
   rendered from `app/layout.tsx` only when `process.env.VERCEL_ENV === "preview"`. A small
   fixed pill, top centre, text `STAGING · test site`, `pointer-events: none`, high
   z-index, must not shift layout or cover the logo or the menu button at 375 px. Amber
   background with dark text at WCAG AA contrast (compute it). `aria-hidden` is wrong here:
   give it `role="status"`. Because `VERCEL_ENV` is not set locally, also accept
   `process.env.STAGING_MARKER_PREVIEW === "1"` so it can be seen in a local run; that
   variable is for local checks only.
5. **Hosted smoke** — new `playwright.staging.config.ts` (`testDir: "./e2e/hosted"`,
   `testMatch: /.*\.smoke\.ts/`, no `webServer`, 1 worker, no retries) and
   `e2e/hosted/staging.smoke.ts`. Base URL from `STAGING_URL` (load `.env.local` the way
   `playwright.config.ts` does). The config must throw before any test when `STAGING_URL`
   is missing, or its hostname is one of `www.gingercuisine.ca`, `gingercuisine.ca`,
   `gingercuisine.vercel.app`, `gingercuisine-app.vercel.app`. When
   `VERCEL_AUTOMATION_BYPASS_SECRET` is set, send `x-vercel-protection-bypass: <secret>`
   and `x-vercel-set-bypass-cookie: true` as extra HTTP headers; never log the secret.
   Tests: (a) home returns 200 and shows the staging marker; (b) `/menu` shows at least one
   "Add to cart"; (c) add the first item, open checkout, fill name `Staging Smoke` and
   phone `4165550134`, submit, land on a page whose heading is "Thank you for your order";
   (d) `POST /api/order` with `Origin: https://evil.example` returns 403.
   On mobile the checkout is a sheet opened by the "Open checkout" button; use the desktop
   viewport where the form is on the page. Look at `e2e/*.spec.ts` for the selectors that
   already work.
   The main suite must not pick these files up, and vitest must not either (it already
   excludes `e2e/**`).
6. **`package.json`** — add script `"e2e:staging": "playwright test -c playwright.staging.config.ts"`.
   No other change.

### Verify before reporting

`rm -f .next/dev/lock` · `npx tsc --noEmit` · `npx eslint .` · `npx vitest run` ·
`npm run build` · `npx playwright test` — every command, with exit codes captured as
`cmd > file 2>&1; echo $?` into
`/private/tmp/claude-501/s/865655585829/scratchpad/stg/` (node_modules is missing here: run
`npm ci` first). Baseline to match or beat: tsc 0 · eslint 0 errors (3 known warnings) ·
vitest 94 + your new tests · build 0 · playwright 24/24. Also run
`STAGING_URL=https://www.gingercuisine.ca npx playwright test -c playwright.staging.config.ts`
and confirm it refuses to start.

### Report (max 40 lines)

Files added / changed with one line each · the test list for `dbGuard` · the gate table with
exit codes and counts · the refusal output for the production host · the computed contrast
ratio of the marker · `git status --porcelain` · anything you could not do or were unsure
about, stated plainly. No ship verdict.

## Validator brief (Sonnet, adversarial — a different agent from the builder)

Same binding rules; no source edits except the temporary mutations below, each reverted
immediately (`git diff` must be identical before and after; prove it with a hash).
Logs prefix `v-` in the same folder. Attack list, evidence for every item:

1. `git status --porcelain` lists only files the brief allows; none of the "do not edit"
   files changed; `package.json` differs by exactly one script line; no new dependency.
2. Guard correctness: for each of these, state what `assertPreviewNotOnProductionDb` does
   and whether a test pins it — preview + `…/gingercuisine?x=1`; preview +
   `…/gingercuisine_staging`; preview + `…/gingercuisine_e2e`; preview + `…/Gingercuisine`
   (case); preview + `…/gingercuisine/` (trailing slash); preview + URL with `@` or `/`
   percent-encoded in the password; preview + undefined; production + `…/gingercuisine`;
   undefined env + `…/gingercuisine`. Is there any URL shape that reaches the production
   database on Atlas while slipping past the name check? Say so if yes.
3. Mutation checks (each must make at least one test fail, then revert): remove the call in
   `lib/prisma.ts`; change `=== "preview"` to `!== "preview"`; change the `_e2e` suffix to
   `e2e`; make `dbNameFromUrl` return the host instead of the name. A mutation that
   survives is a finding. Note: a missing test for the `lib/prisma.ts` call site is
   expected to be the weak point; report exactly what covers it.
4. Leak check: no thrown message or log line can contain credentials. Try a URL whose
   password contains the database name.
5. The marker: rendered only for `VERCEL_ENV === "preview"` or the local preview variable;
   absent from a normal production build (`npm run build && next start` on port 3013 with
   the test database exported from `TEST_DATABASE_URL`, then grep the HTML); present when
   started with `STAGING_MARKER_PREVIEW=1`. `pointer-events: none`. Contrast ≥ 4.5:1,
   computed by you.
6. Hosted smoke safety: refuses each of the four production hostnames and a missing
   `STAGING_URL`; also try `https://WWW.GINGERCUISINE.CA`, a trailing dot, and a URL with a
   path. The bypass secret is never printed. The main `npx playwright test` still runs
   exactly 24 tests; `npx vitest run` does not collect the smoke file.
7. Full gate from a clean `npm ci`: tsc · eslint · vitest · build · playwright, exit codes
   and counts.

Report (max 60 lines): verdict PASS / FAIL; BLOCKING then MINOR findings with evidence;
the mutation table; the gate table; what you could not verify.

## Results (2026-12-19)

**Builder (Sonnet):** all six slices built test-first; gate green (tsc 0 · eslint 0 errors /
3 known warnings · vitest 105 · build 0 · playwright 24/24).

**Validator (Sonnet, adversarial, separate agent): PASS, no blocking finding**, with seven
gaps. Demonstrated: a Preview build with the production database name FAILS at build time
with the guard's message (`lib/prisma.ts` is imported during page-data collection); the same
build with `gingercuisine_staging` succeeds. Marker absent from a normal production build,
present with the local preview variable, contrast 10.48:1, no overlap > 1 px with any link,
button or the logo at 375 / 768 / 1280.

**Adjudication (orchestrator) and fixes, each with a test that failed first:**

| # | Finding | Ruling | Fix |
|---|---|---|---|
| 1 | Removing the guard call in `lib/prisma.ts` broke no test | ACCEPTED | `lib/prisma.test.ts` imports the module as a Preview with the production name and expects the throw |
| 2 | A trailing newline, space or `%00` made the name differ, so the guard passed | ACCEPTED (critical) | `dbNameFromUrl` strips whitespace and control characters from the URL and from the decoded name |
| 3 | `assertE2eDatabase` could echo part of a password from a malformed URL | ACCEPTED | the message echoes nothing parsed from the URL |
| 4 | Marker is baked at build time on static pages | ACCEPTED as documented | **Never promote a Preview deployment to Production** |
| 5 | Production-host check was a deny-list; `…ca..` slipped through | ACCEPTED | `lib/stagingHost.ts`: allow-list, only `*.vercel.app` preview hosts that are not production aliases |
| 6 | Playwright extra headers would send the bypass secret to third-party origins | ACCEPTED | the header is added by a route handler for the staging host only |
| 7 | No test for encoded credentials + production name | ACCEPTED | added to the hardening test |

Not automated: the `assertE2eDatabase` call in `e2e/reset-db.setup.ts`. Checked by hand:
`TEST_DATABASE_URL=mongodb://127.0.0.1:1/gingercuisine npx playwright test --project=setup`
exits 1 with "Refusing to wipe".

**Re-check of the fixes (Haiku, scripted, separate agent):** mutations M1–M5 KILLED (guard
call removed; URL not cleaned; decoded name not cleaned; name echoed; allow-list removed).
M6 (strip one trailing dot instead of all) SURVIVED: with an allow-list the trailing-dot
strip changes no refusal, so the strip was deleted. The same run caught a type error the
orchestrator's own fix had introduced in `e2e/hosted/staging.smoke.ts` (tsc and build
failed); fixed by typing the header object.

**Own eyes (orchestrator):** the marker screenshots at 375 / 768 / 1280: amber pill, top
centre, clear of the logo, the menu button and the navigation text.

**Limits declared:** the hosted smoke tests have never run against a real staging host; the
guard only knows the production database by its name `gingercuisine` (a production database
reached under another name would not be caught); Atlas and Upstash settings were not read.

**Final gate on the final tree (12-19):** tsc 0 · eslint 0 errors / 3 known warnings ·
vitest 114/114 (12 files) · build 0 · playwright 24/24 · `e2e:staging` refuses
`https://www.gingercuisine.ca..` and lists 4 tests for the staging address.

### Re-check before the commit (2026-12-20, new session)

- Full gate re-run on the tree as handed over: tsc 0 · eslint 0 errors / 3 known warnings ·
  vitest 114/114 · build 0 · playwright 24/24. Tree fingerprint identical before and after.
- **Finding 8 (orchestrator's own read): the host check accepted a production address.**
  Every production deployment also has a generated address of the form
  `gingercuisine-<hash>-<team>.vercel.app`. It ends in `.vercel.app` and is not in the
  production list, so `assertStagingUrl` accepted the live deployment's own address (tried
  on 12-20 with the real one; without a login it redirects to Vercel sign-in, which the
  automation bypass secret would get through). The June–July branch previews have the same
  shape and run on the production database. With `STAGING_URL` pointed at one of those, the
  order test would have placed a "Staging Smoke" order in production. **ACCEPTED.** Fix: the
  order test now requires the STAGING marker on the page before it fills the form. The
  marker only renders on a Preview build of this code, and that build carries the database
  guard.
- **Validation (Sonnet, a separate agent)** on a local dev server on the e2e database,
  through a temporary config (the real one refuses every non-`*.vercel.app` host):
  marker on → 4 of 4 pass, the first time these tests ran against any server. Marker off →
  the order test fails at the marker line, alone or in the full run, and no order is
  created. Fix removed, marker off → the order test passes and an order is created, so the
  new line is what blocks it. File restored (sha256 identical); tree fingerprint identical.
- Two validator notes, **REJECTED** with reasons: (a) the match is `role="status"` plus the
  text "STAGING", so another status element containing that word would satisfy it; on
  `/order` the only candidate is the cart message that shows a menu item's name, and no
  item carries that word. (b) `STAGING_MARKER_PREVIEW=1` on a production deployment would
  show the marker. That variable is for local runs only: **never add it in Vercel.**
- **Final gate on the final tree (12-20):** tsc 0 · eslint 0 errors / 3 known warnings ·
  vitest 114/114 (12 files) · build 0 · playwright 24/24 · `e2e:staging` refuses
  `https://www.gingercuisine.ca` and a missing `STAGING_URL`, and lists 4 tests for the
  staging address. Only this section was written after that gate.
- Still not done: the hosted smoke tests have not run against a real Vercel preview.

**Finding for later (not part of this change):** production connects to Atlas as the only
database user, an `atlasAdmin`. A least-privilege production user (`readWrite` on
`gingercuisine` only) would limit the damage of a leaked address. It means changing the
production `DATABASE_URL`, so do it only with a staged production deploy that proves the
new value works before it takes traffic.

