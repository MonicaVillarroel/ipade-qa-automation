# Repository structure

Two zones. Every directory belongs to one of them, and which one is decided by a single question:
**does this change per org?**

| | answer | |
|---|---|---|
| [`base/`](../base/) | **no** | Zone A — the portable engine. Runs on any authenticated Revenue Cloud org with no edits. |
| [`scripts/`](../scripts/) | **no** | Zone A too — CLI entry points. The engagement is an argument, never baked in. |
| [`custom/`](../custom/) | **yes** | Zone B — one directory per engagement. Client and org specifics live here and only here. |
| `docs/` | — | this documentation |

```text
scripts/  ──calls────>  base/       the CLI drives the engine
custom/   ──imports──>  base/       an engagement uses the base
base/     ──────X────>  custom/     FORBIDDEN — enforced by `npm run dep:check`
```

That forbidden edge is the one rule the whole split rests on: the moment a module in `base/` imports
from `custom/`, the base stops being shippable to anyone else. It is machine-enforced, not
conventional — see [`MODULE-MAP.md`](MODULE-MAP.md) for what may import what within `base/`, and
[`CLAUDE.md`](../CLAUDE.md) for the zone vocabulary.

---

## The tracked tree

Generated from `git ls-files` — **this is exactly what a colleague receives on clone.** Counts are
recursive; directories deeper than three levels are counted by their parent rather than drawn.

Do not edit this block by hand. `npm run tree` rewrites it and `npm run tree -- --check` runs inside
`npm run verify`, so the document cannot drift from the tree without the build going red.

<!-- BEGIN GENERATED TREE — npm run tree -->

```text
.
├── base/                    367 files
│   ├── rlm-app/             69 files
│   │   └── src/             68 files
│   ├── rlm-baseline/        12 files
│   │   └── src/             11 files
│   ├── rlm-check/           14 files
│   │   └── src/             13 files
│   ├── rlm-contracts/       20 files
│   │   └── src/             19 files
│   ├── rlm-discovery/       21 files
│   │   └── src/             20 files
│   ├── rlm-infra/           78 files
│   │   └── src/             77 files
│   ├── rlm-platform/        10 files
│   │   └── src/             9 files
│   ├── rlm-report/          13 files
│   │   ├── assets/          1 file
│   │   └── src/             11 files
│   ├── rlm-run/             58 files
│   │   └── src/             57 files
│   ├── rlm-runtime/         56 files
│   │   └── src/             55 files
│   └── rlm-ui-test/         15 files
│       └── src/             14 files
├── custom/                  63 files
├── docs/                    17 files
│   └── spec/                4 files
├── kit/                     64 files
│   ├── examples/            6 files
│   │   ├── example-org-check/ 3 files
│   │   └── example-story/   3 files
│   └── smoke-check/         1 file
├── scripts/                 105 files
│   ├── hooks/               2 files
│   └── lib/                 50 files
├── template/                87 files
│   └── files/               86 files
│       ├── base/            3 files
│       ├── custom/          63 files
│       ├── docs/            5 files
│       ├── scripts/         10 files
│       └── tests/           1 file
├── tests/                   1 file
├── .dependency-cruiser.cjs
├── .env.example
├── .gitattributes
├── .gitignore
├── .npmrc
├── .push-target
├── CLAUDE.md
├── ONBOARDING.md
├── README.md
├── SPEC.md
├── package-lock.json
├── package.json
├── setup.cmd
├── setup.sh
├── tool.cmd
├── tool.sh
└── tsconfig.json
```

<!-- END GENERATED TREE -->

---

## Directories that are NOT in the tree above

The generator lists tracked files, so four directories are missing from it — and they are the four a
colleague meets first, because they appear the moment the tool runs. They are gitignored on purpose:
captures and reports hold a client's full catalog and prices, and `session/` holds a live credential.

All four live under an engagement, per org:

| path | what it is | lifetime |
|---|---|---|
| `custom/{engagement}/artifacts/{org}/` | captures from `discover`; `current` points at the one to read | immutable once written; disposable |
| `custom/{engagement}/reports/{runId}/` | run reports — html, json, yml | disposable |
| `custom/{engagement}/recovery/{org}/` | `ledger.jsonl` — what the tool created IN the org | **must survive**; cleanup reads it |
| `custom/{engagement}/session/{org}/` | a warmed browser session — **contains a live `sid` cookie** | disposable, expires |

`baselines/{org}/` is the exception: it IS tracked, because a frozen etalon is the thing a comparison
runs against and it must travel with the engagement.

[`DATA-LAYOUT.md`](DATA-LAYOUT.md) is the contract for all of these — what each file contains, when
`current` advances, why the ledger is not under `artifacts/`. This table says only where they sit;
that document says what they mean, and `base/rlm-contracts/src/paths.ts` is its single implementation.

---

## Where to look for what

| you want | read |
|---|---|
| the zone rules and the vocabulary | [`../CLAUDE.md`](../CLAUDE.md) |
| what may import what | [`MODULE-MAP.md`](MODULE-MAP.md) |
| what `base/` may not assume about an org | [`PORTABILITY.md`](PORTABILITY.md) |
| where artifacts live and why | [`DATA-LAYOUT.md`](DATA-LAYOUT.md) |
| how a run is composed | [`ARCHITECTURE.md`](ARCHITECTURE.md) |
| the frozen report and UI contracts | [`spec/`](spec/) |
| what one engagement looks like | [`../custom/template-client/ENGAGEMENT.md`](../custom/template-client/ENGAGEMENT.md) |
