# rlm-discovery — Zone A (portable)

| | |
|---|---|
| **Tier** | 2 |
| **May import** | rlm-contracts, rlm-infra, rlm-platform |
| **provenConsumers** | 1 |

**Read-only.** Phase 0 probe (LIVE/EMPTY/ABSENT) → Phase 1 describe → Phase 2 scope →
Phase 3a read-catalog. Writes a capture (see DATA-LAYOUT §1).

Nothing here may mutate an org. That is a safety boundary, not a topical one.

---

**Zone A rule.** No client name, no absolute local path, no hardcoded product code —
anywhere, including comments and fixtures. Must run against any authenticated RLM org.
A client-specific `if` here is a missing port: see [ports](../rlm-contracts/src/ports/).

Dependency law: [docs/MODULE-MAP.md](../../docs/MODULE-MAP.md) · enforced by `npm run dep:check`
