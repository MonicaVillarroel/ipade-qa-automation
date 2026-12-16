# rlm-check — read-only checks

One question about an org's configuration, answered with a verdict decided by code.

- A check (`src/kinds/*.ts`) receives an `OrgReader` — one method, `query` — and its input. Nothing else.
- `reader.ts` is the only file that talks to an org: GET requests to `query` and `tooling/query`.
- `run.ts` reads the input, runs the check and refuses a result that is not a verdict.
- The API budget is guarded one tier up, by `runOrgCheck` in `rlm-run`.

Read-only is enforced against mistakes, not against code written to evade the checks: an import allow-list
for `src/kinds/` in the dependency gate, and a syntax-tree test for ambient transports. See
`docs/MODULE-MAP.md`.
