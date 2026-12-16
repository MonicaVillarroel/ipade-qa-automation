# example-story

An example of the format, kept in the tool (`kit/examples/`). The story is invented; the shape is the one
every story test has. It only reads and looks, so it runs on any org and makes a quick check that the
sign-in, the browser, the video and the report work there.

## Scenarios

| # | What is checked | Expectation, and whose |
|---|---|---|
| 1 | The App Launcher's search offers Accounts and opens the Accounts list | AC1, this example's own |
| 2 | An account's page shows the account's name in its heading | AC2, this example's own; the name is the org's (query) |

Variants: none. Out: creating or changing anything; another user's rights.

## What the walk showed (2026-12-03, as the connected admin)

- The App Launcher is `button "App Launcher"`. Its search box has the placeholder "Search apps and items...".
- A result is `option "Accounts"` (exact name: the search for "Accounts" also offers "Associated Accounts").
  Pressing it sent 11 server calls and landed on `/lightning/o/Account/list`.
- An account's page has two visible `h1`: the app's name and the record's. The heading is found by the
  record's name, not by position.
- A record page opened by address (`run.recordPath`) does not depend on the app the session is in.

## Versions

| Version | Proven by | Change |
|---|---|---|
| 1 | see `test.json` → `proven` | first script from the walk |
