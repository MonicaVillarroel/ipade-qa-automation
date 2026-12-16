// ══════════════════════════════════════════════════════════
// ── The etalons on disk — listed per kind, described from their own headers, served by label ──
// ══════════════════════════════════════════════════════════
//
// Freezing one is `rlm-run`'s `freezeCatalog`; what lives here is the READ side the Baseline tab
// needs. Per KIND, because a baseline's label only means something together with its kind: the same
// label may legitimately exist as a catalog etalon and as a priced one. One listing is shared by the
// status and the file lookup, so the listing that ANSWERS and the listing that AUTHORISES cannot come
// to disagree — a file lookup validating against its own second listing is how a label becomes
// servable while invisible.
//
// Both the listing and every read go through `rlm-run`'s baseline store — the one reader every other
// consumer uses — so the tab cannot describe an etalon differently from how a comparison would read it.

import type { BaselineKind, EngagementPaths } from "@rlm/contracts";
import { listBaselines, readBaselineHeader } from "@rlm/run";

/** The labels frozen for this org under one kind — the file names, without `.json`. */
export function labelsOnDisk(paths: EngagementPaths, org: string, kind: BaselineKind): string[] {
  return listBaselines(paths, org, kind).map((b) => b.label);
}

/**
 * One row per etalon, with its provenance read from the file's own header.
 *
 * A label alone cannot be acted on: it says nothing about WHEN this was frozen, from which capture or
 * run, or in what currency — and a baseline without provenance is not a baseline (DATA-LAYOUT §2). So
 * the row is read from the artifact rather than from a convention about the name.
 */
function describeBaselines(paths: EngagementPaths, org: string, kind: BaselineKind): Array<Record<string, unknown>> {
  return labelsOnDisk(paths, org, kind).map((label) => {
    const read = readBaselineHeader(paths, org, kind, label);
    if (read.state !== "ok") {
      // A file that cannot be read is REPORTED, not skipped: a missing row reads as "no such
      // baseline", which is a different and far more comfortable claim than "it is broken". Each state
      // keeps its own words — a file written by a newer build is not a damaged one.
      const why =
        read.state === "corrupt"
          ? read.error
          : read.state === "unsupported-version"
            ? `baseline version ${JSON.stringify(read.version)} — written by a newer build`
            : "the file disappeared while it was being listed";
      return { kind, label, unreadable: why.slice(0, 120) };
    }
    const b = read.value;
    const rows = (b["rows"] ?? {}) as Record<string, unknown[]>;
    const products = (b["products"] ?? []) as unknown[];
    const scope = b["scope"] as { productCount?: number; pbeCount?: number } | undefined;
    return {
      kind,
      label,
      frozenAt: b["frozenAt"] ?? null,
      frozenBy: b["frozenBy"] ?? null,
      // One or the other, never both: a catalog baseline comes FROM A CAPTURE and a priced one
      // FROM A RUN, and the label of the source is what makes the pair auditable.
      ...(b["fromCapture"] ? { fromCapture: b["fromCapture"] } : {}),
      ...(b["fromRun"] ? { fromRun: b["fromRun"] } : {}),
      epsilon: b["epsilon"] ?? null,
      // The sweep states WHY it swept what it swept, verbatim. Carried because the two kinds
      // legitimately show different product counts from ONE org — the catalog holds every product,
      // a priced etalon only those the resolved book can actually sell — and a number nobody can
      // explain reads as a defect.
      ...(b["because"] ? { because: b["because"] } : {}),
      // The BOOK and the CURRENCY an etalon was computed in. The model is one etalon per book +
      // currency pair, and two rows that do not name their pair are indistinguishable the moment a
      // second book is collected. The comparator refuses to compare across currencies, so the pair
      // is not decoration: it is what makes an etalon the right yardstick.
      ...(b["pricebook"] ? { pricebook: b["pricebook"] } : {}),
      ...(b["currency"] ? { currency: b["currency"] } : {}),
      // A priced etalon's status, said for every one: a candidate detects change, an approved one is the truth,
      // and an etalon that records neither is "unrecorded" — never shown as approved by omission.
      ...(kind === "priced" ? { status: b["status"] === "candidate" || b["status"] === "approved" ? b["status"] : "unrecorded" } : {}),
      ...(b["build"] ? { build: b["build"] } : {}),
      release: b["release"] ?? null,
      axes: Object.keys(rows).length || null,
      rows: Object.values(rows).reduce((n, r) => n + (Array.isArray(r) ? r.length : 0), 0) || null,
      productCount: products.length || null,
      // A catalog etalon records its SCOPE, and that is the number a reader needs: "60 axes ·
      // 2375 rows" says how big the file is, not how much of the catalog it speaks for.
      ...(scope
        ? {
            ...(scope.productCount != null ? { scopeProducts: scope.productCount } : {}),
            ...(scope.pbeCount != null ? { scopePbes: scope.pbeCount } : {}),
          }
        : {}),
    };
  });
}

/** The Baseline tab's whole read. `labels` keeps naming the catalog kind so the older panel reads unchanged; `priced` is additive. */
export function baselineStatus(paths: EngagementPaths, org: string): Record<string, unknown> {
  return {
    org,
    labels: labelsOnDisk(paths, org, "catalog"),
    priced: labelsOnDisk(paths, org, "priced"),
    baselines: [...describeBaselines(paths, org, "catalog"), ...describeBaselines(paths, org, "priced")],
  };
}

/**
 * The etalon file to serve, or what the org HAS instead. The label is validated against the directory
 * listing rather than sanitised: only a label that is actually there can be served, which closes path
 * traversal by construction instead of by a regex someone has to get right.
 */
export function baselineFileFor(
  paths: EngagementPaths,
  org: string,
  kind: BaselineKind,
  label: string,
): { file: string } | { have: string[] } {
  const listed = listBaselines(paths, org, kind);
  const found = listed.find((b) => b.label === label);
  return found ? { file: found.file } : { have: listed.map((b) => b.label) };
}
