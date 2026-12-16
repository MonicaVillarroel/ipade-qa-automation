// ══════════════════════════════════════════════════════════
// ── runDiscovery — the four phases as ONE run ──────────────
// ══════════════════════════════════════════════════════════
//
// The phases already work; what was missing is a run that owns them. Three things only an
// orchestrator can do, and each of them is a rule this project already wrote down:
//
//   1. TAKE THE LOCK. A run holds the org's data-plane slot for its whole life, so a second
//      discovery on the same org queues instead of interleaving — and the status strip can say
//      what is running (ARCHITECTURE — Operation locks). This is the locks module's first real
//      consumer; before this it was a mechanism with nobody to protect.
//   2. CHECK HEADROOM ONCE. Not per phase, not per axis: a run either has API budget or it does
//      not, and asking 49 times is how a guard becomes noise (hard rule #8).
//   3. RELEASE IN `finally`. The lock is released on EVERY exit path. Conditional release is the
//      same shape as conditional cleanup, and that is how a stuck lock outlives the process that
//      took it (HARVEST #34).
//
// Read-only from end to end. Nothing here can create, update or delete; the write gate is not
// consulted because there is nothing for it to gate. The ORG-USE rule is consulted, first of all: reading
// production is excluded as well as writing to it.
//
// The clock and the run id are INJECTED. Pure logic never reads the clock, and a capture whose id
// came from inside is a capture that cannot be reproduced deterministically in a test.

import { assertOrgUsable } from "@rlm/infra";
import type {
  EngagementPaths,
  FieldPolicy,
  FieldsFile,
  IdentityFile,
  Log,
  OrgProfile,
  ProbeFile,
  ScopePolicy,
  ScopeResult,
  CatalogRows,
} from "@rlm/contracts";
import { stampId } from "@rlm/contracts";
import { AXES } from "@rlm/platform";
import {
  assertApiHeadroom,
  type OperationLocks,
  type OrgConnection,
  type PaceOptions,
} from "@rlm/infra";
import {
  type AutomationFile,
  keyHealthWarnings,
  readAutomation,
  SELLING_OBJECTS,
  pricingContextOf,
  probeOrg,
  readCatalog,
  readFields,
  resolveScope,
  writeCapture,
} from "@rlm/discovery";

export interface DiscoverRunInput {
  profile: OrgProfile;
  paths: EngagementPaths;
  conn: OrgConnection;
  /** Injected — pure logic never reads the clock. */
  now: Date;
  /** Short id component for `captureId`; injected so a run is reproducible. */
  shortHash: string;
  toolVersion: string;
  gitSha?: string;
  scopePolicy?: ScopePolicy;
  fieldPolicy?: FieldPolicy;
  log?: Log;
  paceOptions?: PaceOptions;
  /**
   * Omitted → the run takes no lock. Present → it holds the org's data-plane slot, through the SYNC
   * door: a capture refuses (`OperationBlockedError`) rather than queues. A second capture of the same
   * org queued behind the first would produce the same capture a minute later — what the caller wants
   * is the first one's result, and `current` will carry it.
   */
  locks?: OperationLocks;
  /** Advance `current` on success. Off for a dry read that must not change what others see. */
  advanceCurrent?: boolean;
  /**
   * Read the automation part (validation rules, flows, triggers, approval processes). On by default — the
   * complete capture is the default; `false` skips it, and the capture's `meta.parts` says it was skipped.
   */
  automation?: boolean;
}

export interface DiscoverRunResult {
  captureId: string;
  dir: string;
  durationMs: number;
  probe: ProbeFile;
  fields: FieldsFile;
  scope: ScopeResult;
  productCodes: string[];
  catalog: CatalogRows;
  identity: IdentityFile;
  /** Axes that could not be read → why. Empty when the capture is complete. */
  gaps: Record<string, string>;
  /** Self-check problems recorded in the capture; non-empty means `current` did NOT advance. */
  integrity: string[];
  /** Whether `current` now points at this capture — false for integrity problems OR `--no-advance`. */
  advanced: boolean;
  /** Key problems worth settling before anything is frozen. */
  keyWarnings: string[];
  /** The automation part, when read. */
  automation?: AutomationFile;
}

/** Discovery, start to finish, as one locked and budgeted run. */
export async function runDiscovery(input: DiscoverRunInput): Promise<DiscoverRunResult> {
  const started = Date.now();
  const { conn, profile, paths, log } = input;

  // Before anything is read: may this org be used at all? Asked HERE, in the operation itself, so that every
  // door to discovery passes it: the command line, the dashboard, a caller written later. Production is never
  // read; a trial needs the person's own key; an org that cannot be asked is refused (rlm-infra/src/rules).
  await assertOrgUsable(conn, profile);

  // One headroom check for the run. An emergency stop here refuses to start rather than
  // abandoning a half-read capture nothing can use.
  await assertApiHeadroom(conn);

  const lock = input.locks?.acquire({
    org: profile.org,
    plane: "data",
    type: "discover",
    // Not "capture of {org}": the status strip already prints the org beside this, so that read
    // "test-org-1 · capture of test-org-1".
    detail: "catalog capture",
  });

  try {
    const release = await conn.apiVersion();
    const pace = input.paceOptions ? { paceOptions: input.paceOptions } : {};
    const logOpt = log ? { log } : {};

    // Phase 0 — probe. Headroom was just checked, so the probe does not check it again.
    const probe = await probeOrg(conn, { ...logOpt, ...pace, skipHeadroomCheck: true });

    // Phase 1 — fields. Its Schema cache is reused by nothing else yet, but it is returned so a
    // caller that needs describe data does not pay for it twice.
    const { file: fields, selectFields } = await readFields(conn, probe, {
      ...logOpt,
      ...pace,
      ...(input.fieldPolicy ? { fieldPolicy: input.fieldPolicy } : {}),
      // Which fields the running user cannot see: one metadata query per few objects, read-only.
      hiddenFields: true,
      // The selling objects' fields too (Quote, Order, …): their facts, never their rows.
      describeAlso: SELLING_OBJECTS,
    });

    // Phase 2 — scope.
    const { result: resolvedScope, productIds, productCodes } = await resolveScope(conn, probe, {
      ...logOpt,
      ...pace,
      ...(input.scopePolicy ? { policy: input.scopePolicy } : {}),
    });

    // Phase 3a — catalog.
    const { rows, identity, gaps, scopedCounts } = await readCatalog(
      conn,
      probe,
      fields,
      resolvedScope,
      productIds,
      selectFields,
      { ...logOpt, ...pace },
    );
    // What each filtered read counted under its own filter: the integrity check's measure for those axes.
    const scope: ScopeResult = { ...resolvedScope, axisCounts: scopedCounts };

    // The automation part: headers of what guards the selling objects and every object an axis reads.
    const automation =
      input.automation === false
        ? undefined
        : await readAutomation(conn, [...SELLING_OBJECTS, ...AXES.map((a) => a.object)], { ...logOpt, ...pace });

    const captureId = stampId(input.now, input.shortHash);
    const written = writeCapture(
      {
        paths,
        org: profile.org,
        captureId,
        capturedAt: input.now.toISOString(),
        release,
        toolVersion: input.toolVersion,
        ...(input.gitSha ? { gitSha: input.gitSha } : {}),
        durationMs: Date.now() - started,
        probe,
        fields,
        scope,
        catalog: rows,
        identity,
        context: pricingContextOf(rows),
        ...(Object.keys(gaps).length ? { gaps } : {}),
        ...(automation ? { automation } : { automationSkipped: "--no-automation" }),
      },
      { ...logOpt, advance: input.advanceCurrent !== false },
    );

    return {
      captureId,
      dir: written.dir,
      durationMs: Date.now() - started,
      probe,
      fields,
      scope,
      productCodes,
      catalog: rows,
      identity,
      gaps,
      integrity: written.integrity,
      advanced: written.advanced,
      keyWarnings: keyHealthWarnings(identity),
      ...(automation ? { automation } : {}),
    };
  } finally {
    // Every exit path. A lock released only on success is a lock that outlives its process.
    lock?.release();
  }
}
