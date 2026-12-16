# rlm-platform — Zone A (portable)

| | |
|---|---|
| **Tier** | 1 |
| **May import** | rlm-contracts |
| **provenConsumers** | 1 |

Static platform knowledge: per-release API contract (R262…), the **18-axis registry**
(object, canonical key, fields, dependencies), RLM object model.

Adding an axis is a registration here — the comparator never changes.

---

**Zone A rule.** No client name, no absolute local path, no hardcoded product code —
anywhere, including comments and fixtures. Must run against any authenticated RLM org.
A client-specific `if` here is a missing port: see [ports](../rlm-contracts/src/ports/).

Dependency law: [docs/MODULE-MAP.md](../../docs/MODULE-MAP.md) · enforced by `npm run dep:check`
