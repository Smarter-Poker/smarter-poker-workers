## Summary

<!-- What this pull request changes and why. -->

## Tests

<!-- What you ran, with counts. -->

## Security review:

<!-- REQUIRED when this pull request touches a path listed in .github/CODEOWNERS
(migrations, auth and sessions, money, workflows, headers, engine settlement,
lockfiles). The sensitive-paths-reviewed check fails without it. Name what you
checked: who can call the changed code, what it can move or expose, which
grants, policies or guards apply, and which test proves the refusal. Leave the
section out (or write "not applicable") only when no listed path is touched. -->

<!-- INDEPENDENT REVIEW (2026-12-11): for money, sign-in / sessions / second
factor, roles and permissions, .github/, the CI guardrails, and migrations whose
change touches those, the section above is not enough. A DIFFERENT agent session
(not the one in this PR's Claude-Session / Agent-Session commit trailers) reads
the diff and comments, on its own line:
  Independent security review: ACCEPT <current head SHA> - session <its session id>
Every push needs a fresh review of the new head; then re-run the job. Active
outage only: "Emergency security review override: <head SHA> - <what is down
and why it cannot wait>" passes and is recorded with who used it; the
independent review is still owed afterwards. Rules:
scripts/ci/independent-security-review.mjs. -->
