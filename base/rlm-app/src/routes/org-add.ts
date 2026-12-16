// ══════════════════════════════════════════════════════════
// ── org-add — Add sandbox from the browser ─────────────────
// ══════════════════════════════════════════════════════════
//
// `POST /api/sandboxes`. It answered 501 for a real reason: an org config carries the write-gate
// permission and its stated reason, and a permission granted through a browser form is one nobody
// reviewed. That reason still holds — and it is exactly what this does NOT do. The file written here is
// `org:add`'s file, from the same code (`rlm-infra/org-config/add.ts`): every value read from the org,
// and no `writesAllowed`. Adding an org grants nothing; writing to it is still a hand edit, in git.
//
// Order is load-bearing: everything that can be refused WITHOUT a browser is refused first — a bad alias,
// an org name or alias this engagement already has — so a person is never sent to sign in for an add that
// was going to fail anyway.

import type { LoginWebInput, LoginWebResult, MeasuredOrg, OrgIdentityInput } from "@rlm/infra";

export interface OrgAddRequestBody {
  /** The `sf` alias to store the login under — also the org name unless `org` is given. */
  alias?: string;
  /** Where to sign in: `https://test.salesforce.com`, `https://login.salesforce.com`, or a My Domain URL. */
  loginUrl?: string;
  org?: string;
}

export interface OrgAddDeps {
  /** Aliases and org names this engagement already declares — refused rather than shadowed. */
  existing: () => Array<{ org: string; alias: string }>;
  validateAlias: (alias: string) => void;
  login: (input: LoginWebInput) => Promise<LoginWebResult>;
  measure: (input: OrgIdentityInput) => Promise<MeasuredOrg>;
  /** Writes the config and returns its path. Refuses to overwrite. */
  write: (m: MeasuredOrg) => string;
  browser?: LoginWebInput["browser"];
  send: (event: object) => void;
}

/** Never throws — every outcome is a frame, because SSE headers are already out. */
export async function addOrg(deps: OrgAddDeps, body: OrgAddRequestBody): Promise<void> {
  const { send } = deps;
  const alias = (body.alias ?? "").trim();
  const org = (body.org ?? "").trim() || alias;
  const loginUrl = (body.loginUrl ?? "").trim().replace(/\/+$/, "");

  try {
    if (!alias) throw new Error("an alias is required — it names this org's login in the sf CLI");
    deps.validateAlias(alias);
    if (!/^https:\/\/[A-Za-z0-9.-]+$/.test(loginUrl)) {
      throw new Error(
        `"${loginUrl}" is not a login URL — use https://test.salesforce.com for a sandbox, ` +
          "https://login.salesforce.com for production or a trial, or the org's My Domain URL",
      );
    }
    const clash = deps.existing().find((o) => o.org === org || o.alias === alias);
    if (clash) {
      throw new Error(
        `this engagement already has ${clash.org === org ? `an org named "${org}"` : `the alias "${alias}"`} ` +
          `(org "${clash.org}", alias "${clash.alias}") — choose another, or switch to it`,
      );
    }
  } catch (e) {
    send({ type: "error", message: (e as Error).message });
    return;
  }

  send({
    type: "log",
    message:
      `opening ${deps.browser ?? "the default browser"} on ${loginUrl} — sign in to the org to add. ` +
      "The config records whoever signs in as this org's own user.",
  });

  let stored: LoginWebResult;
  try {
    stored = await deps.login({ alias, instanceUrl: loginUrl, ...(deps.browser ? { browser: deps.browser } : {}) });
  } catch (e) {
    send({ type: "error", message: (e as Error).message });
    return;
  }

  try {
    send({ type: "log", message: `signed in as ${stored.username} · asking the org what it is…` });
    const m = await deps.measure({ org, alias, instanceUrl: stored.instanceUrl, username: stored.username });
    const path = deps.write(m);
    send({
      type: "done",
      ok: true,
      org,
      alias,
      path,
      name: m.facts.name,
      isSandbox: m.facts.isSandbox,
      nonProd: m.nonProd,
      message:
        `added "${m.facts.name || org}" (${m.facts.isSandbox ? "sandbox" : m.nonProd ? "trial/demo" : "PRODUCTION — read-only"}) → ${path}. ` +
        "Writes stay off until writesAllowed and its reason are added by hand. Commit the new file.",
    });
  } catch (e) {
    // The login succeeded and is kept: it is the CLI's, reusable by `org:add` from a terminal, and
    // removing it would only make the retry ask the person to sign in again.
    send({ type: "error", message: `signed in, but the config was not written: ${(e as Error).message}` });
  }
}
