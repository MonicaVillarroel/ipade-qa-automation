# Examples: a filled client, and actions learned on another org

Nothing in this folder is the kit's client. The kit takes the one folder directly under `custom/` that
has an `org/` folder (`custom/template-client/` in the template, `custom/<client>/` in a project); this folder
has none at that level, so no directory scan lists, runs or fingerprints anything here, and a command that is
pointed at it by name (`QA_ENGAGEMENT`, or an org config path under this folder as an argument) is refused
before it starts (`scripts/lib/entry-guard.mjs`); this holds before and after
`npm run client:new` (`scripts/lib/examples.contract.test.mjs` holds that). The TypeScript here is
type-checked by `npm run type-check` like the rest, so the examples cannot drift from the kit.

Every value is invented: the client is "Template Client", addresses end in `.invalid`, Ids are not Ids.

## `filled-client/`: what a client's folder looks like after a few weeks

Laid out exactly as a real `custom/<client>/`, so each file is where you would look for it.

| File | Shows | Copy from it |
|---|---|---|
| `engagement.json` | the default org, the client's words, the stories' folder, the smoke test | the keys and their notes |
| `org/template-sandbox.json` | an org config after `org:add`, a person's write permission, the app, measured caps, a Login As persona | how each measured value carries its date and its source |
| `index.ts`, `policy/naming.ts` | the ports a client sets first | the one line of the prefix |
| `actions/index.ts`, `actions/browse-catalog.ts`, `actions/browse-catalog.md` | one action with its note, wired | the shape of an action and of its note |
| `tests/story/TEMPLATE-101/` | one story test: `test.json`, `run.ts`, `NOTES.md` (in a project this folder is `tests/story/<key>/` at the root) | samples by query, checks with owners, a finding, not-tested rows; the scenario list and the versions table |
| `expect/price-book.ts` | a client's plan rules, for tests that declare inputs | only if your tests need rules |
| `picker-fields.json` | the org's own fields in the dashboard's product picker | only if you use that page |
| `SETUP-NOTES.md` | what a new colleague needs for this client beyond the general runbook | the headings |
| `WHAT-A-RUN-LEAVES.md` | what the tool writes beside these files: a run's folder, the capture, the ledger, slots, your own identity | nothing: it is a map |

## `sample-actions/`: actions learned on one other Revenue Cloud org

Nineteen actions with their notes, mostly for standard pages: quote lines, the product browser,
promotions, approvals, orders, contracts, assets. Its own [README](sample-actions/README.md) lists them and
says what was replaced by a placeholder. They compile; none was ever run on a second org. To use one: copy
its `.ts` and `.md` into `custom/<client>/actions/`, add its `export *` line to `actions/index.ts`, replace
every placeholder with what your org shows, **walk it on your org in a live session**, then use it from a
test.
