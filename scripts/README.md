# `scripts/` — ZONE A

**CLI entry points. The engagement is an argument, never baked in.**

This is Zone A, same as [`../base/`](../base/) — just the executable side of it rather than the
importable side. There are **zero client-specific scripts here**, and there never should be: the
same script serves every engagement because the engagement arrives as a path.

```bash
npm run discover -- custom/<engagement>/org/<org>.json
```

A script that needed to know *which* client it was running for would be a missing port, not a new
file in this directory. Client-specific logic goes in `custom/{engagement}/steps/`.

## What is here

| | |
|---|---|
| **run** | `discover` · `compare` · `freeze` · `e2e:quote` · `e2e:ui` · `bulk` · `cleanup` |
| **serve** | `serve` · `launch` (the browser UI) |
| **set up** | `setup` (`setup.sh` · `setup.cmd` → `setup.ps1`) · `doctor` · `org:add` · `hooks:install` |
| **gates, offline** | `dep:law` · `dep:check` · `test` — all of `verify` |
| **gates, org-connected** | `keys:verify` · `fields:verify` · `auth:verify` · `write:verify` |
| **template** | `template:export -- <target dir> [--replace]`: the tool without the client, plus `template/files/`, written to a folder and searched for the client (`template-export.mjs`) |

`lib/` holds the two deliberate duplicates of engine logic — `cli.mjs` and `org-configs.mjs`. They
exist because `doctor` runs *before* `npm install` and so cannot import TypeScript, and because
`base/` may not import `scripts/` under the dependency law. Both are held to their engine twin by a
contract test that fails if they ever disagree. `lib/machine.mjs` is the machine half of onboarding —
what Node, dependencies, sf CLI and browser a machine has, and how to install each — read by `doctor`,
`setup` and `launch` alike, so the three cannot disagree about one machine.

## Under the same rules as `base/`

No client name, no absolute local path, no org fact as a constant.

## Related

| | |
|---|---|
| [`../base/`](../base/) | Zone A — the modules these scripts drive |
| [`../custom/`](../custom/) | Zone B — what gets passed in as an argument |
| [`../docs/PORTABILITY.md`](../docs/PORTABILITY.md) | what a script may not assume about an org |
