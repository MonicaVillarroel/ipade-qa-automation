# rlm-ui-test — Zone A (portable)

| | |
|---|---|
| **Tier** | 3 |
| **May import** | rlm-contracts, rlm-infra |
| **provenConsumers** | 1 |

Playwright: page objects, SF Lightning drivers, runner. Renders through `rlm-report`
like every other run.

---

**Zone A rule.** No client name, no absolute local path, no hardcoded product code —
anywhere, including comments and fixtures. Must run against any authenticated RLM org.
A client-specific `if` here is a missing port: see [ports](../rlm-contracts/src/ports/).

Dependency law: [docs/MODULE-MAP.md](../../docs/MODULE-MAP.md) · enforced by `npm run dep:check`
