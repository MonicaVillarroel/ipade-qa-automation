# The example client

This folder is the client's side of the template: the least that lets every offline check pass with no
client and no org. A project renames it to `custom/<client>/` and fills it
([`../../docs/NEW-PROJECT.md`](../../docs/NEW-PROJECT.md) step 2). The name `template-client` is known to the
scripts as the one engagement that is never a client (`scripts/lib/org-configs.mjs`).

| File | What it is | Why it is here |
|---|---|---|
| `engagement.json` | The default org, the words that mark text as the client's, where the project's knowledge is, the writing smoke test. Every key is explained inside. | `kit/manifest.ts` and the boundary check read it. |
| `org/example-sandbox.json` | A placeholder org config. Its address ends in `.invalid`; nothing can connect through it. | The kit gives the two examples (`kit/examples/`) the engagement's orgs; with no org config they cannot be listed, and eight unit tests of the kit fail. Deleted when the first real org is added. |
| `org/example.json` | The annotated template of an org config: every field with its meaning and default. | Never loaded: every reader skips this file name. |
| `org/README.md` | How to add an org. | |
| `index.ts` | The composition root: the engine's ports. Only `naming` is set. | `scripts/lib/engagement.ts` loads it for every run. |
| `policy/naming.ts` | The prefix of test records (`TQA`, a placeholder). | The one port a new client always changes. |
| `scenarios/index.ts` | Two scenarios of the fixed quote flow with no client fact in them. | The dashboard's Catalog & Scenarios page and `e2e:quote`, `e2e:ui`, `bulk` load it by path. |
| `steps/custom-example.ts` | The shape of a client's own step, as a stub. | To copy from; spliced into no scenario. |
| `actions/index.ts` | Empty. | The `@actions/*` alias and the live session need the file to exist. |
| `kit-deps.json` | What the two examples stand on, recorded by `kit/fingerprints.test.ts`. | That guard compares it on every `npm test`. Recorded again after a rename of this folder or a deliberate change of the tool. |

What a real client adds, each only when a test needs it: more ports in `index.ts` (personas, scope, the
client's own settings objects), `picker-fields.json` (the org's fields the dashboard's product picker
shows), `baselines/`, `checks/`, `examples/` (written by the tool: what this client proved about the two
examples), `project/` (the stories, when they are kept nowhere else), `template-export.json` (what an
export of the next template must replace or search for).

Not in git, made by the tool as it runs: `artifacts/`, `reports/`, `recovery/`, `state/`, `local/`.
