# Set-up, done by Claude

**Reader: Claude**, asked by a person who may never have used a terminal: "set me up". You do the work.
The person does three things only: says yes to the install plan, signs in to Salesforce in the browser
window that opens, and answers a few questions about the client.

Set-up can be asked on a fresh clone, on a clone where it stopped half-way, and on a project a colleague
configured long ago. **So the first act is always to find the state (section 2), never to start at
step one.** Each step has a **check**, an **action** and **worked** (how you know it is right). Run the
check first; skip the action when it passes. When this page and a command disagree, believe the command
and correct the page in the same session.

**What was run and what was not.** Run for this page on macOS, in fresh clones of the template and of a
client's project (9 December 2026): `bash setup.sh --check` (exit 1 before the install, 0 after), `npm ci`,
`node scripts/setup.mjs --install-only --yes`, `npm run hooks:install`, `npm run doctor`,
`npm run setup:state -- --offline`, `npm run client:new` (also its refusals and its way back),
`npm run client:org` on a copy with a made-up org config and a stand-in for the org's answer, `npm run jira`
on a real export, `npm run maps:refresh`, `npm run verify`,
`npm run test:project`, `npm run test:new`, `npm run org:whoami` for an alias that is not signed in.
**Not run for this page:** everything that needs an org (`org:login`, `org:whoami` for a signed-in
alias, `org:add`, `write:verify`, `auth:verify`, `discover` (so step 7.5 as a whole), `org:find`, the two
examples, `launch`),
the install of Node by `setup.sh` (this machine had Node 24), `tool.sh` with a project-local Node, and
everything on Windows and Linux (`setup.cmd`, `tool.cmd`, `scripts/setup.ps1` are prepared and were
never run). Those steps are written from the code and its messages; each says so.

## 0. What you must not do

- Never use production. The tool writes to sandboxes only; an org that is not a sandbox is not set up
  for testing (step 7). There is no read-only road for production either: stop and tell the person.
- Never ask for, read out or store a password, a token, a verification code or a session Id. The person
  types those into the browser window, nowhere else.
- **Never run a Salesforce CLI command that prints a token.** `sf org display` prints the access token,
  with and without `--json`; `sf org list --verbose` and any `sf … --json` about an org can print one
  too. Use `npm run org:whoami -- <alias>` (it runs the CLI itself and prints only alias, username,
  address, org Id, API version and status) and `npm run org:login` for the sign-in. `sf org list`
  without flags prints no token and may be used.
- Never write `"writesAllowed": true`, `nonSandboxTrial` or their reasons yourself: those sentences are
  the person's (step 8).
- Never change the org's configuration or a record to make a check pass.
- Never push, and never add a remote. Commits are local.
- Never install outside the project without the person's yes to the plan in section 1; never use `sudo`;
  never pipe a remote script into a shell without first saying what it is and where it comes from.
- Never sign in again to an org while a test is running on it: a new sign-in re-points the alias the
  running test reads its token through.

## 1. Say what will happen, and ask once

Before the first install, tell the person in plain words, and wait for their yes:

> I will check this computer and install what the tool needs. Into this folder: Node.js (only if this
> computer has none new enough), the project's packages, and the Salesforce command-line tool (only if
> there is none). Outside this folder, one thing: the test browser, which goes into Playwright's cache
> in your user folder (a few hundred MB). Nothing needs an administrator password. One yes covers this
> whole list. Then a browser window will open and you sign in to your Salesforce **sandbox** there
> yourself; I never see your password. About twenty to thirty minutes, most of it downloads.

The set-up command asks the same way: it lists what is missing and takes **one** answer for the list
(Node, when missing, is asked about separately, before the rest).

## 2. Find the state first

On macOS and Linux the commands are written `bash setup.sh …`; on Windows `setup.cmd …`. Every other
command is the same on all three. Give one command per line: do not chain them with `&&` (Windows
PowerShell 5.1 does not have it).

**2.1 Is Node here?** `node -v` prints `v24` or higher: go to 2.2. Otherwise the state is **machine**:
section 3.

**2.2 Ask the project** (before `npm ci` use `node scripts/setup-state.mjs`):

```bash
npm run setup:state
```

It prints what it found, the state, and the next commands. It changes nothing in the project or the org;
it keeps its own record of what it MEASURED (the org's class) and of the person's answer about test
records in `custom/<client>/state/setup.json`, which is not in git. A state is finished only by the thing
itself: a folder of a run that was started, or a permission in a config, finishes nothing. The states, in
order; set-up stands at the first that is not finished:

| State | Finished when | Go to |
|---|---|---|
| `git` | the folder is a git repository with at least one commit (a folder that came as a zip is not: run the three lines the state prints, `git init`, `git add -A`, `git commit`; the hooks, the checks and `client:new` all ask git) | run the lines, then `setup:state` again |
| `machine` | Node, the dependencies, a Salesforce CLI that runs, the test browser and the git hooks are all there | section 3 |
| `client` | the clone holds a client, not only the example (`custom/template-client/`) | section 5 |
| `org-config` | the client has a real org's config (set-up stopped after `client:new`) | section 6, then 7 |
| `signed-in` | the CLI is signed in under the alias the engine itself uses (your own identity file when you have one), its status is Connected, and it is the org the config names (a colleague's project on a new machine; an expired sign-in) | section 6B: sign in and compare. **Never `org:add`**: the config exists |
| `org-class` | the org's class was MEASURED and is a sandbox, or a trial a person allowed by name. A measurement that FAILS now stops here and the command exits non-zero: an earlier one is shown as "last measured on" and decides nothing | section 7.2; on a failed measurement run `npm run org:whoami -- <alias> --config <org.json>` until its line "class" says what the org is, and nothing else against the org before that |
| `setup-record` | never by itself: `custom/<client>/state/setup.json` cannot be read (truncated, edited by hand). It held what was measured, the person's answer about test records, whether `write:verify` passed and whether an adoption was finished | **STOP.** Tell the person exactly that. With their word: `npm run setup:state -- --reset-record` (the file is kept under a dated name; the org is measured again and the person is asked again about test records) |
| `not-a-test-org` | never: the org is read as production | **STOP.** Tell the person. Do not adopt it, do not capture it, run nothing against it |
| `org-adopted` | the placeholder is gone, `defaultOrg` names a real org, an adoption that was started was also finished (`client:org` records "started" before its first change and "complete" after the staging and the regeneration), and the generated files are FRESH: the structure map, the dependency record and the test index are each checked against the working tree, not for being there | step 7.3: `npm run client:org -- <org>` (also after it failed half-way: it completes itself), or `npm run maps:refresh` when the state says so |
| `capture` | this machine has a capture of the org, a week old at most (the line says how old) | section 7.5: you run the discovery |
| `write-gate` | the person answered, and the answer is recorded: yes (and they wrote it into the config), or **no**. After `--reset-record` the answer is "pending": the question is asked again, and a config that already allows writes (a colleague's sentence) is NOT taken for this person's yes | section 8 |
| `write-verify` | on the write road: `write:verify` passed on this org (it records that itself) | section 8 |
| `first-proofs` | the examples were run to a verdict on this org: both on the write road, the read-only one on the read-only road | section 10 |
| `ready`, or `ready (read-only road)` | all of it | section 11 |
| `several-clients` | two client folders in one repository | ask the person which is the client; the other belongs in its own repository |

`setup:state` asks the Salesforce CLI two things, through the same allowlist as `org:whoami`: who is signed
in under the org's alias, and what the org says it is (one query). `--offline` leaves both out and says so.
After every section, run it again: the state must have moved on.

## 3. The machine

**Check** (installs nothing):

```bash
bash setup.sh --check
```

Its exit code is 0 only when the machine is ready **and** an org is signed in. Before the sign-in of
section 6 it therefore ends with exit code 1 on a machine that is otherwise ready: look at the lines, not
the code. The machine is ready when every line has a tick except `✗ no authenticated org`. The check that
leaves the org out, and whose exit code is the machine's alone:

```bash
npm run doctor -- --offline
```

(it ends with "The offline rungs pass" and exit code 0).

**Action**, after the person's yes to section 1:

```bash
bash setup.sh --install-only --yes
```

It installs only what is missing and starts nothing. Without `--yes` it asks in the terminal, and with no
terminal to answer in it installs nothing: that is why you ask the person first and then pass `--yes`.

| What is missing | What the command does | Where it goes |
|---|---|---|
| Node 24 (none, or an older one) | downloads the official archive from nodejs.org and checks its SHA256 against nodejs.org's own list | `.node-runtime/` in this folder |
| the project's packages | `npm ci` | `node_modules/` in this folder |
| the Salesforce CLI (when no `sf` answers) | `npm install` of `@salesforce/cli` | `.sf-cli/` in this folder |
| the test browser | Playwright's Chromium, the exact build the tool's Playwright version expects | Playwright's cache in the user's folder, outside the project |

Git is the one thing it cannot install. `git --version` fails: macOS `xcode-select --install` (a system
dialog; the person accepts it); Windows the installer from <https://git-scm.com/download/win>; Linux the
distribution's package manager (the person runs it: it needs their password).

**The project's own tools are found by every command.** Each npm script loads
`scripts/lib/local-tools.mjs` first, which puts `.sf-cli/` and the running Node's folder on the PATH of
that command and of everything it starts. So after a project-local install of the Salesforce CLI,
`npm run org:login`, `org:add`, `discover` and the tests find it with nothing to configure.

**When Node itself was installed into `.node-runtime/`**, a plain `npm` is not on the PATH of your
shell (on Windows the PATH set by `setup.cmd` does not outlive that command either). Then, and only
then, start every command through the runner at the root, which needs nothing but a shell:

```bash
bash tool.sh doctor                 # = npm run doctor       (Windows: tool.cmd doctor)
bash tool.sh npm ci
```

No new terminal is needed for that. A new terminal is needed in one case only: the person installed Node
themselves with the installer from nodejs.org while this one was open.

**Worked:**

```bash
npm run hooks:install
npm run doctor -- --offline
```

every line has a tick, the last line reads "The offline rungs pass", and `npm run setup:state` is past
`machine`. (`npm run doctor`, without the flag, also asks for a signed-in org: one `✗ no authenticated org`
is expected until section 6.)

Every line doctor can print, and what you do:

| Line | Do |
|---|---|
| `✗ node v… is too old` | `bash setup.sh --install-only --yes` |
| `✗ dependencies are not installed` | the same, or `npm ci` |
| `! package.json moved since the last install` | `npm install` |
| `✗ the Salesforce CLI is not installed` | `bash setup.sh --install-only --yes` |
| `! sf CLI found at … but would not run` | the person's own CLI is broken; the tool will not replace it. Tell them |
| `! the Chromium … is not installed` | `npm run ui:install` |
| `! the tool's Chromium is installed but did not start: <error>` | read the error; reinstalling the same build will not change it. On Linux it usually names missing system libraries (`npx playwright install-deps chromium` needs an administrator: the person runs it) |
| `! no pre-commit hook` | `npm run hooks:install` |
| `✗ no authenticated org` | expected before section 6 |
| `✗ alias "<x>" is not authenticated (or its token expired)` | section 6 for that alias |

Doctor does not know the placeholder org from a real one: in the bare template it prints
`✓ engagement(s) with an org config: template-client (1)` and may end with "Ready". That is not "an org is
connected"; `npm run setup:state` is the judge of that.

`npm` prints `npm warn Unknown project config "playwright_skip_browser_download"` on every command. It is
expected; say so once if the person asks.

## 4. The offline proof

```bash
npm run verify
```

About two minutes, no org. **Worked:** it ends without an error and the summary reads `fail 0` (in the
template one test is skipped: the guard that compares proofs has no proven test yet).

## 5. The client (state `client`)

This state exists only in a clone of the template; a client's project is past it, and the two commands
`client:new` and `client:org` exist only in the template and in projects started from it.

Read `custom/README.md` first: the tour of a client's folder, the order in which it gets filled, and a
worked example of a filled one (`custom/_examples/filled-client/`). Then ask, in one message:

1. the client's short name (lower case, one word: it becomes the folder `custom/<client>/`);
2. the sandbox: a short alias for it (for example `<client>-qa`) and its login address (the address in
   the browser when they sign in: `https://<something>.sandbox.my.salesforce.com`, or
   `https://test.salesforce.com` when they do not know);
3. where the stories are. Offer the default first: the project's **Jira export** in
   `custom/<client>/project/jira/` (they export the project's issues from Jira as CSV with all fields, you
   run `npm run jira -- take`; that folder's README has the steps; the export is not committed). A folder of
   story pages and design documents on this computer, when they have one, is given as well (`--project`);
4. the prefix of test records, or propose one: `T` plus two letters of the client (five characters at
   most; shorter is better, other systems cap name lengths).

Then one command; say each value as you pass it:

```bash
npm run client:new -- <client> --org-alias <alias> --login-url <login address> --project <folder> --prefix <T…>
```

Leave `--project` out for "nowhere". What it does: renames `custom/template-client/` to `custom/<client>/`,
writes `clientWords`, `project` and a note of the first org into `engagement.json`, sets the prefix,
points `"@actions/*"` in `tsconfig.json` at the client, empties `.push-target` (the pre-push hook then
refuses every push until the person names the client's own repository there), and generates the
dependency record, the test index and the structure map again. It commits nothing and touches no org.

It works out everything before it changes anything, and refuses then, with nothing changed: a name that
is not a safe folder name, a name the template itself uses, a Windows device name, an alias that the
later `org:add` would refuse, tracked changes that are not committed, a second client. **A name that
already stands in the tool's own files is refused too** (`api`, `test`, `quote`: the boundary check
searches the tool for the client's word): keep the folder name and give a more particular word with
`--marker <word>` (the client's full name, the prefix of its custom fields). If something fails after
the first change, it puts everything back and says so; run it again.

**Worked:** a `✓` per change, exit code 0. Exit code 3 with `! still to run` means the client is created
and the generated files are owed: run the lines it names (`npm ci`, `npm run maps:refresh`).

Then add to `clientWords` in `custom/<client>/engagement.json`, when the person knows them, the prefix
of the client's custom fields and its tracker's project key, and check:

```bash
npm run verify
npm run test:project
```

`test:project` names the folder given. When none was given it names the project's own folder,
`custom/<client>/project/` (it exists from the start: it holds `jira/README.md`), with "a story:
stories/{key}", and then "Jira export: none in custom/<client>/project/jira" with the line that adds one.
For "nowhere" that is the right state: the stories then come from a Jira export (`npm run jira -- take`) or
are saved under `custom/<client>/project/stories/<key>/`. "NOTHING IS CONFIGURED" is printed only in a
project that has neither a `project` key nor that folder. Commit locally.

## 6. Sign in (states `org-config` and `signed-in`)

Not run for this page. Tell the person first: "A browser window opens now. Sign in to the **sandbox**
there as you normally do and approve the access request. Come back when the page says you can close it."

**A. A new client's first org:**

```bash
npm run org:login -- <alias> --instance-url <login address>
```

**B. A project that is already configured** (a colleague's project on this machine, or an expired
sign-in): use the alias and the address the config holds (`setup:state` prints the exact line), then
compare the sign-in with the config:

```bash
npm run org:login -- <the config's alias> --instance-url <the config's instanceUrl>
npm run org:whoami -- <the config's alias> --config custom/<client>/org/<org>.json
```

`org:login` runs `sf org login web`, which opens the browser, keeps the CLI's own output to itself and
then prints the allowlisted facts. If no window appears, add `--browser chrome` (or `edge`, `firefox`).
On a machine with no browser the CLI can open (a remote shell), say so and stop: no other sign-in is
set up here.

**Worked:** the lines `username`, `instance`, `org Id`, `status Connected`; in case B also
`✓ this sign-in is the org the config "<org>" names (org Id matches)`. `✗ … ANOTHER org` means the alias
points somewhere else: sign in again with the config's own address. Read the username to the person and
ask "is this you, on the sandbox?".

**Failed:** the command prints one of a few fixed sentences and never the CLI's own message, because that
message can hold a credential: the CLI is not installed (section 3); nobody is signed in, or the sign-in
expired (run it again); the sign-in was not finished in time (run it again); the network, a VPN or a proxy
(ask the person to switch it off or to get the proxy settings from their IT; do not work around it); the
login address was not accepted (ask for the sandbox's own address). For anything else it says to run the
CLI by hand in a terminal: the person does that and reads the message themselves; do not ask them to paste
it into the chat.

**In case B, read `custom/<client>/SETUP-NOTES.md` now, when the project has one, and follow it**: it
says what this client needs beyond this page (which org is the default, what the person's user must hold
in the org, where the stories are, which tests are not run without the owner's word). Then go on wherever
`setup:state` stands, normally section 7.5. The person's own username is bound
to the org in the ignored `custom/<client>/local/identity/<org>.json` by the dashboard's **Run as →
Connect**; until then the tool uses the config's alias.

## 7. Describe the org, check that it is a sandbox, adopt it (state `org-config`)

Not run for this page.

**7.1**

```bash
npm run org:add -- <client> --alias <alias>
```

It checks the name first (a name the config loader would refuse is refused before anything is asked or
written), then reads the org (name, address, `IsSandbox`, organization type, trial expiry, the API
version it serves) and writes `custom/<client>/org/<alias>.json`. It never writes a secret and never
allows writes. `… already exists — refusing to overwrite it` means this step is done: go to 7.3.

**7.2 Which class of org is it? Measured, before anything else is done with the org.**

```bash
npm run org:whoami -- <alias> --config custom/<client>/org/<alias>.json
```

Its line `class` is the org's own answer to one query (`IsSandbox`, the organization type, the trial
expiry). The config's `"isSandbox"` is a note of what `org:add` read, not the measurement.

| `class` says | What you do |
|---|---|
| `sandbox (IsSandbox true)` | go on. This is the only class set-up is meant for |
| `trial or demo org, NOT a sandbox` | stop and tell the person exactly that. Nothing is adopted, captured or created there unless **they** add `nonSandboxTrial` with a reason to the config (section 8); never call it a sandbox |
| `NOT a sandbox and no running trial` (a `✗` line: read as PRODUCTION) | **stop.** Tell the person, delete the config file `org:add` wrote, and do not go on with this org. There is no read-only road for it |

This holds on a resume and for a project that is already configured: `setup:state` measures the class
itself and stops at `org-class` or `not-a-test-org`. And it is enforced, not only written here:
`npm run client:org` measures the class and refuses to adopt such an org; `npm run discover` asks the org
what it is before it reads anything and refuses; the write gate reads the same facts before every write
(`base/rlm-infra/src/write-gate`).

**7.3 One command puts the real org in the placeholder's place:**

```bash
npm run client:org -- <alias>
```

It measures the org's class first and refuses anything but a sandbox (or an allowed trial) before it
changes a file. Then it deletes `org/example-sandbox.json`, sets `defaultOrg`, and generates the dependency
record and the maps again. It does only what is not done yet, and brings git's index to the intended state
on every run, so after an interruption you run the same command again. A failure after a change says what
was changed; it never says "nothing was changed" then.

**7.4**

```bash
npm run doctor -- custom/<client>/org/<alias>.json
npm run auth:verify -- custom/<client>/org/<alias>.json
```

**Worked:** doctor prints `✓ alias "<alias>" resolves and the token is valid`; `auth:verify` names the
user and the org and reports no refusal; `git status` shows the org config (address, Id, alias) and no
secret. Commit locally.

**7.5 The first capture of the org: you run it, now** (state `capture`). Not run for this page.

Do not leave this for later and do not hand it to the person. Check first: `npm run setup:state` says
whether a capture exists and how old it is. One younger than a week: skip this step and say so ("the
capture of <date> is used").

Otherwise tell the person in one sentence: "I am now taking a read-only capture of the org: its fields,
rules, flows, catalog and prices. Nothing is created or changed in the org; it takes a few minutes."
Then run it and wait for it to end:

```bash
npm run discover -- custom/<client>/org/<alias>.json
```

Then show that it worked with one query against the capture, which makes no call to the org:

```bash
npm run org:find -- quote
```

Tell the person what the capture holds, with the counts from the discover command's own output (objects,
fields, rules, flows, products, price book entries: whatever it printed), and where it lives:
`custom/<client>/artifacts/<alias>/`, on this computer only, not in git.

**If discovery fails or reports gaps** (no read access to an object, an API limit, a timeout): say which
object or which limit, in the words of its output, and go on with the rest of set-up. It is fatal only
when nothing was captured (`npm run setup:state` still says `capture`): then stop at this step, tell the
person what the output named, and do not run tests that read the capture.

## 8. May this sandbox hold test records? (state `write-gate`)

Ask the person **once**: "May the tool create test records in this sandbox and delete them afterwards, and
who agreed?" Record the answer, so that a later session does not ask again:

```bash
npm run setup:state -- --road write        # they said yes
npm run setup:state -- --road read-only    # they said no
```

**Yes.** **They** add to `custom/<client>/org/<alias>.json`, in their own words (offer to open the
file; do not write the sentence):

```json
"writesAllowed": true,
"writesAllowedReason": "<why this sandbox may hold test records, and who agreed, with the date>",
"clientFacing": true
```

For a trial or demo org (7.2) they must add this as well, and it is their decision alone:

```json
"nonSandboxTrial": { "allowed": true, "reason": "<why this trial org may hold test records, and who agreed>" }
```

Then prove the safety chain on one record (not run for this page):

```bash
npm run write:verify -- custom/<client>/org/<alias>.json --dry-run
npm run write:verify -- custom/<client>/org/<alias>.json
```

**Worked:** one Account is created, the ledger holds its Id, it is deleted by that Id, nothing is left.
`REFUSED — this user cannot delete: …` is a missing permission or a trigger that blocks the delete: the
client's admin grants it; do not work around it. `write gate refused: …` names which half refused.

**No.** Record it (`--road read-only`), do not ask again and do not edit the config. `setup:state` then
leads to `ready (read-only road)`. Set-up continues on the read-only road, and you say
what stays untested: in section 10 only the rows marked "read-only" are run; `write:verify`,
`example-story`, `test:smoke`, every test that works through the screen and every story test are **not
run** (a test that uses the screen passes the write gate first, whatever it creates). Put that sentence
into the closing checklist.

## 9. The tool's browser session, and personas

Not run for this page. The tool needs **no sign-in of its own**: its browser session (`openPageSession`
in `base/rlm-ui-test`) is opened with the sign-in the `sf` CLI already holds, and the tool writes none of
it to disk. Check it, read-only:

```bash
npm run auth:verify -- custom/<client>/org/<alias>.json --ui
```

**Worked:** it opens the org's pages as the signed-in user and reports them reached. A login page
instead means the sign-in expired: section 6B.

Personas (a run as a QA user through Login As) are set up only when the org config has a
`personaAccess` block; the same command then checks them. Without that block, skip this: tests run as
the connected user. `npm run ui:sessions` measures how many browser sessions the org tolerates at once;
it is for later, before raising `caps` in the config.

## 10. The first proofs, in order (state `first-proofs`)

Not run for this page, except `npm run verify`.

| # | Command | Road | A good result |
|---|---|---|---|
| 10.1 | `npm run verify` | read-only | ends without an error, `fail 0` |
| 10.2 | `npm run setup:state` | read-only | the line "capture of the org" has a tick and an age (the capture was taken in step 7.5) |
| 10.3 | `npm run org:find -- quote` | read-only | prints fields, rules or flows that mention the word, from the capture, with no org call |
| 10.4 | `npm run test:run -- example-org-check` | read-only | prints a verdict and a report folder |
| 10.5 | `npm run test:run -- example-story` | needs section 8 "yes" | works through the screen and creates nothing; a verdict, a report with a video |
| 10.6 | `npm run launch -- custom/<client>/org/<alias>.json`, run in the background; then open `http://127.0.0.1:4331` for the person (`open <url>` on macOS, `start <url>` on Windows) | read-only | the **Run Tests** page lists the two examples with the verdicts of 10.4 and 10.5 |

The two examples are run as ordinary runs on purpose: that is what gives them a last verdict in the list
and on the dashboard. `npm run test:smoke` is a different thing, the check of the kit itself after its
code changed: its runs are marked as smoke runs and do not count as a test's last verdict. Do not use it
here.

Open the report of 10.4 or 10.5 for the person (`custom/<client>/reports/<runId>/report.html`): the
header names the org and them as the user; the example on screen has a video that plays.

Never stop the dashboard while a test is running in it: a run cut off mid-way leaves its records in the
org (`npm run cleanup -- <config>` lists them and deletes them by ledger).

## 11. The first test (state `ready`)

Tell the person how to ask:

> Write one sentence: **test story ABC-12** (the story's key), or **test** and the feature's name. I read
> the story and the org, show you the list of scenarios, walk them on screen, write the script, prove it
> by two replays and close with the verdict per acceptance criterion.

The sentence that makes a chat work to the end on its own:

> **test story ABC-12, go to the end without asking: the proven script and the report**

Where the result is: `custom/<client>/reports/<runId>/report.html`, with the video and the screenshots
beside it; the dashboard's **History** page lists every run with its report. `CLAUDE.md` holds the rules
of a test task; `docs/NEW-PROJECT.md` part C shows what the person will see at each stage.

## 12. When something goes wrong

The cause first, then what you do.

| What you see | Cause | Do |
|---|---|---|
| a run stops in the middle, the video freezes, "RUN STOPPED" | the computer went to sleep, or the lid was closed | such a run is not a result: run it again. Keep the machine awake for long runs: on macOS `caffeinate -i npm run test:run -- <id>` (the command exists here; no run was made under it); on Windows the person sets the power plan to never sleep while plugged in |
| `net::ERR_NETWORK_CHANGED`, or "Check your Internet connection" on a page that was loading | the network changed (Wi-Fi to cable, VPN on or off) | the tool retries once; if the run stopped, run it again when the network is steady |
| a login page instead of the org; `alias "<x>" is not authenticated` | the CLI's sign-in expired or was revoked | section 6B, when no test is running on that org |
| `org <x> already has N session(s) at work and its cap is N` | every slot on the org is taken | `npm run test:slots` shows by whom; wait, or add `--wait` to join the queue. Never go round it |
| `write gate refused: …` | section 8 was not done, or the org is not a sandbox | section 8; never production |
| `REFUSED — this user cannot delete: …`, or a page says the user lacks access | a permission set the user does not hold | name the permission to the person; the client's admin grants it. Do not change the org yourself |
| `! package.json moved since the last install` | the code was updated after the last install | `npm install` |
| `npm` or `sf` is "not found" after a successful set-up | Node lives in `.node-runtime/` only | start the command through `bash tool.sh …` (`tool.cmd …` on Windows) |
| `sf` commands fail with a network or certificate error | a proxy or VPN blocks the CLI | ask the person to switch it off or to get the proxy settings from IT |
| `several engagements under custom/` | two client folders with an `org/` | one client per repository; ask the person |
| `tree: docs/STRUCTURE.md is out of date`, or the dependency-map guard fails in `npm test` | files were added or removed, the client folder was renamed, or the tool changed on purpose | `git add` your new files, then `npm run maps:refresh` |
| `client:new` says `REFUSED before anything was changed` | the preflight; nothing to undo | do what the line says and run it again |
| `client:new` says `FAILED and was undone` | a step failed and the tree was put back | run it again; if it fails the same way, show the person the line |
| `pre-push: REFUSED` | the remote is not in `.push-target` | do not push; tell the person |

More: `ONBOARDING.md` section 11, `docs/NEW-PROJECT.md` "When something goes wrong",
`docs/KNOWN-DEFECTS.md`.

## 12A. When a step does not work as written

**The stance.** Parts of this document were rehearsed by running them, and parts were written from the code
and never run. Know which is which:

| Rehearsed by running (macOS, zsh) | Written from the code, never run |
|---|---|
| sections 2 to 5 and 13: `setup.sh --check`, `npm ci`, hooks, `doctor --offline`, `verify`, `client:new`, `setup:state` in every state it can reach without an org, `setup:report` | everything that needs an org: sections 6 to 11 (`org:login`, `org:whoami` signed in, `org:add`, `client:org`, `discover`, `write:verify`, the first proofs, the dashboard); the install of Node by `setup.sh --install-only`; `tool.sh`; **everything on Windows** (`setup.cmd`, `scripts/setup.ps1`, `tool.cmd`) **and on Linux** |

For the second column the CODE is the truth and this document is a draft. When the document and what a
command prints disagree, read the script that printed it and go by what it does:

| Step | The files to read |
|---|---|
| the machine, the install | `setup.sh`, `setup.cmd`, `scripts/setup.ps1`, `scripts/setup.sh`, `scripts/setup.mjs`, `scripts/lib/machine.mjs` |
| a command when Node is only in this folder | `tool.sh`, `tool.cmd`, `scripts/lib/local-tools.mjs` |
| "can this machine run a test?" | `scripts/doctor.mjs` |
| where set-up stands | `scripts/setup-state.mjs`, `scripts/lib/setup-record.mjs` |
| the sign-in and the org's class | `scripts/org-whoami.mjs`, `scripts/lib/sign-in.mjs`, `base/rlm-infra/src/rules/` |

**A failure this document does not cover**, in this order:

1. Read the whole error, not its last line.
2. `npm run setup:state`: where does set-up stand now?
3. Find the script and the line that failed (the table above).
4. Check the usual causes below.
5. Try the smallest fix. Run the step again. Only then go on.

Never run the same command a third time without having changed something.

**The usual causes.** "Verified" means it was checked on the machine this page was rehearsed on; the
others are written from the vendors' documentation and the tool's code, and were never met here.

| Where | What you see | Check | Fix |
|---|---|---|---|
| Windows | `setup.cmd` or a `.ps1` "cannot be loaded because running scripts is disabled" | `powershell -Command Get-ExecutionPolicy -List` | `setup.cmd` starts PowerShell with `-ExecutionPolicy Bypass` for its own script (read `setup.cmd`); for another script: `powershell -ExecutionPolicy Bypass -File <script>`, this session only. Do not change the machine's policy |
| Windows | `npm` "is not recognized", or a spawn of `npm` fails with ENOENT while `npm.cmd` works | `where npm` | in PowerShell or a script call `npm.cmd`; the tool's own scripts already do (`scripts/lib/cli.mjs`). Or use `tool.cmd <script>` |
| Windows | "The filename or extension is too long", ENAMETOOLONG, or a command breaks at a space | the folder's full path: its length, a space in it | clone into a short path without spaces (`C:\qa\<name>`); `git config --global core.longpaths true` for git itself |
| Windows | a `.sh` fails with `\r: command not found` | `git config core.autocrlf` | the repository forces LF (`.gitattributes`, verified); a clone made before that or with the rule overridden: `git add --renormalize .` then check out again. Run `.sh` files only in Git Bash or WSL; on Windows use the `.cmd` |
| Windows | the test browser does not download, or starts and closes at once | `npx playwright install chromium` by hand; the antivirus's log | ask the person to have IT allow Playwright's folder (`%LOCALAPPDATA%\ms-playwright`) or the download host. You do not switch protection off |
| Windows | "symbolic link" or privilege errors | none needed | the tool makes copies, never links: such an error comes from something else; read it again |
| Windows | very slow, or files "not found" just after being written | is the home folder or the clone on a network drive (`\\server\…`, a mapped letter)? | clone onto a local disk; `PLAYWRIGHT_BROWSERS_PATH` moves the browser cache to a local folder |
| any | `npm ci` hangs or fails with ECONNRESET, ETIMEDOUT, a certificate error | `npm config get proxy https-proxy registry cafile`; are `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` set (`npm run setup:report` lists the names)? | with the PERSON's values: npm reads `npm config set proxy …`, `https-proxy …`, `cafile …` and the `HTTPS_PROXY` family; the Salesforce CLI reads `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`; the browser download reads `HTTPS_PROXY`, and `NODE_EXTRA_CA_CERTS` for a company certificate. Never write a proxy password into a file of the repository |
| any | the wrong Node runs (`node --version` is not 24) | `which -a node` (Windows: `where node`); is nvm, fnm, volta or asdf active? | select 24 in the version manager for this shell, or use `bash tool.sh …` / `tool.cmd …`, which take the project's own Node (verified on macOS for `which -a`) |
| any | `sf` behaves oddly, or `sfdx` is what answers | `sf --version`; `which -a sf sfdx` | the tool needs `sf` (`@salesforce/cli`); the retired `sfdx` (`sfdx-cli`) shadows it when both are installed globally: `npm uninstall --global sfdx-cli`, with the person's word |
| any | ENOSPC, "no space left on device", an install that stops half-way | `df -h .` (Windows: `dir`) | the person frees space (about 2 GB are needed: packages, the CLI, the browser); then the same command again |
| any | the sign-in fails at once with an "invalid grant" or a time error | the clock: is it right to the minute? | the person sets the clock to automatic; then sign in again |
| any | no browser window opens for the sign-in (a server, a remote shell) | `npm run org:login -- <alias> --instance-url <url> --browser chrome` | that flag is all the tool has. The Salesforce CLI on this machine offers `org login web`, `jwt`, `sfdx-url` and `access-token` (verified with `sf org login --help`; no device login): the last three need a secret and are NOT used from a chat. Tell the person: the sign-in needs a desktop session with a browser on this machine |
| any | `the signed-in org is ANOTHER org than the config names`, on an org that worked before | was the sandbox refreshed? A refresh gives it a new org Id | tell the person. The config holds the old Id on purpose; the person confirms the refresh, and the org is described again (`npm run org:add`), never by editing the Id by hand |
| any | `org <x> already has N session(s) at work and its cap is N` | `npm run test:slots` | a colleague is at work: wait, or `--wait`. Never go round it (the cap is per machine: two machines share the org's real limit without seeing each other) |
| any | a long step stops, the video freezes | did the machine sleep? | run it again awake: macOS `caffeinate -i <command>` (verified: the command exists here); Windows: the person sets "sleep: never" while plugged in (`powercfg /change standby-timeout-ac 0`); Linux `systemd-inhibit <command>` |

**What you may repair yourself, and what you may not.**

| You may | You may not, even to get unstuck |
|---|---|
| the environment: install what is missing, set PATH or a proxy variable for the session, npm's configuration for a proxy with the person's values | weaken or skip the check of which org may be used, the write permission, the guard of the reference examples, or anything that keeps a secret off the screen |
| the set-up scripts and documents IN THIS CLONE when they are wrong for this machine: a local commit with a clear message, and `npm run verify` must still pass | change the org; push; delete the person's files |
| | edit a file of `kit/` or `base/` that tests stand on (`npm run test:deps -- <id>` lists them) without telling the person that proofs will then need a confirming run |

**Everything found goes back to the tool's owner.** Run `npm run setup:report` (add `-- --failed "<command>"
--exit <code>` for the last command that failed). It writes one file that git does not take
(`custom/<client>/local/setup-report.md`; `setup-report.md` at the root before a client exists) and prints its
path: the system, the versions, the machine checks, which proxy variables are set (names only), what
`setup:state` and `doctor` say. It holds no token and no proxy value; usernames are cut to their domain; org
Ids are kept, they are not secret. Under its heading "What I had to change" append one entry per deviation you
made, each as `### <number>. <step>: <what>`: what was wrong, what fixed it, and the diff of any file you
changed. Running the command again keeps those entries. At the end tell the person, in one sentence, to send
this file to whoever gave them the repository.

## 13. The closing checklist

Print it for the person, filled in from what the commands answered (`setup:state`, `org:whoami`,
`doctor`), never from memory:

```text
Installed in this folder:    Node <version> (<this folder | already on the machine>), packages, Salesforce CLI <version>
Installed outside it:        the test browser <version>, in Playwright's cache in your user folder
Client:                      custom/<client>/   (new | already set up)
Org connected:               <alias>  <instance address>  signed in as: <username>
Class of the org, verified:  sandbox (IsSandbox true)  |  trial org, NOT a sandbox (allowed by nonSandboxTrial)
May hold test records:       yes, the reason is written by you  |  no: read-only
Capture of the org:          taken <date>, <counts from discover's output>; in custom/<client>/artifacts/<alias>/ (not in git)
Passed:                      doctor, verify (<n> tests), example-org-check, example-story, dashboard
Not run, and why:            <each skipped step; on the read-only road: write:verify, example-story, every test through the screen>
Fixes needed on this machine: set-up needed <N> fixes here; they are in <path of setup-report.md>; please send that file on
Left in the org:             nothing | <what>
Nothing was pushed. Nothing secret was written into this project's files, into git or into this
conversation. The Salesforce CLI keeps its own sign-in on this computer, in your user folder: that is how
you stay signed in.

The three commands you will use most:
  npm run test:list                       every test with its last verdict
  npm run test:run -- <id> --headed       replay one test and watch it
  npm run launch -- custom/<client>/org/<alias>.json     the dashboard, http://127.0.0.1:4331
To test something new, write to me:  test story <key>
```
