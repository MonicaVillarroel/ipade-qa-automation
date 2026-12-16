# SPEC

What is true about this project's orgs and its use of the tool, now. When work changes a fact, the fact
is changed here in the same session, with its source and the date it was checked. This file ships empty
in the template: the headings are the ones `CLAUDE.md` and `kit/README.md` point at. How the tool itself
is arranged is not repeated here: [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md).

## How to read a fact

| Checked | Meaning |
|---|---|
| `live <date>` | A command was run that day and showed it |
| `disk <date>` | The named file was read that day and says so; what is behind the file was not re-verified |
| `carried <date>` | Taken from an earlier document or memory, written on `<date>`. Verify before relying on it |

Every table below has the columns **Fact | Source | Checked**.

## 1. Scope

What this project tests, in which orgs, for whom. What is out.

| Fact | Source | Checked |
|---|---|---|

## 2. Orgs

One row per org: the sf alias, the org's Id, what it is used for, whether writes are allowed and who
agreed, the Lightning app, the caps and how they were measured. Production: its Id, and that it is never used.

| Fact | Source | Checked |
|---|---|---|

## 3. How testing works here

What differs from, or adds to, the method in `CLAUDE.md`: the personas that exist, the prefix of test
records, which user runs the tests.

| Fact | Source | Checked |
|---|---|---|

## 3a. Browser login

How the browser session behaves on this org: session timeout, Login As, what was measured
(`npm run ui:sessions`), several sessions at once.

| Fact | Source | Checked |
|---|---|---|

## 4. Decisions

What the project's owner decided, with the date. A colleague's idea from a call is "discussed", not a
decision, until the owner confirms it.

| Decision | Source | Date |
|---|---|---|

## 5. Open questions

| Question | Asked of | Since |
|---|---|---|

## 6. Gotchas

What the org does that surprises: a validation rule no describe reveals, a page that looks different for
one type of record, a button that files or sends something (what it starts: the flow, the queue, the
addresses, the callout), a delete a trigger blocks. Read before every task (`CLAUDE.md`, rules 1, 8, 16).

| Fact | Source | Checked |
|---|---|---|

## 7. Commands

Only what is particular to this project (the org config's path, a baseline's name). The tool's commands
are in `CLAUDE.md`.

## 8. Git

The repository's remote (`.push-target`), who may push, the branch habits. Nothing is pushed without the
owner's yes.

## 9. Test records in the orgs

What a run leaves by design, what was left by accident and where it is recorded, other people's test
records that are used to look at and never changed.

| Fact | Source | Checked |
|---|---|---|
