# Known defects

Found, confirmed against the code, and not yet fixed — in `base/` and `scripts/`, the half that ships to
every engagement. Each entry says what a person acting on the tool would get wrong, so the list is ordered
by that rather than by size.

Nothing here names a client, an org or an instance. A project keeps its own copy of this file; when it
closes an entry, the entry moves to *Closed* below with the commit that closed it.

---

## Open

### 1. The `.mjs` gates are outside every type-check

`tsconfig.json` covers `scripts/**/*.ts` and `allowJs` is off, so the `.mjs` entry points — among them
`test-dependency-law`, `run-tests`, `tree`, `doctor`, `setup`, `launch` and `template-export` — are in no
program, and `dep:check` cruises `.ts` files only. Their sole coverage is the test suite. Turning on
`checkJs` for them is real work, not a flag flip.

### 2. An interrupted run is classified, not retried

A session the org ends mid-run is its own verdict (INTERRUPTED), its own report state and its own bulk
bucket. What ARCHITECTURE's *Reliability* section describes beyond that does not exist: re-issue the token,
rerun the scenario, and call it INTERRUPTED only when the retries are spent.

### 3. Whether a client-credentials token works as a `sid` cookie is unmeasured

The UI door sets the CLI's access token as the session cookie and Lightning renders. An External Client
App's client-credentials token has never been tried the same way. Needs an ECA to measure.

### 4. UI concurrency is measured on ONE org, so the UI cap cannot move yet

`npm run ui:sessions` measured 5 contexts on one session, 50 navigations, 0 evictions, 0 login rows — on
one org. PORTABILITY's rule is two orgs. `PlaneCaps.ui` stays 1 until a second org is measured.

### 4a. Login-As personas — two things the build does not do yet

- **A persona session is never ended by the tool.** Closing the browser that made it does not end it (measured — it
  keeps serving the API), and nothing logs it out or revokes it afterwards, so it lives until the org's session
  timeout. Ending it is the next step: a revoke of the minted session, measured to leave the operator's own CLI
  session alive, before it is claimed.
- **Shared QA users have no team-wide lock.** On an org with `personaAccess`, several operators act as the same QA
  user. `IdentityGuard` and the run locks are one machine's; two colleagues running under one role on one sandbox at
  once are not stopped. Serialize by hand until a shared lock exists.

### 5. Smaller, each confirmed

- The `.env` scope guard never executes: it calls `/api/core/discover-scope`, a declared 501, so `r.ok`
  is false on every call.
- The header's Reauth button posts to `/api/sandboxes/<alias>/connect`, which answers 501 by design; the
  operator sees a failure and the `because` that carries the actual fix is discarded.
- `limSessionCalls` is never served, so the status strip permanently reads "Session 0 calls" — a number
  presented as measured that is a constant. Serve it or drop the slot.
- `UiRunRequestBody.quantity` is accepted and discarded, while the file's header says the body matches
  the form field for field.
- `runtime.json` is in the DATA-LAYOUT capture contract and is never written or read.
- `Ctrl+C` on `npm run launch` while a run is in flight exits the server without stopping or cleaning up
  that run (`scripts/serve.ts` closes and exits on SIGINT/SIGTERM). The ledger keeps the trail, so
  `npm run cleanup` removes the records — but nothing says so at the moment it happens. The UI's Stop
  cleans up; the signal path should refuse or stop the run first. ONBOARDING warns against it meanwhile.
- `e2e:quote` with an unknown `--scenario` prints the "anything created is recorded in the recovery
  ledger" hint after the refusal, although nothing was created.
- **The identity guard is ONE server's memory — there is no cross-process lock.** A sign-in (Log in / Connect /
  Rebind) and the runs of the same org are kept apart only inside one server process. Across processes — a
  second server, a terminal `e2e:quote`, `e2e:ui`, `bulk`, `write:verify`, `cleanup`:
  - a run ALREADY running in another process is seen only if it is a UI run (its slot file); an API run is not;
  - a sign-in that has STARTED is invisible to every other process, so another process may start an API or a UI
    run on that org meanwhile — measured with two guard instances: the first held the change, the second
    allowed the run.
  Until a shared lock exists, the operating rule is: **never Log in / Connect / Rebind while any run of the
  same org is running or about to start in another process — API or UI.** Claiming
  parallel support would need a shared cross-process lock and tests of both orders in separate processes
  (run → sign-in, sign-in → run), for API and UI.
- A persona's capabilities are checked for what its spec names. A right the spec does not name — an object or
  field nobody listed — is not checked; the spec is the boundary of what "verified" means, and the line says
  "capabilities verified for the role", never "rights proven".

---

## Closed

| What | Closed by |
|---|---|
| The 68.0 side of the per-release key windows was proven only by unit test | `keys:verify` read-only against a second org at 68.0: the two declared windows held, and the run found the third lookup had never been declared — fixed in the same pass |
| `docs/spec/revenue-cloud.md` and the Storage section of `regression-model.md` described another tool | rewritten claim by claim against the code |
| `@types/node` was `^25` while `engines` says `>=24` | pinned to `^24` |
| Hard rule #7 — an Account carrying an Order is never deleted — was stated and not built | `accountDeleteBlocker` in `cleanupRun`; fails closed |
| The CSV reader accepted broken fixtures as data: an unclosed quote became a value, a repeated header let the later column overwrite the earlier one, and a NAMED address pool that failed to read was swallowed — the sweep then ran on other test data than it was told to | all three are refused, naming the file and the line (`parseCsv`); `runBulkSweep` refuses before anything is created |
