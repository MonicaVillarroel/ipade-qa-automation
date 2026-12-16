# rlm-run — Zone A (portable)

| | |
|---|---|
| **Tier** | 3 |
| **May import** | rlm-contracts, rlm-infra, rlm-platform, rlm-discovery, rlm-runtime, rlm-baseline |
| **provenConsumers** | 1 |

Orchestration: single run, bulk fan-out, resume, progress, SSE.

Bulk is not a second engine — it is this module fanning out the same single-run path.
A bulk-only comparator or reader would be a design defect.

---

**Zone A rule.** No client name, no absolute local path, no hardcoded product code —
anywhere, including comments and fixtures. Must run against any authenticated RLM org.
A client-specific `if` here is a missing port: see [ports](../rlm-contracts/src/ports/).

Dependency law: [docs/MODULE-MAP.md](../../docs/MODULE-MAP.md) · enforced by `npm run dep:check`
