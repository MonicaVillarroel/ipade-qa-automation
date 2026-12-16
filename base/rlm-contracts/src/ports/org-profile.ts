// ── OrgProfile — the one port WITHOUT a base default: every org differs ──
//
// Mirrors custom/{client}/org/{org}.json. NEVER carries a secret: env var NAMES
// are configuration, env var VALUES are credentials, and only names live here.

import type { PersonaBindings, PersonaId } from "./persona";

export type AuthMethod = "sf-cli" | "external-client-app";

/**
 * One shared set of QA users for the whole team, reached with Salesforce's own Login As.
 *
 * The operator signs in ONLY as themselves; a run that names a persona is switched into that user by the platform
 * (Setup → Users → Login, done by the tool). Nobody holds a QA user's password, MFA factor or token, and the
 * platform's Setup Audit Trail records who logged in as whom. It needs the operator to be allowed Login As on the
 * org — the tool reports a refusal by name and never widens a permission to get past it.
 */
export interface PersonaAccess {
  via: "login-as";
  /** personaId → the QA user's username on THIS org. */
  personas: Readonly<Record<PersonaId, string>>;
}

/** ECA credential flow config. Values are env var NAMES — never the secrets themselves. */
export interface ExternalClientAppConfig {
  clientIdEnv: string;
  clientSecretEnv: string;
  /** e.g. "https://test.salesforce.com" for a sandbox. */
  loginUrl: string;
  /** `web` is required only when UI tests need a frontdoor session. */
  scopes?: string[];
}

export interface OrgProfile {
  /** Stable org key — names artifact/baseline directories. */
  org: string;
  /** Human label for reports and the UI. */
  label?: string;
  /** `sf` CLI alias (sf-cli auth) and the display name in multi-org lists. */
  alias: string;
  /**
   * The username `alias` resolves to, as `org:add` measured it. Optional because older configs lack
   * it — but when present it is the expected identity of the default persona, and the tool checks the
   * org's answer against it after connecting. Absent → that check is INERT and says so.
   */
  username?: string;
  /**
   * The Organization Id `org:add` measured. When present, EVERY token the tool opens on this org — the org's own
   * alias, each persona, the cleanup identity — is checked against it (`userinfo.organization_id`), and a token
   * of another org is refused before anything is created. Without it a persona bound to another sandbox's alias
   * passes the username check: that user exists, just in the wrong org. Absent → the instance host is compared
   * instead, which is the weaker check, and older configs fall to it.
   */
  orgId?: string;
  instanceUrl: string;
  /** Pin an API version; omitted → discovered from the org (latest served). */
  apiVersion?: string;
  /** Platform release, e.g. "262" — recorded into captures and baselines. */
  release?: string;
  isSandbox: boolean;
  /** The golden-baseline org: the one truth other orgs are tested against. */
  isReference?: boolean;
  /**
   * The Lightning app a UI run drives, as the org's URL spells it — e.g. `standard__<Name>` for an app
   * the platform ships, `c__<Name>` for one this org built. COPIED from the org's address bar, never
   * constructed here: the prefix rule is the platform's and an engagement that pastes what it sees
   * cannot get it wrong.
   *
   * ── Why this is an org fact and not a preference ──
   *
   * A record URL without an app (`/lightning/r/{object}/{id}/view`) does not name a page — it names a
   * record, and the platform decides which page to render from whichever app the SESSION last used.
   * Measured on one org, in three different disguises before the cause was found: the same quote showed
   * different tabs, a link to a new quote surfaced a previously open record instead, and a step reported
   * an out-of-the-box control missing. All three were one thing — an app-agnostic URL resolving
   * differently for a person (whose browser remembers an app) than for automation (whose session does
   * not, and falls back to the user's default).
   *
   * So this pins it: declared → every record URL is built as `/lightning/app/{lightningApp}/r/…` and the
   * run lands in the same app every time. Absent → the old app-agnostic URL, which is correct for an org
   * where every app renders the same page and is the reason this stays optional.
   *
   * **Prefer a STANDARD-navigation app.** A console app opens records as workspace tabs and restores the
   * ones left open, so several records — and several copies of the same caption — are live at once, which
   * a caption-addressed driver cannot disambiguate.
   */
  lightningApp?: string;
  /** Picks the strategy in rlm-infra/connect. Nothing downstream knows which one ran. */
  authMethod: AuthMethod;
  /** Required when authMethod is "external-client-app". */
  externalClientApp?: ExternalClientAppConfig;
  /**
   * WHO each persona role is on THIS org — `personaId → { alias, username }`. Per org, never in the
   * policy, because a sandbox username differs in every sandbox (ports/persona.ts says why). A role
   * the policy declares that is missing here is refused by name.
   */
  personas?: PersonaBindings;
  /**
   * How a persona is reached on this org when it is NOT a CLI alias someone signed in as — see `PersonaAccess`.
   * Shared, in the committed config: the QA users are the team's, not a person's. The loader expands it into
   * `personas` with aliases of the form `login-as:<operator alias>`, which are deliberately not CLI aliases, so any
   * code that tried to sign one in or out is stopped by the alias guard instead of touching the operator's own
   * sign-in. Declaring it together with `personas` — here or in a local identity file — is refused: one org, one way.
   */
  personaAccess?: PersonaAccess;
  /**
   * Set by the loader, never written in a config: the person-local identity file whose `alias`, `username`
   * and `personas` replaced the shared config's. Absent → the identity came from the shared config alone.
   * Only those three fields can come from it — the org's id, its address and its write gate cannot.
   */
  identityFile?: string;

  // ── The write gate — half of it. The other half is read from the org ──
  //
  // Decided 2026-07-28: BOTH must agree before anything is created. This field is the
  // human half — someone typed it, on purpose, for this org. `assertWritesAllowed` in
  // rlm-infra reads the org's own facts as the second half and refuses unless both pass.
  //
  // Two independent checks, because each covers the other's failure: a config can be
  // copy-pasted onto the wrong org, and an org-fact heuristic can misjudge an org shape
  // nobody has seen yet (a production org grown out of a trial may keep its trial expiry).
  // A mistake then needs TWO independent errors, not one.

  /** Absent or false → the tool creates nothing here, whatever the org facts say. */
  writesAllowed?: boolean;
  /** Mandatory whenever writesAllowed is true: a permission without a stated reason is not a decision. */
  writesAllowedReason?: string;
  /**
   * The explicit permission for an org that is NOT a sandbox: a trial or demo org. Without it the write gate
   * passes sandboxes only. It is needed IN ADDITION to `writesAllowed`, and the org must still report a
   * `TrialExpirationDate` in the future. `organizationType`, when given, must equal what the org states.
   */
  nonSandboxTrial?: { allowed: boolean; reason: string; organizationType?: string };
  /**
   * This org is shown to clients. Test data is still allowed, but a name- or prefix-scoped
   * sweep is NOT — deletion here happens only by recorded Id, never by inference.
   */
  clientFacing?: boolean;

  /**
   * How many UI drivers this org tolerates at once, as ONE user — a measured fact about the org, declared
   * here because concurrency tolerance belongs to the org, not to the platform (`operation-locks.ts`).
   * Absent → 1, the platform default, which every org keeps until it is measured otherwise
   * (`npm run ui:sessions` plus a live sweep at that width). 1 to `UI_CAP_MAX`; anything else is refused
   * by the loader rather than clamped, because a width nobody measured is not a setting.
   */
  caps?: { ui?: number };
}

/**
 * The widest UI cap an org config may declare. Three is the width that was asked for and is to be measured;
 * a wider one is a new measurement, and raising this number is how that decision is recorded.
 */
export const UI_CAP_MAX = 3;
