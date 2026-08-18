# Master prompt — gingercuisine (paste into a fresh session)

---

Working on `GingerApps/gingercuisine-app` — the LIVE production pickup site
for Ginger Cuisine (www.gingercuisine.ca, real customers).

**Read `docs/HANDOFF.md` first** — it is the state anchor: production facts,
deploy history, accepted risks, hard blocks (Prisma 7 / ESLint 10 — do not
re-attempt), business rules encoded in tests, and open items. Trust it over
assumptions; verify anything time-sensitive with `git log` and a `curl -L`
health check.

Rules of engagement (non-negotiable):
- Push to main = production deploy. Ask me before EVERY push.
- Branch first; full loop per the Fable Playbook (builder ≠ validator,
  own-eyes QA at 375/768/1280 before merge).
- Full gate before any merge: `npx tsc --noEmit && npx eslint . &&
  npx vitest run && npm run build && npx playwright test`
  (kill stale `.next/dev/lock` first; e2e hours are pinned so the money-path
  specs always run).
- GitNexus: `impact` before editing symbols, `detect_changes` before commits.
- Never add online payment. Never re-flag the accepted risks listed in the
  handoff. Money math and menu business rules live in tests — change the
  test WITH the rule, mutation-checked.

Current open queue (details in HANDOFF §Open items):
1. Side-soup Large +$1.00 → fold into the $1.45 law? (awaiting my answer)
2. iPad background ring = Web Push feature, only if I ask for it
3. Delete stale branch `upgrade/deferred-majors-jul17`

Task: <FILL IN>

---
