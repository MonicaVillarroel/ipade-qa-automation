# rlm-contracts — Zone A (portable)

| | |
|---|---|
| **Tier** | 0 |
| **May import** | nothing |
| **provenConsumers** | all |

Types, schemas and port interfaces. **Zero runtime code** — the moment this module
executes something, every tier-0 seam collapses. Also owns `paths.ts`: the single place
artifact path strings exist (see [DATA-LAYOUT](../../docs/DATA-LAYOUT.md)).

---

**Zone A rule.** No client name, no absolute local path, no hardcoded product code —
anywhere, including comments and fixtures. Must run against any authenticated RLM org.
A client-specific `if` here is a missing port: see [ports](../rlm-contracts/src/ports/).

Dependency law: [docs/MODULE-MAP.md](../../docs/MODULE-MAP.md) · enforced by `npm run dep:check`
