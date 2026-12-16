# rlm-baseline — Zone A (portable)

| | |
|---|---|
| **Tier** | 2 |
| **May import** | rlm-contracts |
| **provenConsumers** | 1 |

freeze → compare → severity → verdict. **Pure logic over `Row[]` — never opens a
connection**, which makes it fully testable from fixtures.

One generic UNION comparator for all 18 axes. `NEW ≠ PASS`: a new row is unverified,
not passing.

---

**Zone A rule.** No client name, no absolute local path, no hardcoded product code —
anywhere, including comments and fixtures. Must run against any authenticated RLM org.
A client-specific `if` here is a missing port: see [ports](../rlm-contracts/src/ports/).

Dependency law: [docs/MODULE-MAP.md](../../docs/MODULE-MAP.md) · enforced by `npm run dep:check`
