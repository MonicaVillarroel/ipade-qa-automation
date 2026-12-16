// ── Connect vocabulary — credentials and the strategy seam ──
//
// Two auth strategies, one interface. Neither is a fallback for the other: they differ
// in what they can do (frontdoor sessions, headless CI), not only in setup. Selection
// is data — OrgProfile.authMethod — and nothing downstream of connect knows which ran.

/**
 * The identity a caller gets when it names none: the org's own alias, as `OrgProfile` declares it.
 * Lives here, below both `factory` and `identity`, so neither has to import the other for a string.
 */
export const DEFAULT_PERSONA_ID = "default";

export interface OrgCredentials {
  accessToken: string;
  instanceUrl: string;
  username?: string;
  /**
   * `"ui"` → the token is a browser session id (a Login-As session), not an OAuth token. It serves the REST API,
   * but the OAuth endpoints refuse it: `/services/oauth2/userinfo` answers it with a redirect to logout, measured.
   * So identity is asked through REST for it (`identity.ts`), and it must never be injected into a second browser
   * as a cookie — measured to END the session.
   */
  session?: "ui";
}

export interface AuthStrategy {
  readonly kind: "sf-cli" | "external-client-app" | "login-as";
  /** Resolve current credentials. Cached inside the strategy; cheap to call repeatedly. */
  resolve(): Promise<OrgCredentials>;
  /** Drop cached state so the next resolve() re-authenticates (called on a 401). */
  invalidate(): void;
}

/**
 * One field as `describe` reports it. Deliberately WIDER than {name, type, custom}:
 * discovery cannot write a dot-path canonical key without `relationshipName`, and cannot
 * judge a key's viability without `nillable` / `unique`. Narrowing here would push every
 * consumer into calling the raw endpoint itself — two describe paths for one job.
 *
 * `relationshipName` is why this matters most: the dot path is written against the
 * RELATIONSHIP, and it is NOT derivable from the field name. `CatalogId` may traverse as
 * `Catalog` or as something else entirely — describe knows, and code must not guess
 * (hard rule #2).
 */
export interface FieldDescribe {
  name: string;
  type: string;
  custom: boolean;
  nillable: boolean;
  unique: boolean;
  externalId: boolean;
  /** Set only on `type: "reference"` — the path segment for a parent traversal. */
  relationshipName: string | null;
  /** Objects a reference field may point at; polymorphic lookups list several. */
  referenceTo: string[];
  /**
   * ACTIVE picklist values, in the org's order; empty for every other field type.
   *
   * Carried because a non-restricted picklist accepts an unknown value SILENTLY — a typo does
   * not fail, it creates rows of a type nothing reads. Validating against the org's own list is
   * the only way to turn that into a refusal, and the describe response already contains it.
   */
  picklistValues: string[];
  /**
   * The org numbers this field itself (`Name` as an auto-number). Its value is minted per record, so a
   * record deleted and re-created carries a new one with nothing about it changed — a record ADDRESS, not
   * a fact, for every comparison.
   */
  autoNumber?: boolean;
  /**
   * A roll-up the platform maintains from child rows: `calculated` with no formula (`NumberOfProducts` on a
   * category). A formula field is `calculated` WITH one, and is not this — its definition is the org's own
   * configuration, and a change in what it returns can be a real change nothing else shows.
   */
  rollup?: boolean;
  /**
   * Facts ABOUT the field, read from the same describe response and carried so a capture can say what a field
   * is called, what it allows and whether a user must fill it — without a second describe. All optional: a
   * hand-built `FieldDescribe` (a test, an older caller) without them is still a complete one.
   */
  label?: string;
  inlineHelpText?: string;
  /** ACTIVE picklist values with their labels, in the org's order — `picklistValues` with the label beside it. */
  picklistEntries?: Array<{ value: string; label: string }>;
  createable?: boolean;
  updateable?: boolean;
  /** The platform fills it on create when it is left empty (a checkbox, a defaulted picklist). */
  defaultedOnCreate?: boolean;
}

/**
 * One child relationship as `describe` reports it — what a DELETE of the parent would reach.
 *
 * `cascadeDelete` is the fact the delete guard is built on: a child the platform removes together with
 * its parent is exactly the row that can belong to somebody else and leave the org as collateral. It is
 * read per org, never assumed (hard rule #2): which objects hang off an Account differs by edition,
 * feature and package.
 */
export interface ChildRelationship {
  childSObject: string;
  /** The lookup field ON THE CHILD that points at the parent. */
  field: string;
  relationshipName: string | null;
  cascadeDelete: boolean;
  restrictedDelete: boolean;
}

/** One entry of the org's global `/sobjects` listing — the flags the delete guard needs, no more. */
export interface SObjectFlags {
  name: string;
  queryable: boolean;
  deletable: boolean;
  /** Absent on a listing read before it was recorded — read as "a person may create it", the strict side. */
  createable?: boolean;
}

/** An expired/revoked session — the connection retries ONCE after invalidate(). */
export class AuthExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthExpiredError";
  }
}
