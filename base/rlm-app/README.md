# rlm-app — Zone A (portable)

| | |
|---|---|
| **Tier** | 4 |
| **May import** | any base/* |
| **provenConsumers** | 1 |

Delivery: the HTTP server (`node:http`, no Express — MODULE-MAP says why) + CLI. The only module
allowed to know everything.

Inside `src/`, split by **responsibility**, not only by route:

| Path | Holds |
|---|---|
| `server.ts` | HTTP glue only — the routing table, `sse` / `json` / `serveFile` / `readBody`, the 501 and 404 tables, the server's own lifecycle (`/api/health`, `/api/operations`, `/api/restart`). A route parses the request, names one operation, writes the answer. |
| `routes/` | The streaming handlers that hold a response open for minutes — the API run, the UI run, the sweep, the two logins, `org:add`. Each takes a context object passed in and sends SSE frames. |
| `services/` | The dashboard's operations that are not HTTP — run History and the Recycle Bin over `reports/` (`history`, `trash`, `reports`), the org registry and its live probes (`orgs`), views over a capture (`capture-views`), the etalon listing (`baselines`), site fixtures (`locations`), the persona and scenario lists, Account search, build staleness (`build`), path safety (`safe-path`). Plain functions over explicit dependencies; each with its own unit test over a temp directory or a fake. |
| `public/` | The static UI — a frozen spec, see below. |

A second route or a script that needs an operation calls the service; it never re-implements it.

UI design is a **frozen spec**:
[docs/spec/ui-design-system.md](../../docs/spec/ui-design-system.md).
The report and the dashboard are two separate frozen systems — never blend them.

---

**Zone A rule.** No client name, no absolute local path, no hardcoded product code —
anywhere, including comments and fixtures. Must run against any authenticated RLM org.
A client-specific `if` here is a missing port: see [ports](../rlm-contracts/src/ports/).

Dependency law: [docs/MODULE-MAP.md](../../docs/MODULE-MAP.md) · enforced by `npm run dep:check`
