// The `inputs` declaration of a test (docs/REDESIGN.md §11.2, step B1.2, 2026-12-04): what a run of a scenario may be
// given (products, a country…), the doors each stage may take, and the samples that are proven. One declaration
// serves the command line (`--inputs <file>`, `--sample <id>`), the dashboard's form and a chat.
//
// Not wired yet (B2.1 does that): nothing a run, a proof or the dashboard does reads this file today, and no test
// imports it. A manifest without `inputs` is untouched by everything here.
//
// What this file decides, all pure:
//   - whether a declaration is well formed (`validateDeclaration`), and whether given values fit it
//     (`validateValues`, with the declared defaults filled in);
//   - which values a run gets (`resolveRunInputs`): a named sample, values of its own, or the first sample; a refusal
//     is `InputsRefused`, exit 2, "could not run", as a wrong `--param` is today;
//   - the door of each stage of the run (`stageDoors`): the run's door where the stage allows it, otherwise the
//     stage is made the other way and marked `setup`, and refused when it is the run's end stage (§11.7 item 5);
//   - the hash of the values (`inputsShaOf`), and what a form draws (`describeInputs`): only the declared fields, a
//     field with one possible value as text, titles before ids (§11.2a).
//
// What it does not decide: whether a product code exists, has attributes or a promotion. That is the plan's
// (kit/plan.ts), which reads the capture.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const INPUTS_VERSION = 1;

/** The door a run takes. */
export type RunDoor = "ui" | "api";
/** The door a stage took: the run's, or `setup` when a stage the run's door cannot take was made the other way. */
export type StageDoor = RunDoor | "setup";
export const RUN_DOORS: readonly RunDoor[] = ["ui", "api"];

/**
 * A stage whose declared doors do not include the run's door, before the run's end stage: made the other way and
 * marked `setup` (its criteria are then "not tested on this door"), or the run is refused. §11.7 item 5 recommends
 * `setup`; the end stage itself is always refused.
 */
export const STAGE_NOT_ON_DOOR: "setup" | "refuse" = "setup";

export const FIELD_TYPES = ["enum", "int", "number", "string", "boolean", "products", "attributes", "promotion"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export interface FieldDecl {
  title?: string;
  type: FieldType;
  /** `enum`: the allowed values. One value only: it is the value (and the form shows it as text, not a control). */
  values?: string[];
  /** `int`, `number`: bounds; `products`: how many products. */
  min?: number;
  max?: number;
  /** A value used when none is given. For `attributes` and `promotion` it is a description ("the product's defaults"): the plan fills it, never this file. */
  default?: unknown;
  optional?: boolean;
  /** Where a form takes its choices: the capture (`/api/tests/choices`, B3). Not a value source of a run. */
  from?: "capture";
  /** A filter of the capture's choices, as words for the form and the plan (`{ "sellable": true }`). */
  where?: Record<string, unknown>;
  /** `products`: the fields of each product, beside its `code`, which every product has. */
  each?: Record<string, FieldDecl>;
}

export interface SampleDecl {
  id: string;
  door: RunDoor;
  values: Record<string, unknown>;
}

export interface InputsDeclaration {
  version: 1;
  /** What the scenario is, for a person: the form lists scenarios by it. */
  title: string;
  describe: string;
  /** The stages in the order a run passes them. */
  stages: string[];
  /** Where a run may end: its default and the stages allowed as an end. */
  end: { default: string; allowed: string[] };
  fields: Record<string, FieldDecl>;
  /** The doors each stage may take. */
  doors: Record<string, RunDoor[]>;
  /** The proven units (§11.4a): one door × one input class each. The first is what a run with no inputs takes. */
  samples: SampleDecl[];
}

/** What a run was given, as the script (`run.inputs`), `inputs.json` and `report.json`'s context will hold it. */
export interface RunInputs {
  /** The sample's id, or null for values of its own. */
  sample: string | null;
  /** The values, declared defaults filled in. */
  values: Record<string, unknown>;
  /** The run's door. */
  runDoor: RunDoor;
  /** The stage the run ends at. */
  end: string;
  /** The door of each stage up to `end`. */
  door: Record<string, StageDoor>;
  /** `inputsShaOf(values)`. */
  sha: string;
}

/** A refusal of a run's inputs, before any slot is taken: exit 2, "could not run". */
export class InputsRefused extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = "InputsRefused";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const canonical = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canonical) : isObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : (v ?? null);

/** The hash of a run's values: key order does not count, list order does. 16 hex characters, as the kit's other hashes. */
export function inputsShaOf(values: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(canonical(values))).digest("hex").slice(0, 16);
}

// ── values against fields ──

/** The value a field takes when none is given, or undefined. Descriptive defaults of capture-backed fields are not values. */
function defaultOf(f: FieldDecl): unknown {
  if (f.type === "attributes" || f.type === "promotion") return undefined;
  if (f.default !== undefined) return f.default;
  if (f.type === "enum" && !f.optional && f.values?.length === 1) return f.values[0];
  return undefined;
}

/** Problems of one value against its field, `at` naming where it is. Returns the value with nested defaults filled. */
function checkValue(f: FieldDecl, v: unknown, at: string, problems: string[]): unknown {
  const inRange = (n: number): boolean => (f.min === undefined || n >= f.min) && (f.max === undefined || n <= f.max);
  const range = (): string => (f.min !== undefined && f.max !== undefined ? ` from ${f.min} to ${f.max}` : f.min !== undefined ? ` of at least ${f.min}` : f.max !== undefined ? ` of at most ${f.max}` : "");
  switch (f.type) {
    case "enum":
      if (typeof v !== "string" || !f.values?.includes(v)) problems.push(`${at}: ${JSON.stringify(v)} is not one of ${(f.values ?? []).join(", ")}`);
      return v;
    case "int":
      if (typeof v !== "number" || !Number.isInteger(v) || !inRange(v)) problems.push(`${at}: ${JSON.stringify(v)} is not a whole number${range()}`);
      return v;
    case "number":
      if (typeof v !== "number" || !Number.isFinite(v) || !inRange(v)) problems.push(`${at}: ${JSON.stringify(v)} is not a number${range()}`);
      return v;
    case "string":
    case "promotion":
      if (typeof v !== "string" || !v.trim()) problems.push(`${at}: ${JSON.stringify(v)} is not a non-empty text`);
      return v;
    case "boolean":
      if (typeof v !== "boolean") problems.push(`${at}: ${JSON.stringify(v)} is not true or false`);
      return v;
    case "attributes":
      if (!isObject(v) || Object.values(v).some((x) => x !== null && typeof x !== "string")) problems.push(`${at}: attributes are an object of attribute code → text (or null)`);
      return v;
    case "products": {
      if (!Array.isArray(v)) {
        problems.push(`${at}: a list of products is expected`);
        return v;
      }
      const n = v.length;
      if ((f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) problems.push(`${at}: ${n} product(s), the declaration allows${range()}`);
      return v.map((item, i) => {
        const where = `${at}[${i}]`;
        if (!isObject(item)) {
          problems.push(`${where}: a product is an object with a "code"`);
          return item;
        }
        if (typeof item["code"] !== "string" || !item["code"].trim()) problems.push(`${where}: "code" is missing`);
        return { code: item["code"], ...fillFields(f.each ?? {}, Object.fromEntries(Object.entries(item).filter(([k]) => k !== "code")), where, problems) };
      });
    }
  }
}

/** Values of a set of fields: unknown names refused, required ones demanded, defaults filled, each value checked. */
function fillFields(fields: Record<string, FieldDecl>, given: Record<string, unknown>, at: string, problems: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(given)) if (!(k in fields)) problems.push(`${at ? `${at}.` : ""}${k}: not a declared input (declared: ${Object.keys(fields).join(", ") || "none"})`);
  for (const [k, f] of Object.entries(fields)) {
    const where = `${at ? `${at}.` : ""}${k}`;
    let v = given[k];
    if (v === undefined || v === null) {
      v = defaultOf(f);
      if (v === undefined) {
        if (!f.optional && f.type !== "attributes" && f.type !== "promotion") problems.push(`${where}: required, and no value was given`);
        continue;
      }
    }
    out[k] = checkValue(f, v, where, problems);
  }
  return out;
}

/** Given values against the declaration: the values with defaults filled, and every problem found (none: they fit). */
export function validateValues(d: Pick<InputsDeclaration, "fields">, values: unknown): { values: Record<string, unknown>; problems: string[] } {
  const problems: string[] = [];
  if (!isObject(values)) return { values: {}, problems: ["the inputs are a JSON object of the declared fields"] };
  return { values: fillFields(d.fields, values, "", problems), problems };
}

// ── the declaration itself ──

function fieldProblems(name: string, f: FieldDecl, nested: boolean): string[] {
  const out: string[] = [];
  if (!isObject(f) || !FIELD_TYPES.includes(f.type)) return [`field ${name}: "type" must be one of ${FIELD_TYPES.join(", ")}`];
  if (f.type === "enum") {
    if (!Array.isArray(f.values) || !f.values.length || f.values.some((v) => typeof v !== "string")) out.push(`field ${name}: an enum lists its "values"`);
    else if (new Set(f.values).size !== f.values.length) out.push(`field ${name}: a value is listed twice`);
  }
  if (f.min !== undefined && f.max !== undefined && f.min > f.max) out.push(`field ${name}: min ${f.min} is above max ${f.max}`);
  if (f.type === "products") {
    if (nested) out.push(`field ${name}: products inside products`);
    for (const [k, e] of Object.entries(f.each ?? {})) {
      if (k === "code") out.push(`field ${name}.code: every product has its code; it is not declared`);
      out.push(...fieldProblems(`${name}.${k}`, e, true));
    }
  }
  if (f.default !== undefined && f.type !== "attributes" && f.type !== "promotion") {
    const p: string[] = [];
    checkValue(f, f.default, `field ${name} default`, p);
    out.push(...p);
  }
  return out;
}

/** Every problem of a declaration (none: it is well formed), its samples' values and doors included. */
export function validateDeclaration(d: unknown): string[] {
  if (!isObject(d)) return ['"inputs" must be an object'];
  const decl = d as unknown as InputsDeclaration;
  const out: string[] = [];
  if (decl.version !== INPUTS_VERSION) out.push(`"version" must be ${INPUTS_VERSION}`);
  for (const k of ["title", "describe"] as const) if (typeof decl[k] !== "string" || !decl[k].trim()) out.push(`"${k}" is missing: a form lists the scenario by it`);
  const stages = Array.isArray(decl.stages) ? decl.stages : [];
  if (!stages.length || stages.some((s) => typeof s !== "string" || !s)) out.push('"stages" must list the stages in order');
  if (new Set(stages).size !== stages.length) out.push('"stages": a stage is listed twice');
  if (!isObject(decl.end) || !Array.isArray(decl.end.allowed) || !decl.end.allowed.length) out.push('"end" must give "default" and "allowed"');
  else {
    for (const s of decl.end.allowed) if (!stages.includes(s)) out.push(`"end.allowed": ${s} is not a stage`);
    if (!decl.end.allowed.includes(decl.end.default)) out.push(`"end.default": ${decl.end.default} is not among the allowed ends`);
  }
  if (!isObject(decl.fields)) out.push('"fields" must be an object (empty when the scenario takes none)');
  else for (const [k, f] of Object.entries(decl.fields)) out.push(...fieldProblems(k, f, false));
  if (!isObject(decl.doors)) out.push('"doors" must give the doors of every stage');
  else {
    for (const s of stages) {
      const ds = decl.doors[s];
      if (!Array.isArray(ds) || !ds.length || ds.some((x) => !RUN_DOORS.includes(x))) out.push(`"doors.${s}" must list ui and/or api`);
    }
    for (const s of Object.keys(decl.doors)) if (!stages.includes(s)) out.push(`"doors.${s}": not a stage`);
  }
  const wellFormed = out.length === 0;
  if (!Array.isArray(decl.samples) || !decl.samples.length) out.push('"samples" must hold at least one: a run with no inputs takes the first, and a proof is made per sample');
  else {
    const ids = new Set<string>();
    for (const s of decl.samples) {
      if (!isObject(s) || typeof s.id !== "string" || !s.id) {
        out.push("a sample has no id");
        continue;
      }
      if (ids.has(s.id)) out.push(`sample ${s.id}: the id is used twice`);
      ids.add(s.id);
      if (!RUN_DOORS.includes(s.door)) out.push(`sample ${s.id}: "door" must be ui or api`);
      if (wellFormed) {
        out.push(...validateValues(decl, s.values).problems.map((p) => `sample ${s.id}: ${p}`));
        try {
          stageDoors(decl, s.door, decl.end.default);
        } catch (e) {
          out.push(`sample ${s.id}: ${(e as Error).message}`);
        }
      }
    }
  }
  return out;
}

// ── doors and a run's values ──

/**
 * The door of each stage of a run that takes `runDoor` and ends at `end`: the run's door where the stage allows it;
 * otherwise `setup` (made the other way, its criteria not tested on this door), or a refusal when that stage is the
 * end stage itself, or when `STAGE_NOT_ON_DOOR` is "refuse".
 */
export function stageDoors(d: Pick<InputsDeclaration, "stages" | "doors" | "end">, runDoor: RunDoor, end: string, policy: "setup" | "refuse" = STAGE_NOT_ON_DOOR): Record<string, StageDoor> {
  if (!d.end.allowed.includes(end)) throw new InputsRefused(`the run cannot end at ${end}: the allowed ends are ${d.end.allowed.join(", ")}`);
  const out: Record<string, StageDoor> = {};
  for (const s of d.stages.slice(0, d.stages.indexOf(end) + 1)) {
    const allowed = d.doors[s] ?? [];
    if (allowed.includes(runDoor)) out[s] = runDoor;
    else if (s === end) throw new InputsRefused(`the end stage ${s} cannot be taken on the ${runDoor} door (it allows ${allowed.join(", ") || "none"})`);
    else if (policy === "refuse") throw new InputsRefused(`stage ${s} cannot be taken on the ${runDoor} door (it allows ${allowed.join(", ") || "none"})`);
    else out[s] = "setup";
  }
  return out;
}

/** What a run was asked for: a sample, values of its own, or neither; the door and end only with values of its own. */
export interface InputsAsk {
  sample?: string;
  values?: unknown;
  door?: RunDoor;
  end?: string;
}

/**
 * The inputs of one run of a test. A test that declares none gets null, and is refused when given a sample or values
 * (exit 2). A test that declares inputs gets the named sample, the given values, or with neither its first sample.
 */
export function resolveRunInputs(decl: InputsDeclaration | undefined, ask: InputsAsk = {}): RunInputs | null {
  const asked = ask.sample !== undefined || ask.values !== undefined || ask.door !== undefined || ask.end !== undefined;
  if (!decl) {
    if (asked) throw new InputsRefused("this test declares no inputs: --inputs, --sample, --door and --end are refused (its script carries its data)");
    return null;
  }
  const problems = validateDeclaration(decl);
  if (problems.length) throw new InputsRefused(`the test's "inputs" declaration is not well formed:\n  ${problems.join("\n  ")}`);
  if (ask.sample !== undefined && ask.values !== undefined) throw new InputsRefused("give a sample or values of your own, not both");
  if (ask.door !== undefined && !RUN_DOORS.includes(ask.door)) throw new InputsRefused(`--door ${String(ask.door)}: the doors are ${RUN_DOORS.join(" and ")}`);
  if (ask.end !== undefined && !decl.end.allowed.includes(ask.end)) throw new InputsRefused(`--end ${ask.end}: this test's runs may end at ${decl.end.allowed.join(", ")}`);
  if (ask.values === undefined) {
    if ((ask.door || ask.end) && ask.sample === undefined) throw new InputsRefused("--door and --end go with values of your own (--inputs <file>), or --end with a named sample (--sample <id>); a sample has its own door");
    const s = ask.sample === undefined ? decl.samples[0]! : decl.samples.find((x) => x.id === ask.sample);
    if (!s) throw new InputsRefused(`no sample "${ask.sample}": the test declares ${decl.samples.map((x) => x.id).join(", ")}`);
    if (ask.door && ask.door !== s.door) throw new InputsRefused(`sample ${s.id} is on the ${s.door} door; a sample is one door × one input class`);
    const end = ask.end ?? decl.end.default;
    const values = validateValues(decl, s.values).values;
    return { sample: s.id, values, runDoor: s.door, end, door: stageDoors(decl, s.door, end), sha: inputsShaOf(values) };
  }
  const v = validateValues(decl, ask.values);
  if (v.problems.length) throw new InputsRefused(`the inputs do not fit the declaration:\n  ${v.problems.join("\n  ")}`);
  const runDoor = ask.door ?? "ui";
  if (!RUN_DOORS.includes(runDoor)) throw new InputsRefused(`door ${String(runDoor)}: ui or api`);
  const end = ask.end ?? decl.end.default;
  return { sample: null, values: v.values, runDoor, end, door: stageDoors(decl, runDoor, end), sha: inputsShaOf(v.values) };
}

/**
 * What the command line asked for (`--sample`, `--inputs <file>`, `--door`, `--end`), as `resolveRunInputs` takes it:
 * the file is read here. One function for the script (kit/run.ts `test`) and the runner's check before a queue.
 */
export function inputsAskOf(flags: { sample?: string | undefined; inputs?: string | undefined; door?: string | undefined; end?: string | undefined }): InputsAsk {
  return {
    ...(flags.sample !== undefined ? { sample: flags.sample } : {}),
    ...(flags.inputs !== undefined ? { values: readInputsFile(flags.inputs) } : {}),
    ...(flags.door !== undefined ? { door: flags.door as RunDoor } : {}),
    ...(flags.end !== undefined ? { end: flags.end } : {}),
  };
}

/** An inputs file (`--inputs <file>`, or the form's `state/inputs/<nonce>.json`): its JSON, or a refusal. */
export function readInputsFile(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new InputsRefused(`cannot read the inputs file ${file}: ${(e as Error).message}`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new InputsRefused(`the inputs file ${file} is not JSON: ${(e as Error).message}`);
  }
}

/** One line for History and the report: "sample flat-cad", or "own values: 2 products, CA, screen". */
export function inputsLine(d: Pick<InputsDeclaration, "fields">, r: RunInputs): string {
  if (r.sample) return `sample ${r.sample}`;
  const parts: string[] = [];
  for (const [k, f] of Object.entries(d.fields)) {
    const v = r.values[k];
    if (v === undefined) continue;
    if (f.type === "products" && Array.isArray(v)) parts.push(`${v.length} product${v.length === 1 ? "" : "s"}`);
    else if (f.type === "enum" && f.values?.length === 1) continue;
    else if (typeof v !== "object") parts.push(String(v));
  }
  const doors = new Set(Object.values(r.door).filter((x) => x !== "setup"));
  parts.push(doors.size > 1 ? "screen and API" : r.runDoor === "ui" ? "screen" : "API");
  if (Object.values(r.door).includes("setup")) parts.push("some stages set up");
  return `own values: ${parts.join(", ")}`;
}

// ── what a form draws ──

export type Control = "select" | "fixed" | "number" | "text" | "checkbox" | "products" | "attributes" | "promotion";

export interface DescribedField {
  name: string;
  title: string;
  type: FieldType;
  /** How a form draws it. `fixed`: one possible value, shown as text, not a control (§11.2a). */
  control: Control;
  values?: string[];
  /** For `fixed`: the one value. */
  value?: string;
  min?: number;
  max?: number;
  default?: unknown;
  optional: boolean;
  from?: "capture";
  where?: Record<string, unknown>;
  /** `products`: the fields of each product. */
  each?: DescribedField[];
}

export interface DescribedInputs {
  title: string;
  describe: string;
  stages: string[];
  end: { default: string; allowed: string[] };
  fields: DescribedField[];
  doors: Record<string, RunDoor[]>;
  samples: { id: string; door: RunDoor }[];
}

function describeField(name: string, f: FieldDecl): DescribedField {
  const control: Control =
    f.type === "enum" ? (f.values?.length === 1 ? "fixed" : "select") : f.type === "int" || f.type === "number" ? "number" : f.type === "string" ? "text" : f.type === "boolean" ? "checkbox" : f.type;
  return {
    name,
    title: f.title?.trim() || name,
    type: f.type,
    control,
    ...(control === "fixed" ? { value: f.values![0]! } : f.values ? { values: [...f.values] } : {}),
    ...(f.min !== undefined ? { min: f.min } : {}),
    ...(f.max !== undefined ? { max: f.max } : {}),
    ...(f.default !== undefined ? { default: f.default } : {}),
    optional: !!f.optional,
    ...(f.from ? { from: f.from } : {}),
    ...(f.where ? { where: f.where } : {}),
    ...(f.type === "products" ? { each: Object.entries(f.each ?? {}).map(([k, e]) => describeField(k, e)) } : {}),
  };
}

/** What a form draws for a test that declares inputs: its title, description, declared fields only, doors and samples. */
export function describeInputs(d: InputsDeclaration): DescribedInputs {
  return {
    title: d.title,
    describe: d.describe,
    stages: [...d.stages],
    end: { default: d.end.default, allowed: [...d.end.allowed] },
    fields: Object.entries(d.fields).map(([k, f]) => describeField(k, f)),
    doors: Object.fromEntries(Object.entries(d.doors).map(([k, v]) => [k, [...v]])),
    samples: d.samples.map((s) => ({ id: s.id, door: s.door })),
  };
}
