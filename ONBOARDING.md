# Onboarding — from an empty machine to a first test run

Every step from zero, for someone who has never used Node.js, the Salesforce CLI or this tool. Nothing
is assumed to be installed.

**Using Claude Code?** Open it in the repository folder and ask it to help you set up the tool. It reads
[`CLAUDE.md`](CLAUDE.md) on its own. You follow the steps here; it explains, checks and asks before
anything that changes an org.

If something here disagrees with what a command prints, believe the command. Every check in this tool
prints the fix for what it found.

---

## 1. What this tool is, in four sentences

It is a QA tool for **Salesforce Revenue Cloud**. You give Claude a task in one sentence ("test story X");
Claude goes through the scenario in the org on screen, in a recorded session, and then writes a test script
from what it did. The script is replayed twice with no model, and from then on anyone can run it and get a
report with a video. [`README.md`](README.md) shows how the parts fit.

What it never does on its own: create anything in an org you have not explicitly allowed, create anything
in an org that looks like production, change the org's configuration, send anything to a person, or leave
its test records behind (it deletes what it created, by the Id it recorded).

## 2. Which situation are you in?

| You want to… | Do this |
|---|---|
| **run or write tests for a client someone already set up** | Section 4B, then 5, 6.1, 9 |
| **start a new client** | Section 4A, then 5 to 9 |
| **you are Claude in a fresh clone or a new project** | Section 13 |

Each client has its own repository, so one client's data never sits next to another's.

## 3. Install what the tool needs

**The short way**, once the code is on the machine (Section 4): one command checks Node, the dependencies,
the Salesforce CLI and the browser, lists what is missing and installs it on your yes, into the project
folder only.

```bash
bash scripts/setup.sh        # macOS, Linux
scripts\setup.cmd            # Windows (prepared, not yet verified on a Windows machine)
```

**By hand**, in this order. After each one, run the check command; it must print a version.

### 3.1 A terminal

- **macOS:** open *Terminal* (Applications → Utilities).
- **Windows:** open *PowerShell* (Start → type "PowerShell").
- **Linux:** your usual terminal.

Every command below is typed there and confirmed with Enter.

### 3.2 Git

| OS | Install | Check |
|---|---|---|
| macOS | `xcode-select --install` (a dialog appears — accept it) | `git --version` |
| Windows | download the installer from <https://git-scm.com/download/win>, keep the defaults | `git --version` |
| Linux | `sudo apt install git` (Debian/Ubuntu) or your package manager | `git --version` |

Then tell git who you are — every commit carries it, and creating a client repository makes two:

```bash
git config --global user.name "First Last"
git config --global user.email "you@ideahelix.com"
```

### 3.3 Node.js 24 or newer

Download the **LTS** installer for your OS from <https://nodejs.org> and run it. It installs `node`
and `npm` together.

```bash
node -v      # must print v24.x or higher
npm -v       # any version
```

If `node -v` prints a lower version, an older Node is installed: install 24 from the same page and
open a new terminal.

### 3.4 The Salesforce CLI (`sf`)

```bash
npm install --global @salesforce/cli
sf --version          # prints @salesforce/cli/2.x …
```

If it fails:

- **macOS/Linux, a permission error (`EACCES`).** Do not use `sudo`. Give npm a folder you own, then retry:

  ```bash
  npm config set prefix ~/.npm-global
  echo 'export PATH="$HOME/.npm-global/bin:$PATH"' >> ~/.zshrc     # ~/.bashrc on Linux
  ```

  Open a new terminal and run the install again. (Or use the Salesforce CLI installer from
  <https://developer.salesforce.com/tools/salesforcecli> instead of npm.)
- **Windows, "running scripts is disabled on this system".** Run once:
  `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`, answer `Y`, and retry.
- **Windows, `sf` is "not recognized" right after installing.** Open a **new** PowerShell window.

### 3.5 GitHub access, and signing git in

You need access to the `IdeaHelixHQ` organisation on GitHub — ask the team. The repositories are
private, and GitHub does not accept your account password from git, so sign in once with the GitHub CLI:

- Install `gh` from <https://cli.github.com> (macOS: `brew install gh` if you use Homebrew).
- Then:

  ```bash
  gh auth login        # GitHub.com → HTTPS → Yes to "Authenticate Git with your GitHub credentials?" → "Login with a web browser"
  gh auth status       # shows "Logged in to github.com"
  ```

That also lets git clone and push over HTTPS.

### 3.6 A Salesforce org

A login to a **sandbox**. Never use production. A trial or demo org is a separate class: the tool creates
nothing in it unless a person allows it by name in the org's config (Section 8).

### 3.7 Optional

- **VS Code** — <https://code.visualstudio.com> — to read reports and files.
- **Claude Code** — it can walk you through all of this; see the note at the top of this file.

## 4. Get the code

Clone with git, after `gh auth login` (3.5). Do not use *Code → Download ZIP*: a ZIP has no git history,
the safety hooks cannot be installed, and you cannot pull updates. `Repository not found` means your GitHub
account has no access yet; ask the team (3.5).

### 4A. A new client

**The full walk-through is [`docs/NEW-PROJECT.md`](docs/NEW-PROJECT.md)**: every step with who does it,
what must come out and what to do when it does not. In short:

A client's repository starts as a copy of the tool with an empty client side. It is a clone of the
template: the tool with an example client, `custom/template-client/`, which is renamed to the client's name
(`git mv custom/template-client custom/<client>`; [`docs/BOUNDARY.md`](docs/BOUNDARY.md) lists every path and
its side). Then:

1. Make the client's folder: `custom/<client>/org/` (the name is yours: short, lower case).
2. `custom/<client>/engagement.json`:

   ```json
   {
     "defaultOrg": "<the org you test most>",
     "clientWords": ["<client name>", "<its field prefix>", "<its Jira key>", "<its test-record prefix>"]
   }
   ```

   `clientWords` are what `npm test` keeps out of `kit/`, `base/` and `scripts/`.
3. `custom/<client>/actions/index.ts`, empty to begin with. Actions are added as pages of the org are
   learned, one file each with a note beside it.
4. In `tsconfig.json`, point `"@actions/*"` at `custom/<client>/actions/*`.
5. In `.push-target`, put this repository's own remote.
6. `npm install`, `npm run hooks:install`, `npm run verify`.
7. Connect the first org (Section 6), allow writes if the org may hold test data (Section 8), then run
   the two examples (Section 9). They create nothing and show that the sign-in, the browser, the video and
   the report work on this org.
8. Rewrite `CLAUDE.md` and `SPEC.md` for the client: the orgs, the prefix of test records, where the
   stories are. The method sections of `CLAUDE.md` stay as they are.

The cap of parallel sessions starts at 1. Raise `caps.sessions` in the org's config only after measuring
that several sessions do not disturb each other on that org.

### 4B. A client someone already set up

```bash
git clone <the client repository's URL>
cd <its folder>
npm install
npm run hooks:install       # local git hooks: checks before each commit and push
npm run verify
```

Continue at Section 5. The engagement already exists (`custom/<engagement>/`), and usually so does an org
config (`custom/<engagement>/org/<org>.json`). Open it and look at `"username"`:

- **It is you** → skip 6.2; in 6.1 log in with the alias that file names (`"alias": …`).
- **It is a colleague** → do not edit their file. The tool checks that whoever is logged in under an
  alias is the user the config names, and refuses every run otherwise. Ask the team which way they work
  on that org, then usually add your own config beside theirs in 6.2:
  `npm run org:add -- <engagement> --alias <your-alias>` (it writes `<your-alias>.json`).

## 5. Check the machine — `doctor`

```bash
npm run doctor
```

It prints one line per check:

- `✓` — fine.
- `!` — a warning; the line under it says what to run. A missing browser is a warning: API tests do
  not need one.
- `✗` — must be fixed; the line under it is the exact command.

Fix the first `✗`, run `npm run doctor` again, repeat. One `✗` is expected at this point and is fixed in
the next section: **`✗ no authenticated org`** — leave it until 6.1 (and choose your own alias there, not
the `myorg` in its hint). Every other `✗` is fixed now.

## 6. Connect a Salesforce org

### 6.1 Log in once, with the CLI

```bash
sf org login web -a <alias>
```

`<alias>` is a short nickname you choose for this org, e.g. `acme-dev`. A browser opens — log in as
usual. For a **sandbox** whose login page is `test.salesforce.com`, add
`--instance-url https://test.salesforce.com`; for a My Domain org, use its own login URL.

```bash
sf org list          # the alias appears with "Connected"
```

The CLI keeps you logged in. If a command later says the alias is not authenticated (the login was
revoked or expired), run the same `sf org login web -a <alias>` again.

### 6.2 Let the tool describe the org

```bash
npm run org:add -- <engagement> --alias <alias>
```

`<engagement>` is the folder under `custom/` (the client's name). This **reads** the org and writes
`custom/<engagement>/org/<alias>.json`. Do not type org facts into that file by hand. If the file already
exists it refuses to overwrite it — that org is already set up.

### 6.3 Check the connection, read-only

```bash
npm run doctor        -- custom/<engagement>/org/<alias>.json
npm run keys:verify   -- custom/<engagement>/org/<alias>.json
npm run fields:verify -- custom/<engagement>/org/<alias>.json
```

None of these change anything in the org.

## 7. First look — read-only

```bash
npm run test:list                                          # every test, with its last verdict
npm run test:run -- example-org-check                      # a read-only example: queries, checks, a report
npm run launch   -- custom/<engagement>/org/<alias>.json   # the dashboard
```

`launch` prints an address; open it in your browser (by default <http://127.0.0.1:4331>). The **Tests**
page lists the tests, starts a run, shows its progress, and opens or downloads the report. Running `launch`
again while it is idle restarts it. Stop it with `Ctrl+C` in its terminal, **but never while a test is
running in it**: a run cut off mid-way leaves its records in the org, and `npm run cleanup` (Section 9)
removes them.

## 8. Allow the tool to create test records (only if this org may hold test data)

By default the tool creates **nothing**. Writing needs two independent "yes" answers:

1. **The org's own facts** say sandbox (`IsSandbox` true). The tool reads this. A trial or demo org is a
   separate class: it also needs `"nonSandboxTrial": { "allowed": true, "reason": "…" }` in the config and a
   trial expiry in the future.
2. **A person** says so, with a reason, in the org config. Open
   `custom/<engagement>/org/<alias>.json` and add:

   ```json
   "writesAllowed": true,
   "writesAllowedReason": "Dev sandbox for <client> QA — creating and deleting test records is agreed with <who>."
   ```

   The reason is a sentence about this engagement. No tool will write it for you.

Then prove the whole safety chain before any test:

```bash
npm run write:verify -- custom/<engagement>/org/<alias>.json --dry-run   # shows what it would do
npm run write:verify -- custom/<engagement>/org/<alias>.json             # creates ONE Account, deletes it
```

`write:verify` also checks **before creating anything** that the user can delete every kind of record a
test run creates, and names any trigger that runs before a delete. If it says a user cannot delete
something, get that permission first — otherwise every run would leave records behind.

If the org is shown to the client, also add `"clientFacing": true`.

## 9. Run tests

Fetch the browser once (`setup` offers it; by hand: `npm run ui:install`).

```bash
npm run test:run -- example-story --headed     # the screen example: watch the browser work
npm run test:run -- <id>                       # any test of tests/INDEX.md
npm run test:run -- <id> --keep                # leave the records for inspection
npm run test:prove -- <id>                     # two replays that must agree
npm run test:slots                             # who is at work on the org, and the cap
```

- A run needs no model and no chat. It prints its verdict and the folder of its report:
  `custom/<engagement>/reports/<runId>/report.html`, with the video beside it. Open it in a browser, or use
  the dashboard's **Report** and **⬇ Report** buttons.
- Verdicts: **PASS**, **FAIL** (the org does not do what someone expects of it), **INFO** (facts, nothing
  failed). A report whose banner reads **RUN STOPPED** is not a result: a step of the tool or the page
  failed, and the run is run again.
- Every run deletes its own records at the end. After `--keep`, or a run that was cut off:
  `npm run cleanup -- custom/<engagement>/org/<alias>.json` lists what is outstanding and
  `--run <runId>` deletes it by the recorded Ids.
- Several runs at once are fine up to the org's cap. A run that is refused a slot says who holds them;
  wait for one to end.

**To have something new tested**, open Claude Code in the repository folder and write the task in one
sentence: `test story <key>`, or `test <feature>`. Claude reads the story, reads the org, shows you the list
of scenarios, walks them in the org, writes the script, proves it and closes with the verdict per
criterion. You read the report and decide what is a bug. [`docs/TEST-PROCESS.md`](docs/TEST-PROCESS.md)
shows the steps and who does each.

### Acting as a specific user (optional)

By default the tool acts as the user you logged in with in 6.1, and the same user deletes the test
records afterwards. That user is normally an administrator, which is what you want. Testing *as* a
seller or another role is possible (`--persona`, or *Run as* in the UI) once the engagement declares
those roles — see `docs/ARCHITECTURE.md`, *Two identities*.

## 10. Rules that keep everyone safe

- **Never production for tests.** The tool refuses to create anything in an org that looks like
  production; do not try to get around it.
- **Never commit `.env`**, a password, a token or a session file. `.gitignore` already blocks them.
- **Client names live only in `custom/<client>/` and `tests/`**, never in `kit/`, `base/` or `scripts/`. `npm test` checks it.
- **Run `npm run verify` before every push.** There is no CI: this is the only check.
- **Do not bypass the git hooks** (`--no-verify`). If a hook refuses, read what it says.

## 11. When something goes wrong

| You see | It means | Do |
|---|---|---|
| `✗ … not installed` / `command not found: sf` | a prerequisite is missing | Section 3; open a new terminal after installing |
| `alias "<x>" is not authenticated` | the CLI login expired | `sf org login web -a <x>` |
| `write gate refused: …` | writing is not allowed for this org, or it is not a sandbox | Section 8 — or this org must not be written to |
| `REFUSED — this user cannot delete: …` | the user lacks a delete permission | grant it (profile / permission set), run `write:verify` again |
| `unknown flag --xyz — did you mean …` | a typo in a command | use the suggested flag |
| `✗ no authenticated org` (in `doctor`, before Section 6) | you have not logged in yet | expected — Section 6.1 |
| `org <x> already has N session(s) at work and its cap is N` | every slot on the org is taken | `npm run test:slots` shows by whom; wait for one to end |
| `no test "<x>". Known: …` | wrong test id | pick one from the list, or `npm run test:list` |
| `RUN STOPPED at step N` in a report | a step of the tool or the page failed; the run is not a result | run it again; the same stop at the same place twice is worth a look at the step's screenshot |
| `not proven: …` | the two replays disagreed, a step failed, or the code changed during the proof | the line says which; fix and prove again |
| `this project is already running … run(s) are in flight` | a test is still running in the open UI | press *Stop* in the UI (it cleans up), then launch again — not `Ctrl+C` |
| `this project is already running … serving org "X", not "Y"` | an older UI is open for another org | stop it (`Ctrl+C`, when nothing is running) or add `--port 4332` |
| `pre-push: REFUSED` | pushing to a remote this repository does not allow | push to its own remote; ask if unsure |
| a UI step failed | the screen differed from what the step expected | open the screenshots and video in the report folder |

Still stuck: `docs/KNOWN-DEFECTS.md` lists what is known to be broken.

## 12. Words used in this repository

| Word | Meaning |
|---|---|
| **test** | a folder `tests/<kind>/<id>/` with a manifest, a script and notes |
| **walk** | Claude going through a scenario in the org by hand, one act at a time, in a recorded session |
| **proven** | the script was replayed twice with no model and both replays did and judged the same |
| **action** | one implementation of something done in the org (create a quote, add a product), reused by every test |
| **finding** | a fact about the org the report states once, as FAIL or INFO, with its proof |
| **slot** | one session's place on an org; the cap is per org |
| **org** | one Salesforce environment (a sandbox, a demo org…) |
| **alias** | your short nickname for an org in the `sf` CLI |
| **engagement** | one client's (or the lab's) setup: `custom/<engagement>/` |
| **capture** | one read of an org's catalog (`npm run discover`) |
| **baseline** | a capture frozen as "known good" to compare against |
| **ledger** | the file recording every record a run created, so cleanup can delete exactly those |
| **write gate** | the two checks (org facts + a person's reason) before anything is created |
| **persona** | a user role a run can act as (optional) |
| **tool / client** | `kit/`, `base/`, `scripts/` (shared, no client facts) / `custom/<client>/`, `tests/` (the client's) |

## 13. For Claude: a fresh clone or a new project

Read in this order, then act; do not start with a script.

1. [`README.md`](README.md): what the tool is and how the parts fit.
2. [`CLAUDE.md`](CLAUDE.md): the rules of a test task. They hold without being repeated in the task.
3. [`kit/README.md`](kit/README.md) and the two tests in `kit/examples/`: what a test looks like and what
   the run object gives. Then [`kit/PLAYBOOK.md`](kit/PLAYBOOK.md): how the work is really done and the
   mistakes already made once.
4. `tests/INDEX.md` and `custom/<client>/actions/*.md`: what is already tested and already known.
5. [`SPEC.md`](SPEC.md): the orgs and what is settled about them.

Check the machine before the first task, all read-only:

```bash
npm run doctor                             # Node, dependencies, sf CLI, browser, an org
sf org list                                # the alias of the org config is connected
npm run test:slots                         # nobody holds the org, or who does
npm run test:run -- example-org-check      # the sign-in and the report work
npm run test:project                       # where the stories and design are; if nothing, ask the person and record it
```

If `doctor` reports something missing, follow [`docs/SETUP-WITH-CLAUDE.md`](docs/SETUP-WITH-CLAUDE.md): you
run the installs after the person agrees, and you open the Salesforce sign-in in their browser; the
password is theirs to type there, never in the chat. In a new project with no `custom/<client>/`, follow
[`docs/NEW-PROJECT.md`](docs/NEW-PROJECT.md); ask the person for the client's name, the org's alias and whether the org may hold test data, and
write nothing into `"writesAllowed"` yourself: that reason is a person's sentence.

Then a task is done the way `CLAUDE.md` says: read, read the org, list the scenarios, walk, script,
prove, close.
