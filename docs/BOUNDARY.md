# The boundary: what is the tool and what is the client

Every path is on one side. The template is the tool's side as it stands, with an example client
(`custom/template-client/`) in place of a real one. `npm run template:export` (`scripts/template-export.mjs`)
makes a template from a project along this boundary; what it takes is listed in `template/export.json`.

| Path | Side | Holds |
|---|---|---|
| `kit/` | tool | The run object, the runner, the prover, the live session, slots, waiting, captions. No action of any org. `README.md` (the calls), `PLAYBOOK.md` (the craft), `examples/` (two bare tests). |
| `base/` | tool | The engine: org connection, browser session, ledger, report, dashboard. |
| `scripts/` | tool | Command-line entry points, hooks, the contract tests. |
| `docs/spec/`, `docs/ARCHITECTURE.md`, `DATA-LAYOUT.md`, `MODULE-MAP.md`, `NAVIGATOR.md`, `PORTABILITY.md`, `KNOWN-DEFECTS.md`, `ONBOARDING.md` | tool | Engine documents; exported as they stand. |
| `docs/HOW-IT-WORKS.md`, `NEW-PROJECT.md`, `SETUP-WITH-CLAUDE.md`, `START-HERE.md`, `TEST-PROCESS.md`, `BOUNDARY.md` | tool | The tool's guides. Their neutral text lives in `template/files/docs/`; a project may add its own facts to its copies. |
| `custom/_examples/` | tool | A worked example of a filled client (invented values) and actions learned on another org. Type-checked; not the kit's client, never listed or run. Its text lives in `template/files/custom/_examples/`. |
| `template/` | tool | `export.json` (what an export takes, and its neutral patches) and `files/` (what exists only in a template, laid out as it lands). |
| `custom/<client>/` | client | Everything the client brings (below). |
| `tests/` | client | The tests and `INDEX.md`. The template ships the folder with an empty index. |
| `CLAUDE.md`, `SPEC.md`, `README.md` | mixed | The method (how a test task is done, judging, hand-over) is the tool's; orgs, decisions, gotchas and paths are the client's. The template holds the method only (`template/files/`); a project adds its facts to its own copies, and an export takes the neutral ones again. |
| `tsconfig.json`, `package.json`, `.push-target` | tool, one client line | `@actions/*` in `tsconfig.json` names the client directory (the export points it at the example client); `.push-target` names the repository's own remote. |

## Inside `custom/<client>/`

| Path | Holds |
|---|---|
| `template-export.json` | Optional, never exported: what an export needs from the client's side: `extraWords` (client facts the word check cannot derive), `replace` and `everywhere` (the client's cases used as illustrations in tool files, with their neutral wording). |
| `kit-deps.json` | What every test stood on when recorded (`kit/fingerprints.test.ts`). |
| `engagement.json` | `defaultOrg`; `clientWords`: the words that mark text as this client's; `project`: where the project's knowledge (stories, design, decisions, meetings) is, read by `kit/project.ts`; `smokeTest`: the id of the writing smoke test `npm run test:smoke` runs after the two examples. |
| `project/` | Optional: the stories kept in the repository when they are kept nowhere else (`stories/<key>/story.md`, `design/`, `decisions.md`). Read only when `engagement.json` has no `project`. |
| `org/*.json` | One file per org. |
| `actions/` | One implementation per action in this client's org, each with a note; `index.ts` exports all of them. |
| `examples/` | What this engagement proved about the tool's own examples (`kit/examples/`): on which org, as whom, by which runs. The examples themselves stay in the tool and name no org. |
| `policy/`, `scenarios/`, `steps/`, `index.ts` | The engine's ports and the quote scenarios. |
| `baselines/`, `checks/` | Frozen catalog states and the catalog comparator. |
| `reports/`, `recovery/`, `artifacts/`, `state/`, `local/` | Not in git. |

## How the tool finds the client

- `kit/manifest.ts` takes the one directory under `custom/` that has an `org/` folder (`QA_ENGAGEMENT=<name>`
  chooses when there are several). `ENGAGEMENT_ROOT`, `ENGAGEMENT_PATH` and `ACTIONS_ROOT` come from it.
- The default org is `defaultOrg` in `engagement.json`.
- The project's knowledge is `project` in `engagement.json`, else `custom/<client>/project/`, else nothing
  (`kit/project.ts`; `npm run test:project` prints which).
- A test script imports an action as `@actions/<name>`; the live session loads `actions/index.ts`.
- A proof watches `kit/` and the actions together: an edit of either while it runs refuses it.

## What keeps it

Two checks. The export's own word check (`scripts/template-export.mjs`) searches every exported file for
the client: `clientWords`, the client's folder name, each org's name, alias, Id, address and usernames, the
story keys' prefix and the client's `extraWords`; a hit fails the export with file and line.

And, every day, `scripts/lib/client-boundary.contract.test.mjs`, part of `npm test` and of `npm run verify` (the pre-commit
hook runs the type-check and the dependency check only, so run `verify` before a commit that touches the
three folders): no word of `clientWords` in a tracked file of `kit/`, `base/` or `scripts/`; none of them imports an
action or names `custom/<client>/` by a literal path; the `@actions/*` alias points at the engagement.

## Where an action belongs

An action is learned in one client's org, so it is the client's. Some drive standard Revenue Cloud pages
(the quote's line editor, Browse Catalogs, the Promotions panel) and will probably work elsewhere; that is
a guess until a second org shows it. The template carries such actions as samples only
(`custom/_examples/sample-actions/`, with every label and field of the first org replaced by a
placeholder). An action moves into the tool when it has run on a second org with no client word in it,
not before.

## Known limits

- The daily word check sees `clientWords` only. A client's fact written without one of its words (a
  product name, a page's label in an example) passes it; the export's check adds what the client lists
  in `extraWords`, and nothing finds a fact nobody listed. Read new illustrations in tool documents by eye.
- Comments in `kit/`, `base/` and `scripts/` cite sections of the design notes of the project this tool was
  built in ("§11.2", `docs/REDESIGN.md`). Those notes are not part of the template; the citations are
  history, not links.
- The dashboard (`base/rlm-app`) was reviewed for client wording once, at the first export.
