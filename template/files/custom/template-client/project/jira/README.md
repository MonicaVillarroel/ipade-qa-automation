# The Jira export of this project

Put the project's Jira export here: one CSV file. The newest one is the source of stories when the project
keeps no folder of story pages on this machine (`npm run test:project -- <KEY>` then prints the story from
it, with the export's date).

**The exports are not in git** (`.gitignore`): an export holds people's names and their comments. Only this
page is tracked. Each person takes their own copy.

## How to make one

1. In Jira: **Filters → View all issues** (or the project's own filter), so that every story is listed.
2. **Export → Export Excel CSV (all fields)**. "All fields" matters: the acceptance criteria and the
   comments are fields.
3. The browser saves a file whose name holds "Jira" and ends in `.csv`, into your Downloads folder.
4. Here: `npm run jira -- take`. It copies the newest such file from Downloads into this folder under a
   dated name (`YYYY-MM-DD-jira-<n>.csv`), leaves the download where it is, and prints what changed against
   the previous export. Another folder than Downloads: set `JIRA_DOWNLOADS=<folder>`.

## From Jira's API (optional)

Instead of a browser export, `npm run jira:pull` reads every issue of the project from Jira's API and writes
an export of the same shape here (`YYYY-MM-DD-jira-api-<n>.csv`), then prints what changed against the
previous one. It needs two things:

1. In `custom/<client>/engagement.json`:
   `"jira": { "site": "https://<name>.atlassian.net", "project": "<KEY>", "credentials": "~/.config/<client>-jira/jira.env", "acceptance": "Acceptance Criteria" }`
   (`acceptance` is the name of the field that holds the acceptance criteria in this Jira; write `"none"` when the
   tracker has no such field, otherwise a pull that does not find the field refuses).
2. The credentials file it names, outside the repository, mode 600, two lines: `JIRA_EMAIL=` and
   `JIRA_API_TOKEN=` (an Atlassian API token the person makes in their own account). Never commit it and
   never paste the token into a chat.

With that in place `npm run test:project -- <KEY>` pulls by itself first when the newest export is more than
six hours old (a failure only says so, and the export on disk is read), and `npm run jira -- files <KEY>`
downloads one issue's attachments into `files/<KEY>/` here. Both only read.

A comment on a story is written by `npm run jira:post` (see the repository's CLAUDE.md): drafted from a run,
sent only after the owner's yes to that draft. Without `"jira"` in `engagement.json` these commands say what
is missing and do nothing; the browser export above keeps working.

## How to read it

```bash
npm run jira -- <KEY>       # one story: type, status, assignee, summary, description, acceptance criteria, links, comments
npm run jira -- --list      # every issue: key | type | status | assignee | summary
npm run jira -- --diff      # what changed between the two newest exports
npm run jira -- --where     # which export is the newest here, and how old it is
```

An export is a snapshot: say its date when you quote a status. Take a new one when a task depends on
something that changed since.
