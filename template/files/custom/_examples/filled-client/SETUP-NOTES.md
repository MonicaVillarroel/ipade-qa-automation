# Set-up notes of this client (EXAMPLE; a made-up client)

Copy the shape. A client may keep `custom/<client>/SETUP-NOTES.md`: what a new colleague's machine needs
for THIS client beyond the general runbook. `docs/SETUP-WITH-CLAUDE.md` tells Claude to read it when it
exists (state `signed-in`, "a project that is already configured"). Everything here names the client, so
it lives on the client's side and never reaches a template.

## The org to sign in to

- Default org: `template-sandbox` (`custom/<client>/org/template-sandbox.json`), a sandbox. Sign in with **your own** user:
  `npm run org:login -- template-sandbox --instance-url https://template--sandbox.sandbox.my.salesforce.invalid`
- Then `npm run org:whoami -- template-sandbox --config custom/<client>/org/template-sandbox.json` must say the org Id matches.
- Never `org:add` and never `client:new` here: the client and its org config exist.

## What your user needs in the org (the tool cannot grant it)

| For | Your user needs | How a missing one shows |
|---|---|---|
| every test | the app "Template Client Sales"; read on setup objects | a page says "insufficient privileges" |
| the approval tests | permission set `TPL_Quote_Approval` | the Submit button is not on the page |
| tests as a seller (`--persona salesRep`) | "Login As any user" for you | `auth:verify --ui` names the persona it could not reach |

When a check shows one is missing, Claude tells you exactly what to ask the client's admin for. It does not
change the org.

## Where the stories are

`engagement.json` points at `~/Projects/<client>-analysis`. It is not in this repository: ask the team for
your copy and put it at that path, or tell Claude where yours is. `npm run test:project` says what it finds.

## Tests that are not run without the owner's word

| Test | Why |
|---|---|
| `approval-chain` | it presses Submit for Approval, and the org mails the real approvers' queue |

## Several people on this sandbox

The session cap (`caps.sessions`: 3) is counted on each machine separately. Agree in the team's channel who
runs what; `npm run test:slots` shows only your own machine.
