// ══════════════════════════════════════════════════════════
// ── The step catalogue, as a document and as text ──────────
// ══════════════════════════════════════════════════════════
//
// What `npm run tux -- catalog` prints. A chat that can SEE which steps exist — their names, what they
// need, what they read and what they write — has no reason to write its own script for the same thing.
//
// Generated on every call from the registry (`@rlm/runtime`) plus the steps an engagement's scenarios
// splice in. Nothing here is a stored list.
//
// ── Two renderings of ONE document ──
//
// `catalogDocument` builds the data; `renderCatalog` words it for a person. A program reads the document
// (`--json`), so the text can be reworded freely without breaking anyone — and the two cannot disagree
// about what exists, because the text is made from the document and from nothing else.
//
// `rlm-run` rather than `rlm-runtime` because joining an ENGAGEMENT's steps needs the scenario shape,
// which this module owns; the base's own steps come from the runtime's registry.

import {
  BASE_ORIGIN,
  RESOLVED_FROM_THE_ORG,
  stepCatalog,
  type Door,
  type DoorContract,
  type LogicalStep,
  type StepSource,
} from "@rlm/runtime";
import type { FlowScenario } from "./quote-run";
import { baseChecks } from "@rlm/check";
import type { CheckParamShape, OrgCheck } from "@rlm/contracts";

/**
 * The steps an engagement adds, as catalogue sources.
 *
 * Read from where the engine itself learns of them — the `customSteps` of the engagement's scenarios —
 * so the catalogue lists exactly the steps a run could execute, and a step file no scenario splices is
 * not presented as available. One step used by several scenarios is listed once.
 */
export function engagementStepSources(engagement: string, scenarios: readonly FlowScenario[]): StepSource[] {
  const sources: StepSource[] = [];
  const add = (step: StepSource["step"], door: Door): void => {
    if (!sources.some((s) => s.step === step && s.door === door)) sources.push({ step, door, origin: engagement });
  };
  for (const scenario of scenarios) {
    for (const c of scenario.customSteps ?? []) {
      // The same rule the runner applies: `step` drives the door it declares (API when it declares none),
      // `uiStep` is its UI twin.
      add(c.step, c.step.executor ?? "API");
      if (c.uiStep) add(c.uiStep, "UI");
    }
  }
  return sources;
}

/** One effect as the catalogue states it. A record whose object the org decides carries NO object name. */
export interface CatalogEffect {
  op: "create" | "update" | "delete";
  /** `null` when the org decides the object — see `decidedBy`. */
  object: string | null;
  decidedBy?: string;
  when: string;
}

export interface CatalogDoor {
  door: Door;
  /** `base`, or the engagement the implementation belongs to. */
  origin: string;
  tag: "standard" | "custom";
  requires: readonly string[];
  provides: readonly string[];
  /** The step may report itself skipped when the scenario gives it nothing to do. */
  conditional: boolean;
  params: DoorContract["params"];
  effects: CatalogEffect[];
  /** What this implementation has not declared. Empty when its contract is complete. */
  gaps: readonly string[];
}

export interface CatalogStep {
  key: string;
  id: string;
  name: string;
  what: string;
  doors: CatalogDoor[];
  /** Names of the params every door of the step reads. */
  commonParams: readonly string[];
}

/** One read-only check as the catalogue states it. */
export interface CatalogCheck {
  key: string;
  what: string;
  /** `base` — an engagement's own checks are not built yet. */
  origin: string;
  params: Array<{ name: string; type: string; required: boolean; meaning: string; shape: CheckParamShape }>;
  /** What it reads. A check writes nothing; there is no `effects` list to state. */
  reads: Array<{ api: "data" | "tooling"; object: string }>;
}

export interface CatalogDocument {
  command: "catalog";
  /** The engagement whose steps were joined, or `null` for the base alone. */
  engagement: string | null;
  steps: CatalogStep[];
  /** Read-only checks. Run one with `tux check`; they are not part of a flow. */
  checks: CatalogCheck[];
  /** Rules the step declarations break. Empty on a healthy catalogue. */
  problems: string[];
  /** The command to run next. */
  next: string;
}

/** A key that names no step. Carries the keys that exist, so the refusal is also the answer. */
export class UnknownStepKeyError extends Error {
  constructor(
    readonly key: string,
    readonly available: readonly string[],
  ) {
    super(`no step or check "${key}" in the catalogue. Known: ${available.join(", ")}.`);
    this.name = "UnknownStepKeyError";
  }
}

const DOORS: readonly Door[] = ["API", "UI"];

function doorOf(door: Door, c: DoorContract): CatalogDoor {
  return {
    door,
    origin: c.origin,
    tag: c.tag,
    requires: c.requires,
    provides: c.provides,
    conditional: c.conditional,
    params: c.params,
    effects: c.effects.map((e) =>
      e.object === RESOLVED_FROM_THE_ORG
        ? { op: e.op, object: null, decidedBy: e.decidedBy ?? "", when: e.when }
        : { op: e.op, object: e.object, when: e.when },
    ),
    gaps: c.gaps,
  };
}

/** The lines of the text catalogue that state one param — exported so a test can hold text and JSON together. */
export function paramLines(p: DoorContract["params"][number], onlyOn: Door | null): string[] {
  return [
    `      ${p.name} — ${p.type}, ${p.required ? "required" : "optional"}${onlyOn ? `  (${onlyOn} only)` : ""}`,
    `          ${p.meaning}`,
  ];
}

const stepOf = (s: LogicalStep): CatalogStep => ({
  key: s.key,
  id: s.id,
  name: s.name,
  what: s.what,
  doors: DOORS.flatMap((d) => (s.doors[d] ? [doorOf(d, s.doors[d])] : [])),
  commonParams: s.commonParams,
});

const checkOf = (c: OrgCheck): CatalogCheck => ({
  key: c.key,
  what: c.what,
  origin: BASE_ORIGIN,
  params: c.params.map((p) => ({ name: p.name, type: p.type, required: p.required, meaning: p.meaning, shape: p.shape })),
  reads: c.reads.map((r) => ({ api: r.api, object: r.object })),
});

/** The command that runs a check, with a placeholder for every REQUIRED parameter. */
export function checkCommand(c: CatalogCheck): string {
  const flags = c.params.filter((p) => p.required).map((p) => `--${p.name} <${p.shape.is === "boolean" ? "true|false" : "value"}>`);
  return `npm run -s tux -- check ${c.key} <org config> ${flags.join(" ")}`;
}

/** How a parameter's text is read, in words. */
export function shapeWords(shape: CheckParamShape): string {
  if (shape.is === "boolean") return "exactly true or false";
  if (shape.is === "one-of") return `one of: ${shape.values.join(", ")}`;
  return "text, not empty";
}

/** The lines of the text catalogue that state one check — exported so a test can hold text and JSON together. */
export function checkLines(c: CatalogCheck): string[] {
  const lines = [`${c.key} — read-only check   [${c.origin}]`, `  ${c.what}`, "", "    parameters:"];
  for (const p of c.params) {
    lines.push(`      --${p.name} — ${p.required ? "required" : "optional"}; ${shapeWords(p.shape)}`, `          ${p.meaning}`);
  }
  lines.push("    reads from the org:");
  for (const r of c.reads) lines.push(`      ${r.object} (${r.api === "tooling" ? "Tooling API" : "data API"})`);
  lines.push("    does to the org: nothing — it only reads", `    run it: ${checkCommand(c)}`, "");
  return lines;
}

/**
 * The catalogue as data: every logical step, or the one `key` names.
 *
 * `extra` are an engagement's steps (`engagementStepSources`); `engagement` is only its name, for the
 * document and for the commands it suggests.
 */
export function catalogDocument(
  opts: { key?: string; engagement?: string; extra?: readonly StepSource[] } = {},
): CatalogDocument {
  const catalog = stepCatalog(opts.extra ?? []);
  const all = catalog.steps.map(stepOf);
  const scope = opts.engagement ? ` --engagement ${opts.engagement}` : "";
  const checks = baseChecks().map(checkOf);

  if (opts.key !== undefined) {
    const one = all.find((s) => s.key === opts.key);
    const oneCheck = checks.find((c) => c.key === opts.key);
    if (!one && !oneCheck) {
      throw new UnknownStepKeyError(opts.key, [...all.map((s) => s.key), ...checks.map((c) => c.key)]);
    }
    return {
      command: "catalog",
      engagement: opts.engagement ?? null,
      steps: one ? [one] : [],
      checks: oneCheck ? [oneCheck] : [],
      problems: catalog.problems,
      next: oneCheck ? checkCommand(oneCheck) : `npm run -s tux -- catalog${scope}`,
    };
  }
  return {
    command: "catalog",
    engagement: opts.engagement ?? null,
    steps: all,
    checks,
    problems: catalog.problems,
    next: all[0] ? `npm run -s tux -- catalog ${all[0].key}${scope}` : "npm run tux -- start",
  };
}

// ── Text ───────────────────────────────────────────────────

const list = (items: readonly string[]): string => (items.length ? items.join(", ") : "—");

function effectLine(e: CatalogEffect): string {
  const target = e.object ?? `a record whose object the org decides (${e.decidedBy})`;
  return `${e.op} ${target} — ${e.when}`;
}

/**
 * One step, every declared field, per door.
 *
 * The SAME block in a list and for a single key. A shorter card was tried for the list and it was a
 * catalogue a reader acts on wrongly: it showed one door's `needs` as the step's and left out what a
 * field means. The list is long because the contract is; a reader who wants less asks for one key.
 */
function full(s: CatalogStep): string[] {
  const lines = [`${s.key} — step ${s.id} · ${s.name}`, `  ${s.what || "(no description declared)"}`, ""];
  for (const d of s.doors) {
    lines.push(`  ${d.door} door   [${d.origin} · ${d.tag}]${d.conditional ? "   may report itself skipped" : ""}`);
    lines.push(`    needs from earlier steps: ${list(d.requires)}`);
    lines.push(`    gives to later steps:     ${list(d.provides)}`);
    lines.push(`    reads from the scenario:${d.params.length ? "" : " nothing"}`);
    for (const p of d.params) {
      lines.push(...paramLines(p, s.doors.length > 1 && !s.commonParams.includes(p.name) ? d.door : null));
    }
    lines.push(`    does to the org:${d.effects.length ? "" : " nothing — it only reads"}`);
    for (const e of d.effects) lines.push(`      ${effectLine(e)}`);
    if (d.gaps.length) lines.push(`    CONTRACT INCOMPLETE: ${d.gaps.join("; ")}`);
    lines.push("");
  }
  return lines;
}

/**
 * The catalogue for a person: every step of the document in full. Ends with `NEXT: <command>`, always the
 * last line.
 */
export function renderCatalog(doc: CatalogDocument): string {
  const lines: string[] = [];
  const oneItem = doc.steps.length + doc.checks.length === 1;
  if (!oneItem) {
    const fromEngagement = doc.steps.filter((s) => s.doors.some((d) => d.origin !== "base")).length;
    lines.push(
      `qa-tuxedo · step catalogue — ${doc.steps.length} step(s)` +
        (doc.engagement ? `, ${fromEngagement} of them from engagement "${doc.engagement}"` : " of the base"),
      `steps: ${doc.steps.map((s) => s.key).join(", ")}`,
      "",
    );
  }
  for (const s of doc.steps) lines.push(...full(s));
  if (doc.checks.length) {
    if (!oneItem) {
      lines.push(
        `Checks (read-only) — ${doc.checks.length}. One question about an org, answered PASS / FAIL / BLOCKED by code; no write, no write gate.`,
        `checks: ${doc.checks.map((c) => c.key).join(", ")}`,
        "",
      );
    }
    for (const c of doc.checks) lines.push(...checkLines(c));
    lines.push("BLOCKED means NOT JUDGED — the thing is absent, hidden from the running user, or the read did not happen. It is never a pass.");
  }
  if (!doc.steps.length) {
    lines.push("", `NEXT: ${doc.next}`);
    return lines.join("\n");
  }
  lines.push("What a step does to the org is information. Whether a write is allowed is decided by the write gate, never here.");
  lines.push("The scenario fields are declared by hand; a run reports any field a step read without declaring it.");
  lines.push("");
  if (doc.problems.length) {
    lines.push(`PROBLEMS in the step declarations (${doc.problems.length}):`);
    for (const p of doc.problems) lines.push(`  ✗ ${p}`);
    lines.push("");
  }
  lines.push(`NEXT: ${doc.next}`);
  return lines.join("\n");
}
