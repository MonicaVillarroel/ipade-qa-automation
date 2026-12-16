// ══════════════════════════════════════════════════════════
// ── Persona ports — WHO a run acts as ─────────────────────
// ══════════════════════════════════════════════════════════
//
// A run has an identity the way it has an org: an axis, not a constant. Until this port existed the
// identity was whoever authenticated the CLI — one administrator, for every run — and a permission gap
// was invisible by construction, because an administrator does not have one. A persona is the seller,
// the approver, the administrator the test is ABOUT, and the run must act as them or refuse.
//
// ── Two halves, in two places, on purpose ──
//
// WHAT is tested is an engagement fact: the roles, which one a run takes when none is named, which one
// deletes. That is `PersonaPolicy`, declared once in `custom/{engagement}/policy/`.
//
// WHO that is on a given org is an org fact: a sandbox username is different in every sandbox
// (`user@example.com.sb1` here, `.sb2` there), and so is the CLI alias that holds its token. That is
// `PersonaBinding`, declared per org in `custom/{engagement}/org/{org}.json` under `personas`. A policy
// that carried usernames would be right on one org and silently wrong on the next.
//
// A role declared in the policy but unbound on the org is a REFUSAL by name, listing every missing
// binding — never a quiet fall-back to the administrator, which is the exact defect this port removes.
//
// ── What a binding is, and what it is not yet ──
//
// A binding is a CLI alias: `sf org login web --alias <alias>` once, by a person, as that user; the CLI
// then holds and refreshes the token, and a run logs in zero times. Other ways to become a user — a
// delegated "login as" from an administrator session, an External Client App — are not declared here.
// They would arrive as a discriminated `auth` field on the binding, not as a second port, and the day a
// headless CI needs one is the day to add it. Declaring the shape now would be a claim with nothing
// behind it.

/** Names a role in the engagement's vocabulary — `"salesRep"`, `"dealDesk"`, `"admin"`. */
export type PersonaId = string;

export interface PersonaRole {
  id: PersonaId;
  /** What a report prints — `"QA Sales Rep"`. Reports never print the alias or the profile name. */
  label: string;
  /**
   * The ASSIGNMENTS the user behind this role must hold, by name. Absent → not checked, and the identity line
   * says so. Names only: see `PersonaRights` for why that is necessary and not sufficient.
   */
  rights?: PersonaRights;
  /**
   * What the user must and must NOT be able to do, asked of the platform as that user — the effective answer.
   * Absent → the role's effective rights are not checked, and its status says "assignments only".
   */
  capabilities?: PersonaCapabilities;
}

/**
 * The ASSIGNMENTS a role's user must hold — by API name, never by Id, because Ids differ between sandboxes.
 *
 * ── Why a verified username is not enough ──
 *
 * The username check proves WHO the token belongs to; it says nothing about what that user may do. Once
 * every colleague binds their own users, "QA Sales Rep" is a different Salesforce user on every machine,
 * and permissions in Salesforce ADD UP: a user given the administrator's sets plus the seller's runs every
 * "seller" test with the administrator's rights, and a test of what the seller may NOT do passes for the
 * wrong reason. So the role states its rights once, for the whole team, and each binding is held to them.
 *
 * `exclusive` is for a role whose tests are about a LIMIT: any permission set or group beyond the lists is
 * a refusal, named. A role without it is checked for its minimum only.
 *
 * ── What matching names does NOT prove ──
 *
 * That the user can, or cannot, do anything. A permission set keeps its name when someone adds Modify All
 * Data to it; a profile keeps its name when its object permissions change; a group's aggregate is stale
 * while it recalculates; a muting set removes rights the group's members still list. Matching assignments
 * say the user was SET UP like the role — `PersonaCapabilities` is what checks what that set-up amounts to.
 */
export interface PersonaRights {
  /** The profile's name, exactly as the org spells it. */
  profile?: string;
  /** Permission sets (API `Name`) the user must be assigned directly. */
  permissionSets?: readonly string[];
  /** Permission set groups (`DeveloperName`) the user must be assigned. */
  permissionSetGroups?: readonly string[];
  /** Permission set licenses (`DeveloperName`) the user must hold. */
  permissionSetLicenses?: readonly string[];
  /** true → a permission set or group beyond the lists above makes the binding unfit for the role. */
  exclusive?: boolean;
}

/** An object-level operation, as the platform reports it for the running user. */
export type ObjectAccess = "read" | "create" | "edit" | "delete";
/** A field-level operation, as the platform reports it for the running user. */
export type FieldAccess = "read" | "edit";

/**
 * What a role's user must — and must NOT — be able to do, checked by asking the platform AS THAT USER: its
 * describe of each object (object CRUD, the fields it can see and edit, the record types available to it) and
 * `UserPermissionAccess` (its system permissions). Those answers are the platform's own sum of profile,
 * permission sets, groups and muting, so a right added to a set whose name did not change is seen here.
 *
 * Keys are API names, so the same spec holds on every sandbox: objects `Account`, fields `Object.Field`,
 * system permissions without the `Permissions` prefix (`ModifyAllData`), record types `Object.DeveloperName`.
 * A `forbid` is a LIMIT the role's tests rely on; a `require` is what its scenarios need to run at all.
 */
export interface PersonaCapabilities {
  objects?: Readonly<Record<string, { require?: readonly ObjectAccess[]; forbid?: readonly ObjectAccess[] }>>;
  fields?: Readonly<Record<string, { require?: readonly FieldAccess[]; forbid?: readonly FieldAccess[] }>>;
  systemPermissions?: { require?: readonly string[]; forbid?: readonly string[] };
  /** Record types that must be AVAILABLE to the user, `Object.DeveloperName`. */
  recordTypes?: { require?: readonly string[] };
}

/** Engagement-level: WHAT is tested. Lives in `custom/{engagement}/policy/`. */
export interface PersonaPolicy {
  roles: readonly PersonaRole[];
  /** The role a run takes when none is named. Absent → the org's own alias, as before this port. */
  default?: PersonaId;
  /**
   * The role that deletes what a run created. Absent → the org's own alias — THE DEFAULT, and the one to
   * start with: that user is normally an administrator. Cleanup says which identity it used, out loud.
   * Name one only when the org's own user should not be the one deleting. (Measured: a seller profile
   * could create an Account and an Opportunity but not delete either — which is why cleanup never runs
   * as the policy's DEFAULT role; it is the org's user unless this says otherwise.)
   */
  cleanup?: PersonaId;
  /**
   * What the cleanup identity must hold to delete what runs create — checked before a run creates anything,
   * because a delete refused by an org's own automation (a trigger that demands a permission set) is
   * otherwise discovered only after the records exist. Never `exclusive`: deleting needs a minimum.
   */
  cleanupRights?: Omit<PersonaRights, "exclusive">;
  /** What the cleanup identity must be able to do — typically delete every object runs create. */
  cleanupCapabilities?: PersonaCapabilities;
}

/**
 * Org-level: WHO a role is on THIS org. Lives in `custom/{engagement}/org/{org}.json`, and — per person —
 * in the gitignored `custom/{engagement}/local/identity/{org}.json`, which replaces the shared bindings when
 * present: each colleague binds their own users to the same roles (`org-config/local-identity.ts`).
 */
export interface PersonaBinding {
  /** The `sf` CLI alias authenticated as this user. */
  alias: string;
  /**
   * The username this alias MUST resolve to. Not documentation: after connecting, the tool asks the
   * org who it is and refuses if the answer differs. A binding is a claim; this is what makes it checkable.
   */
  username: string;
}

export type PersonaBindings = Readonly<Record<PersonaId, PersonaBinding>>;

/**
 * WHO a run acted as — and who cleaned up after it — as recorded on the artifacts the run leaves:
 * `report.json`, a sweep's report, and a priced baseline frozen from one.
 *
 * Recorded because a result is not comparable without it. Two runs of one scenario under different
 * users answer different questions — a permission, a sharing rule or a user-scoped pricing input can
 * change what the org computes — and a comparison that cannot see the difference reports it as a
 * regression. `verified` is the org's answer, never the config's, which is why an unverified record
 * carries no username at all.
 */
export interface RunPersona {
  /** The role id, or `"default"` for the org's own alias. */
  id: PersonaId;
  /** The policy's label for the role, when it declares one — what a reader sees. */
  label?: string;
  /** The username the ORG answered with — present only when `verified`, so an expectation never reads as a fact. */
  username?: string;
  verified: boolean;
  /** The identity that cleaned up, when it was not this one. */
  cleanup?: { id: PersonaId; label?: string; username?: string; verified: boolean };
}
