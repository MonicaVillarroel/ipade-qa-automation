# rlm-report — Zone A (portable)

| | |
|---|---|
| **Tier** | 0 |
| **May import** | rlm-contracts |
| **provenConsumers** | **3** |

Renderer — html / json / yml, the frozen ih-format. Takes a finished result object;
knows nothing about SOQL or orgs.

The most extractable asset in this repo (3 proven consumers). One renderer for API and UI
runs alike — `method: "UI" | "API"` swaps labels only. Format is a **frozen spec**:
[docs/spec/report-format.md](../../docs/spec/report-format.md).

---

**Zone A rule.** No client name, no absolute local path, no hardcoded product code —
anywhere, including comments and fixtures. Must run against any authenticated RLM org.
A client-specific `if` here is a missing port: see [ports](../rlm-contracts/src/ports/).

Dependency law: [docs/MODULE-MAP.md](../../docs/MODULE-MAP.md) · enforced by `npm run dep:check`
