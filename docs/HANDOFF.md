# Gingercuisine — project handoff (state anchor)

Last full update: **2026-08-18**. This is the single resume anchor for the
project. A fresh session should read this file first, then only what it
points at. Companion master prompt: `docs/NEXT_SESSION_PROMPT.md`.

## What this is

Live pickup-ordering site + staff tablet dashboard for Ginger Cuisine
(family Vietnamese restaurant, 546 Church St, Toronto). Pay in person —
**never add online payment**. Real customers, real orders: every push to
`main` deploys production.

## Production identity (ops truth — the repo can't tell you this)

- Serving host: **www.gingercuisine.ca** (apex redirects to www; a bare curl
  of the apex shows only "Redirecting…" — always `curl -L`). Also at
  gingercuisine.vercel.app. CSRF anchor host = www (verified live).
- Infra accounts (Vercel/Atlas M0/Upstash) live on **thinhvt99@gmail.com**;
  GitHub is **tvtrvn**. Weekly Mon-noon-UTC cron heartbeat keeps Atlas +
  Upstash free tiers alive.
- Vercel builds ~60–90s after push; verify a deploy flipped by HTML hash
  change + `GET /api/order/availability` health, both with `-L`.
- Branch protection on main shows a "bypassed rule violations" notice on
  every push — expected, not an error.

## Current state (2026-08-18)

- `main` == `origin/main` == **a0c6bd9**, working tree clean, all deploys
  live. Branch `upgrade/deferred-majors-jul17` == main (historical, safe to
  delete).
- Gate baseline: tsc clean · eslint clean (rule `react-hooks/
  set-state-in-effect` at **error**, 5 justified per-line disables) ·
  **94/94 vitest** · prod build · **24/24 Playwright e2e**.
- npm audit: one moderate (Next's vendored postcss<8.5.10, build-time only,
  unfixable at latest stable) — accepted.

## Deploy history (this cycle)

| Commit | Date | What |
|---|---|---|
| 1716430 | 07-11 | Full audit upgrade: CAS status guard (409 on tablet races), sessionStorage cart, menu Customize disclosure, checkout polish, corrupt-itemsJson resilience |
| 2718f9f | 07-12 | e2e hours pinned, footer clearance, in-range deps |
| 401a88f | 07-16 | Notes on every food meal item (excl. drinks/desserts/sides) |
| 0ce8e8b | 07-17 | SECURITY: next 16.2.10 (~19 advisories cleared) + react 19.2.7 |
| 91e6afd | 07-17 | Lint rule to error, Resend 6 (+failure logging), Zod 4 |
| 0215891 | 07-24 | Soup pricing law: Large +$1.45, seafood/oxtail +$2.00 |
| a0c6bd9 | 08-04 | Background-tab ring (worker ticker) — **ACCEPTED by owner 08-18: "tested on desktop and it rings"** |

## Operating rules that bind this repo

- **Fable Playbook at strictest** (`~/.claude/rules/fable-playbook.md`):
  build → separate adversarial validator → adjudicate → own-eyes QA at
  375/768/1280 → merge. Builder ≠ validator, always.
- **Every push needs explicit user authorization at that moment** — approval
  never carries over between pushes.
- Gate commands (all must pass before any merge):
  `npx tsc --noEmit` · `npx eslint .` · `npx vitest run` · `npm run build` ·
  `npx playwright test` (hours are pinned in playwright.config.ts so the
  money-path specs never time-skip; needs TEST_DATABASE_URL from .env.local;
  config hard-guards against prod DB).
- Quirks: kill stale `.next/dev/lock` before e2e (a dead dev server blocks
  Playwright's webServer); pipes eat exit codes — `cmd > file; echo $?`;
  GitNexus impact-before-edit + detect_changes-before-commit per CLAUDE.md.
- Preview tooling: `desktop` preset does NOT widen the viewport — pass
  explicit 1280×800; measure layout via getBoundingClientRect, not
  screenshots.

## Business rules encoded in tests (the tests ARE the law — don't re-derive)

- **Soup pricing** (`data/menu.test.ts`, mutation-checked): small→Large
  upgrade +$1.45 for every soup EXCEPT tom-yum-seafood and
  pho-oxtail-beef-balls at +$2.00.
- **Notes eligibility** (`MenuPageClient.tsx` `allowsNotes`): every food meal
  item gets a notes field (options or not); drinks/desserts/sides never do.
- **Order status transitions**: any transition allowed ("Reopen as new" is a
  feature) but stale writes are CAS-rejected with 409 + resync
  (`lib/orderStore.ts` `expectedStatus`).

## Accepted risks (documented — do NOT re-flag)

$0 sandbox email (owner-only delivery; customers use live tracking) ·
in-memory dashboard/availability rate limiters (off Redis to protect the
Upstash free tier) · static menu.ts base catalog + DB overrides · single
shared staff password · itemsJson-as-string · vendored-postcss moderate.

## Hard blocks (evidence recorded — do NOT re-attempt without new facts)

- **Prisma 7**: no MongoDB path exists in the v7 runtime (url removed from
  schema; Mongo client constructor takes only SQL adapters or paid
  Accelerate; `@prisma/adapter-mongodb` is a 404). Stay on maintained 6.x.
  Evidence: `docs/DEFERRED_PLAN-2026-07-17.md`.
- **ESLint 10**: eslint-plugin-react (latest) uses a removed API, peers
  ≤^9.7. Recheck when it peers ^10.
- **TS 7 / @types/node 26**: closed out-of-value / runtime-mismatch (Node 20).

## Open items

1. **Side-soup Large upgrade is +$1.00** — deliberately NOT folded into the
   $1.45 soup law (different product line). Owner was asked 07-24, no answer
   yet. One-line change + test update if he says yes.
2. **iPad background ring**: iOS Safari suspends backgrounded tabs — the
   worker-ticker ring is desktop-only by physics. If the owner ever wants the
   iPad to ring while Safari is backgrounded → that's a **Web Push
   notification feature** (service worker + permission flow), a separate
   scoped project. Not a bug.
3. Branch `upgrade/deferred-majors-jul17` can be deleted (== main).

## File map (where things live)

- `walkthrough.md` — canonical architecture deep-dive (kept truthful through
  all changes above).
- `docs/AUDIT-2026-07-11.md` — the audit round: findings, rejected claims
  (phone-search E.164 refutation), deferred list v1.
- `docs/DEFERRED_PLAN-2026-07-17.md` — the majors loop: slice log, NO-GO
  evidence, final state.
- `components/dashboard/backgroundTicker.ts` — worker ticker (poll + alarm).
- Auto-memory `project_gingercuisine` — ops truth + session history; this
  file is its on-disk anchor.
