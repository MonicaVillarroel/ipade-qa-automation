# `org/` — one file per Salesforce org

An `OrgProfile` adapter input. `example.json` beside this file is the annotated template with every
field explained; it is **skipped by name** by every reader. `example-sandbox.json` is a placeholder that
lets the offline checks pass and cannot connect to anything; delete it when you add the first real org.

## Add your org

```bash
sf org login web -a <your-sf-alias>
npm run org:add -- <client> --alias <your-sf-alias>
```

`org:add` asks the org what it is rather than asking you: `instanceUrl`, `orgId` and `isSandbox` are read
and written for you (your own username goes to the ignored `local/identity/`; the API version is
discovered on every connection and not written). It never invents them, and it
never writes a secret.

Prefer to do it by hand? Copy `example.json` to `<org>.json` and fill in `org`, `alias`,
`instanceUrl`, `isSandbox`. Then check it:

```bash
npm run doctor -- custom/<client>/org/<org>.json
```

## Two things this file must never contain

**No secret. Ever.** Not a token, not a client id, not a client secret. Org configs are committed;
secrets live in `.env`, and a config names only the *variable names* — which is why
`$externalClientAppExample` in the template declares `RLM_ECA_CLIENT_ID` rather than a value.
`rlm-infra/secrets` redacts those names from every log, trace and report.

**No `writesAllowed` that you have not thought about.** It is one half of the write gate; the other
half is the org's own facts. `org:add` deliberately leaves it out and prints the follow-up command
instead, because the field requires a *stated reason* — a sentence about this engagement that no tool
can write for you. Without it the org is read-only, which is the correct default and enough for
`discover` and `compare`.

## The two auth methods, and when each one is right

`authMethod: "sf-cli"` — the zero-setup path, and the default. `sf org login web -a <alias>` and
nothing else; the CLI owns the token lifecycle, so this repo never stores or refreshes anything.

`authMethod: "external-client-app"` — needed for the headless/CI path where no authenticated CLI
exists, and for UI tests that mint a frontdoor session per worker. Set the block shown in
`example.json` under `$externalClientAppExample` and put the values in `.env`.

Verify whichever you chose against the live org:

```bash
npm run auth:verify -- custom/<client>/org/<org>.json
```

## `isReference` — say it only when it is true

It marks the golden-baseline org: the one truth other orgs are compared against. Leave it `false`
unless somebody has actually designated this org as the etalon.

The reason is what a cross-org comparison then reports. Between two orgs where neither is the
reference, a difference means **they disagree** — not that one is wrong, and the report says exactly
that. Setting `isReference` to make the report quieter invents an authority that does not exist.
