// ══════════════════════════════════════════════════════════
// ── compare — CLI over runCompare ──────────────────────────
// ══════════════════════════════════════════════════════════
//
//   npm run compare -- <org.json> --baseline  <label>         [--capture <id>] [--quiet]
//   npm run compare -- <org.json> --reference <ref-org.json>  [--capture <id>]
//                                 [--reference-capture <id>] [--epsilon <n>] [--quiet]
//
// Reads only files: the baseline from git, each capture through its org's `current`. It never
// touches an org, which is why the verdict is reproducible anywhere from the same artifacts —
// including the cross-org case, where both sides are captures of two different orgs.
//
// The reference side is named by its OWN org config path, not by an alias: that path is what says
// which engagement's `artifacts/` its capture lives in. An alias alone would have to guess.

import { dirname } from "node:path";
import { engagementPaths, type Finding } from "@rlm/contracts";
import { readCapture } from "@rlm/discovery";
import { loadOrgProfile } from "@rlm/infra";
import { renderRegressionReport } from "@rlm/report";
import type { VerdictResult } from "@rlm/baseline";
import {
  baselineFileOf,
  type CompareOptions,
  compareOptionsFrom,
  type ComparisonReference,
  readCatalogBaseline,
  runCompare,
  pricedBaselineStatus,
  pricedCoverage,
  runPricedCompare,
  writeCatalogCompareResult,
  writePricedCompareResult,
} from "@rlm/run";
import { startLogging } from "./lib/logging";
import { parseArgs, required } from "./lib/args";
import { loadEngagementPorts } from "./lib/engagement";

// Before any argument is parsed: a refusal and a bad config are exactly the failures worth a
// line on disk, and this installs the crash handlers too.
startLogging("compare");

// The positional used to be "the first token that is not a flag", so `--reference ref.json main.json`
// took `ref.json` as BOTH the config and the reference: the reference org's capture was compared
// against itself, and the run printed a clean verdict for a comparison nobody asked for. The shared
// parser consumes a value-flag's value, so it can never be mistaken for the path.
const SPEC = {
  usage:
    "npm run compare -- <org.json> --baseline <label> [--capture <id>] [--quiet]\n" +
    "     or: --reference <ref-org.json> [--reference-capture <id>]\n" +
    "     or: --priced <label> --from-run <sweep runId>",
  value: ["baseline", "capture", "reference", "reference-capture", "priced", "from-run", "epsilon"],
  boolean: ["quiet"],
  positional: "the org config path",
} as const;
const args = parseArgs(process.argv.slice(2), SPEC);
const configPath = required(args, SPEC);
const flag = (name: string): string | undefined => args.str(name);

/** Group findings by axis then status — the shape a human scans first. */
function tally(findings: Finding[]): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (const f of findings) {
    const byStatus = out.get(f.axis) ?? new Map<string, number>();
    byStatus.set(f.status, (byStatus.get(f.status) ?? 0) + 1);
    out.set(f.axis, byStatus);
  }
  return out;
}

async function main() {
  const startedAt = Date.now();
  const profile = loadOrgProfile(configPath!);
  const paths = engagementPaths(dirname(dirname(configPath!)));
  const label = flag("baseline");
  const referenceConfig = flag("reference");
  const priced = flag("priced");
  const quiet = args.has("quiet");

  // The engagement's SeverityPolicy and WaiverSet reach BOTH doors through one helper. Before this the
  // CLI loaded no ports at all, so a declared waiver changed nothing and nothing on screen said so.
  const ports = await loadEngagementPorts(paths.root, (m) => console.log(`  (${m})`));
  const policy = compareOptionsFrom(ports);

  // ── The PRICED door — a third question, and still file-only ──
  //
  // "Does the pricing ENGINE still compute what it computed?" A frozen priced baseline on one side,
  // a sweep's own `report.json` on the other. Both files, so hard rule #6 survives intact: the sweep
  // writes to the org, this reads what the sweep wrote, and no single command ever sometimes-writes.
  if (priced) {
    if (label || referenceConfig) {
      console.error("--priced is a third alternative to --baseline / --reference, not a modifier.");
      process.exit(2);
    }
    return comparePricedRun({
      profile,
      paths,
      label: priced,
      fromRun: flag("from-run"),
      quiet,
      options: policy.options,
      policyLine: policy.source.line,
    });
  }

  // Exactly one left-hand side. Both flags together is not a merge — they answer two different
  // questions ("did this org change?" vs "do these two orgs agree?"), and silently preferring one
  // would put a verdict on the report that the reader did not ask for.
  if (label && referenceConfig) {
    console.error(
      "--baseline and --reference are alternatives, not a pair. A frozen baseline asks whether\n" +
        "this org CHANGED; a reference org asks whether the two orgs AGREE. Run it twice.",
    );
    process.exit(2);
  }
  if (!label && !referenceConfig) {
    console.error(
      "one of --baseline <label> or --reference <ref-org.json> is required.\n" +
        "There is deliberately no default baseline label: a baseline's LABEL is what says whether\n" +
        "it is an etalon or a snapshot of an unfinished catalog, and guessing one would hide that\n" +
        "distinction behind a convenience.",
    );
    process.exit(2);
  }

  const capture = readCapture(paths, profile.org, flag("capture"));
  console.log(`this org  ${profile.org} · capture ${capture.captureId} · taken ${capture.meta.capturedAt}`);

  let reference: ComparisonReference;
  if (label) {
    // Named, with the command that makes one. The bare read let a mistyped label escape to the outer
    // catch as `ENOENT: no such file or directory, open …` — the priced door two hundred lines below
    // has always answered this properly, and the two doors should not differ about a missing file.
    const file = baselineFileOf(paths, profile.org, "catalog", label);
    const read = readCatalogBaseline(paths, profile.org, label);
    if (read.state === "absent") {
      console.error(
        `\n  no catalog baseline "${label}" for org "${profile.org}" at ${file}\n` +
          `  Freeze one:  npm run freeze -- <org.json> --label ${label} --by <you>\n`,
      );
      process.exit(2);
    }
    // Through the baseline store: a torn or newer-format etalon is named here with exit 2 — "this did not
    // test what it was asked to" — instead of escaping as a raw JSON exception with REGRESSION's exit 1.
    if (read.state !== "ok") {
      console.error(
        `\n  the catalog baseline "${label}" at ${file} cannot be read: ` +
          (read.state === "corrupt" ? read.error : `baseline version ${JSON.stringify(read.version)} is not one this build reads`) +
          "\n",
      );
      process.exit(2);
    }
    const baseline = read.value;
    console.log(
      `baseline  "${baseline.label}" · from capture ${baseline.fromCapture} · frozen ${baseline.frozenAt}`,
    );
    if (baseline.fromCapture === capture.captureId) {
      console.log(
        "\nNOTE: comparing a capture against a baseline frozen FROM IT. Any finding here is a bug\n" +
          "in this tool, not a change in the org — which makes it the cheapest possible self-test.",
      );
    }
    reference = { kind: "baseline", baseline };
  } else {
    // The reference org's capture lives under ITS engagement, which is why the flag takes a config
    // path: two orgs of one client share an artifacts root, two clients' orgs do not.
    const refProfile = loadOrgProfile(referenceConfig!);
    const refPaths = engagementPaths(dirname(dirname(referenceConfig!)));
    const refCapture = readCapture(refPaths, refProfile.org, flag("reference-capture"));
    console.log(
      `reference ${refProfile.org} · capture ${refCapture.captureId} · taken ${refCapture.meta.capturedAt}` +
        (refProfile.isReference ? " · declared isReference" : " · NOT declared isReference"),
    );
    const epsilon = flag("epsilon");
    reference = {
      kind: "org",
      org: refProfile.org,
      capture: refCapture,
      ...(refProfile.label ? { label: refProfile.label } : {}),
      ...(refProfile.isReference !== undefined ? { isReference: refProfile.isReference } : {}),
      ...(epsilon !== undefined ? { epsilon: Number(epsilon) } : {}),
    };
  }

  console.log(policy.source.line);
  const result = runCompare({ reference, capture, org: profile.org, ...policy.options });

  if (result.drift.length) {
    console.log(`\n⚠ collection drift (${result.drift.length}) — the two sides answer different questions:`);
    for (const d of result.drift) console.log(`   ${d}`);
  }
  if (Object.keys(result.gaps).length) {
    console.log(`\n⚠ the capture has ${Object.keys(result.gaps).length} unread axis/axes:`);
    for (const [axis, why] of Object.entries(result.gaps)) console.log(`   ${axis}: ${why}`);
    console.log("   MISSING findings on those axes are the failed read, not the org.");
  }

  // Coverage BEFORE the verdict, because it is what makes the verdict mean something: a PASS over
  // 40 of 45 axes reads exactly like a PASS over all 45 unless the difference is stated.
  const skipped = Object.entries(result.coverage.skipped);
  console.log(
    `\ncoverage: ${result.coverage.compared.length} axis/axes compared, ${skipped.length} not comparable`,
  );
  for (const [axis, why] of skipped) console.log(`   · ${axis}: ${why}`);
  // Compared, but over a read that was cut short: rows beyond the cap were neither found nor missed.
  for (const [axis, why] of Object.entries(result.coverage.partial ?? {})) {
    console.log(`   ◐ ${axis}: compared PARTIALLY — ${why}; a row absent from the cut side was not judged`);
  }

  const { verdict, findings } = result;
  console.log(`\nVERDICT: ${verdict.verdict}`);
  console.log(
    `  ${findings.length} finding(s) · CRITICAL ${verdict.counts.critical} · ` +
      `WARNING ${verdict.counts.warning} · INFO ${verdict.counts.info}`,
  );

  if (findings.length && !quiet) {
    console.log("\nby axis:");
    for (const [axis, byStatus] of [...tally(findings)].sort()) {
      console.log(
        `  ${axis.padEnd(30)} ${[...byStatus].map(([s, n]) => `${s} ${n}`).join(" · ")}`,
      );
    }
    console.log("\nfirst 25 findings:");
    for (const f of findings.slice(0, 25)) {
      const where = f.field ? `${f.axis}.${f.field}` : f.axis;
      const moved =
        f.baseline !== undefined || f.current !== undefined
          ? `  ${JSON.stringify(f.baseline)} → ${JSON.stringify(f.current)}`
          : "";
      console.log(`  [${f.severity}] ${f.status.padEnd(15)} ${where}  key=${f.key}${moved}`);
      // The note is the whole difference between an INFO row and noise.
      if (f.note) console.log(`      └─ ${f.note}`);
    }
    if (findings.length > 25) console.log(`  … ${findings.length - 25} more`);
  }

  // ONE writer for this report kind, shared with the dashboard's catalog regression (rlm-run).
  const { jsonFile, htmlFile } = writeCatalogCompareResult({
    paths,
    profile,
    capture,
    result,
    startedAt,
    renderHtml: renderRegressionReport,
  });

  console.log(`\nreport → ${jsonFile}`);
  console.log(`         ${htmlFile}`);

  // REGRESSION and its cross-org twin DIFFERS exit non-zero so CI can gate on either; ATTENTION
  // does not — an unverified new row is not a failure, and treating it as one is how a suite gets
  // switched off. NOT_COMPARABLE exits 2, the family's code for "this did not test what it was asked
  // to": a comparison that measured nothing must not exit 0, or a gate on the exit code reads a
  // failed read as a clean catalog.
  process.exit(exitCodeFor(verdict.verdict));
}

/** One mapping for both doors — a verdict word that exits differently per door is two verdicts. */
function exitCodeFor(verdict: VerdictResult["verdict"]): number {
  if (verdict === "NOT_COMPARABLE") return 2;
  return verdict === "REGRESSION" || verdict === "DIFFERS" ? 1 : 0;
}

// ══════════════════════════════════════════════════════════
// ── The PRICED door ───────────────────────────────────────
// ══════════════════════════════════════════════════════════
//
// Two files in, a verdict out. The comparison itself — loading both sides, ranking, waiving, the
// verdict — is `runPricedCompare` in rlm-run; this door owns printing, the report files and the exit
// code, the same split the catalog door has with `runCompare`.

function comparePricedRun(o: {
  profile: { org: string; label?: string };
  paths: ReturnType<typeof engagementPaths>;
  label: string;
  fromRun: string | undefined;
  quiet: boolean;
  options: CompareOptions;
  policyLine: string;
}): void {
  // Stamped FIRST, before any work. It sat just before the report was written — after the comparison
  // and all the printing — so every priced report claimed a run of a couple of milliseconds and a
  // `startedAt` equal to the render time. The catalog door stamps it at the top; this one now matches.
  const startedAt = Date.now();
  if (!o.fromRun) {
    console.error(
      "--priced <label> needs --from-run <sweep runId>: the current side of a priced comparison is a\n" +
        "SWEEP's result, not a capture. Computed prices were never in a capture.",
    );
    process.exit(2);
  }
  const run = runPricedCompare({
    paths: o.paths,
    org: o.profile.org,
    label: o.label,
    fromRun: o.fromRun,
    ...o.options,
  });
  if (!run.ok) {
    console.error(run.message);
    process.exit(2);
  }
  const { baseline, products, comparison: result, findings, verdict } = run;

  console.log(
    `priced    baseline "${baseline.label}" · ${pricedBaselineStatus(baseline).toUpperCase()} · from run ${baseline.fromRun} · frozen ${baseline.frozenAt}`,
  );
  if (pricedBaselineStatus(baseline) !== "approved") {
    console.log("          not approved: a match says the computed prices did not CHANGE, not that they are right");
  }
  console.log(`this run  ${run.comparedRun} · ${products.length} product(s)`);
  console.log(o.policyLine);
  // Before the rows they qualify, quiet or not — the inline etalon rows show the same marks first.
  for (const mark of result.marks) console.log(`   ⓘ pricing context — ${mark}`);

  if (!o.quiet) {
    for (const line of result.notes) console.log(`   ${line}`);
    for (const [what, why] of Object.entries(result.coverage.skipped)) console.log(`   ⚠ ${what} — ${why}`);
    // Products compared less deeply, named — the coverage line above counts them.
    for (const line of result.partial) console.log(`     · ${line}`);
    if (result.notAttempted.length) {
      // The codes themselves, capped and SAID so — a coverage line that names a count without the
      // members cannot be acted on, and a list of 182 codes is not a report either.
      const shown = result.notAttempted.slice(0, 8).join(", ");
      console.log(
        `     not attempted: ${shown}${result.notAttempted.length > 8 ? `, … ${result.notAttempted.length - 8} more` : ""}`,
      );
    }
    // Per product, where it stands — capped like the codes above. "No finding" is a match ONLY for a product
    // whose prices were compared; an excluded or unmeasured one says why instead of reading as unchanged.
    for (const p of result.products.slice(0, 40)) {
      const moved = findings.filter((f) => f.key === p.code).map((f) => f.field ?? f.status);
      const where =
        p.status === "compared" ? (moved.length ? `changed — ${moved.join(", ")}` : "unchanged") : p.status;
      console.log(`     ${p.code}: ${where}${p.reasons?.length ? ` — ${p.reasons.join("; ")}` : ""}`);
    }
    if (result.products.length > 40) console.log(`     … ${result.products.length - 40} more product(s)`);
    for (const f of findings.slice(0, 40)) {
      console.log(
        `   ${f.severity === "CRITICAL" ? "✗" : f.severity === "WARNING" ? "!" : "·"} ` +
          `${f.key}${f.field ? ` · ${f.field}` : ""} — ${f.status}` +
          `${f.baseline !== undefined ? `: ${String(f.baseline)} → ${String(f.current)}` : ""}`,
      );
      // The note is where a folded finding leaves its trace, and the console is where a human looks.
      // Printing the row and swallowing the explanation would make the fold silent in the one place
      // it matters — `report.json` having it is not the same as someone seeing it.
      if (f.note) console.log(`       ${f.note}`);
    }
    if (findings.length > 40) console.log(`   … ${findings.length - 40} more`);
    if (result.folded) {
      console.log(
        `   ⓘ ${result.folded} consequent field finding(s) folded into the event that caused them` +
          `${result.contradictions.length ? `; fold REFUSED for ${result.contradictions.join(", ")}` : ""}`,
      );
    }
  }

  // Stamped at the TOP of this function, not here: it sat after the comparison and all the printing,
  // so every priced report recorded a run that took a couple of milliseconds and a `startedAt` equal
  // to the render time. The catalog door does it correctly and this one read as if it had.
  // ONE writer for this report kind, shared with the dashboard's sweep comparison (rlm-run).
  const { jsonFile, htmlFile } = writePricedCompareResult({
    paths: o.paths,
    profile: o.profile,
    run,
    fromRun: o.fromRun,
    startedAt,
    renderHtml: renderRegressionReport,
  });

  // ── The verdict — ONE word, read here as it is read by report.json and the HTML ──
  //
  // This door used to test `result.comparable` itself and exit 2 while the report.json it had just
  // written said PASS: `computeVerdict` returned PASS for the INFO-only finding set a refused
  // comparison produces. The verdict now takes the coverage, so "nothing was compared" is the
  // verdict NOT_COMPARABLE everywhere, and the door only prints it.
  console.log("");
  if (verdict.verdict === "NOT_COMPARABLE") {
    console.log(`⚠ NOT COMPARABLE — ${Object.values(result.coverage.skipped)[0] ?? "nothing was compared"}`);
    console.log(`         ${jsonFile}`);
    process.exit(exitCodeFor(verdict.verdict));
  }
  const coverage = pricedCoverage(result);
  console.log(
    `${verdict.verdict === "REGRESSION" ? "✗ PRICE REGRESSION" : verdict.verdict === "ATTENTION" ? "⚠ UNVERIFIED CHANGES" : "✓ PRICES UNCHANGED"} — ` +
      `${verdict.counts.critical} critical · ${verdict.counts.warning} warning · ${verdict.counts.info} info` +
      (coverage.note ? ` · ⚠ ${coverage.note}` : ""),
  );
  console.log(`         ${htmlFile}`);
  process.exit(exitCodeFor(verdict.verdict));
}

main().catch((e: unknown) => {
  console.error("compare failed:", (e as Error).message);
  process.exit(1);
});
