// Required assertions, as data (docs/REDESIGN.md §11.4b, step B2.2a, 2026-12-04): the checks a run of a test must
// judge, each with its expectation and the evidence its value is read from. Opt-in: a manifest without `"required"`
// is untouched by everything here.
//
// A required assertion is satisfied in a run it applies to when:
//   - a check row with its identity exists, exactly one: its criterion, its name and (when given) its group, masked
//     as the result signature masks them (`stableText`), so a run tag or a record Id in a name does not break it;
//   - its status is PASS or FAIL: INFO, a part not run, a question do not satisfy it;
//   - its expected value is the declared one, or the plan's value at the declared path (a script that changed its own
//     expectation does not satisfy it);
//   - its actual value is what the evidence holds: the one row of a kept answer (`run.snap`) that matches `where`, its
//     `field`; or a count, a sum or "exists" over the matching rows (an empty answer is evidence: count 0, exists
//     false); or the text the screen reader recorded under `shown`. A value that is somewhere in the answer, but not on
//     the row `where` names, does not satisfy it; a screenshot alone does not either;
//   - its status is the kit's own comparison of the expectation with the evidence, by equality: PASS when equal, FAIL
//     otherwise. A status the script forced (`ok`) that disagrees does not satisfy it.
//
// When one is not satisfied, the run is "NOT A RESULT" and takes the existing stopped path (kit/run.ts `finish`):
// `stopped` in report.json and the `done` line, so `test:prove` and `test:confirm` refuse it (`replayUnclean`), and no
// fourth status is added. All of it is pure; kit/run.ts hands in what the run recorded.
//
// Per class, not per product (2026-12-04, after the first universal scenario): an assertion with `"each": <role>` is
// written once for a role of the plan's products ("every sold product has the plan's quantity") and stands for one
// assertion per member of that role in the run's plan. Its name and group are templates (`"{code}: quantity"`), its
// plan paths are relative to the member (`plan:@.quantity`, `plan:@product.code` for a component's or an attribute's
// product), so its evidence is bound to that member's row. Another product of a proven class is then judged by the
// same assertions as the sample's own. Every guarantee above holds per member: one omitted, a value read from another
// product's row, a forced PASS, a field never read, each makes the run not a result.

import { isDeepStrictEqual } from "node:util";
import { COMPARE_AS, typedValue, type CompareAs } from "./compare-as";
import { stableText } from "./stable-text";
import type { RunDoor } from "./inputs";
import { outcomeOf } from "./outcome";

/** Where an assertion applies: every run (`always`, the default), or the runs whose door and input class match. */
export type Applies = "always" | { doors?: RunDoor[]; classes?: string[] };

/**
 * A condition of `where` on one field: a value (equality; `null` matches a field read and empty), a plan value
 * (`"plan:<path>"`, `{ "from": "plan:<path>" }`), `{ "notNull": true }` (read and not empty), or `{ "in": [...] }`
 * (equal to one of them, each a value or a plan value). A field the query never selected is not acquired under any of
 * them: the assertion is refused, never a match or a miss.
 */
export type WhereCondition = unknown;

/** Where the value a check judged is read from, so that it can be compared. */
export type Evidence =
  /**
   * The one row of a kept answer that matches `where`: the check's actual value is its `field`, compared `as` a number
   * or as text when given (`"number"`, `"text"`, or `"plan:<path>"` naming one of them: an attribute's `compareAs`).
   */
  | {
      query: string;
      where?: Record<string, WhereCondition>;
      field: string;
      as?: string;
      /**
       * `null`: when no row matches, the value is null (absence acquired: the line is not there), instead of a refusal.
       * Two rows or more are refused whatever it says. For a check whose row the kit makes with no value when the
       * record is missing (kit/stage-checks.ts: a planned line not on the quote), so a missing line is a judged FAIL.
       */
      ifNone?: null;
    }
  /** A figure over the matching rows: `count`, `exists`, or `sum:<field>`. An empty answer gives 0, false, 0. */
  | { query: string; where?: Record<string, WhereCondition>; aggregate: string }
  /** What the page showed, as the stage's screen reader recorded it (`observation.shown`). With `each`, a template. */
  | { shown: string }
  /**
   * Whether the catalog offered a product, as the lines stage's screen reader recorded it (`observation.offered`), by
   * product code or `plan:<path>` to one. A product never looked for is not evidence of anything.
   */
  | { offered: string };

/**
 * The roles of the plan's products a templated assertion is written for (`each`), and the tokens its name takes:
 *   - `product` every planned product; `sold` those the org is expected to take as lines; `unsold` those it is not
 *     (not offered, or refused by the rule); `notOffered` those the catalog is expected not to offer; `priced` sold
 *     ones with a planned entry; `promotion` sold ones with a chosen promotion: `{code}`, `{name}`, `{index}`;
 *   - `component` each expected component of a sold bundle: `{code}` (the component), `{root}` and `{rootName}`;
 *   - `attribute` each attribute the plan lists for a sold product: `{code}`, `{name}` (the product), `{attribute}`,
 *     `{label}`.
 * `plan:@.<path>` is the member's own plan record, `plan:@product.<path>` its product's.
 */
export const ROLES = ["product", "sold", "unsold", "notOffered", "priced", "promotion", "component", "attribute"] as const;
export type Role = (typeof ROLES)[number];
const ROLE_TOKENS: Record<Role, { all: string[]; needed: string[] }> = {
  product: { all: ["code", "name", "index"], needed: ["code"] },
  sold: { all: ["code", "name", "index"], needed: ["code"] },
  unsold: { all: ["code", "name", "index"], needed: ["code"] },
  notOffered: { all: ["code", "name", "index"], needed: ["code"] },
  priced: { all: ["code", "name", "index"], needed: ["code"] },
  promotion: { all: ["code", "name", "index"], needed: ["code"] },
  component: { all: ["code", "root", "rootName"], needed: ["code", "root"] },
  attribute: { all: ["code", "name", "attribute", "label"], needed: ["code", "attribute"] },
};

export interface RequiredAssertion {
  /** The acceptance criterion the check belongs to. */
  ac: string;
  /** The check's group, when the name alone is not unique (the step's name, as the row shows it). */
  group?: string;
  /** The check's name, as `run.check` is given it; with `each`, a template (`"{code}: quantity"`). */
  check: string;
  /** The value the check must expect: a value, or `{ "from": "plan:<path>" }` for the plan's value. */
  expected: unknown;
  evidence: Evidence;
  applies?: Applies;
  /** Written once for a role of the plan's products: one assertion per member in the run's plan (`ROLES`). */
  each?: Role;
}

/** A check row as the run made it, with its values as they were judged (not their text). */
export interface JudgedRow {
  group: string;
  field: string;
  ac?: string;
  status: string;
  missing?: boolean;
  expected?: unknown;
  actual?: unknown;
  /** `run.check`'s `from`: the plan path the script took its expectation from. */
  from?: string;
}

/** What a run recorded that the assertions are judged against. */
export interface RequiredContext {
  rows: readonly JudgedRow[];
  /** The kept answers (`run.snap`), in the order they were taken. */
  queries: readonly { name: string; rows: readonly Record<string, unknown>[] }[];
  /** The plan the run recorded (`run.recordPlan`); null when none. */
  plan: unknown;
  /** What the page showed, the latest recorded value per name. */
  shown: Readonly<Record<string, string | null>>;
  /** Whether the catalog offered each product looked for (`observation.offered`), the latest per code. */
  offered?: Readonly<Record<string, boolean>>;
  /** The run's door and input class; null for a run without inputs, or before the plan gave the class. */
  door: RunDoor | null;
  inputClass: string | null;
  /** The test declares inputs. */
  hasInputs: boolean;
  /** The door the run's `lines` stage took: who is `sold` depends on it ("not offered" is the screen's). */
  linesDoor?: string | null;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const PLAN = "plan:";
const MEMBER = "plan:@";
const isFrom = (v: unknown): v is { from: string } => isObject(v) && Object.keys(v).length === 1 && typeof v["from"] === "string";
const isNotNull = (v: unknown): v is { notNull: true } => isObject(v) && Object.keys(v).length === 1 && v["notNull"] === true;
const isIn = (v: unknown): v is { in: unknown[] } => isObject(v) && Object.keys(v).length === 1 && Array.isArray(v["in"]);

/** Every text in a value (deep), to find member references and tokens. */
const textsOf = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(textsOf) : isObject(v) ? Object.values(v).flatMap(textsOf) : []);
const tokensIn = (s: string): string[] => [...s.matchAll(/\{([A-Za-z]+)\}/g)].map((m) => m[1]!);

/** Whether two `applies` can both hold for one run: their doors meet and their classes meet (absent: any). */
function overlaps(x: Applies | undefined, y: Applies | undefined): boolean {
  const a = x && x !== "always" ? x : {};
  const b = y && y !== "always" ? y : {};
  const meet = <T>(p?: T[], q?: T[]): boolean => !p || !q || p.some((v) => q.includes(v));
  return meet(a.doors, b.doors) && meet(a.classes, b.classes);
}

/** Problems of one `where` condition. */
function whereProblem(v: unknown): string | null {
  if (!isObject(v) && !Array.isArray(v)) return null;
  if (Array.isArray(v)) return 'a list is given as { "in": [...] }';
  if (isFrom(v)) return v.from.startsWith(PLAN) ? null : '"from" must be "plan:<path>"';
  if (isNotNull(v)) return null;
  if (isIn(v)) return v.in.length ? (v.in.some((x) => isObject(x) && !isFrom(x)) ? '"in" lists values or plan values' : null) : '"in" lists at least one value';
  return 'a condition is a value, null, "plan:<path>", { "from": "plan:<path>" }, { "notNull": true } or { "in": [...] }';
}

/** Every problem of a `"required"` list (none: it is well formed). `hasInputs`: the test declares inputs. */
export function validateRequired(list: unknown, hasInputs: boolean): string[] {
  if (!Array.isArray(list)) return ["must be a list of assertions"];
  const out: string[] = [];
  const seen: { id: string; applies: Applies | undefined; at: string }[] = [];
  list.forEach((a: unknown, i) => {
    const at = `[${i}]`;
    if (!isObject(a)) return void out.push(`${at}: an assertion is an object`);
    if (typeof a["ac"] !== "string" || !a["ac"]) out.push(`${at}: "ac" names the criterion`);
    if (typeof a["check"] !== "string" || !a["check"]) out.push(`${at}: "check" names the check`);
    if (a["group"] !== undefined && typeof a["group"] !== "string") out.push(`${at}: "group" is a text`);
    if (!("expected" in a)) out.push(`${at}: "expected" is missing (a value, or { "from": "plan:<path>" })`);
    else if (isObject(a["expected"]) && "from" in a["expected"] && !(isFrom(a["expected"]) && a["expected"].from.startsWith(PLAN))) out.push(`${at}: "expected.from" must be "plan:<path>"`);
    if (isFrom(a["expected"]) && !hasInputs) out.push(`${at}: an expectation from the plan needs a test that declares inputs`);
    const e = a["evidence"];
    if (!isObject(e)) out.push(`${at}: "evidence" says where the value is read from: { query, where, field }, { query, where, aggregate }, { shown } or { offered }`);
    else if ("shown" in e) {
      if (typeof e["shown"] !== "string" || !e["shown"] || Object.keys(e).length !== 1) out.push(`${at}: evidence { "shown": "<name>" } takes the name only`);
    } else if ("offered" in e) {
      if (typeof e["offered"] !== "string" || !e["offered"] || Object.keys(e).length !== 1) out.push(`${at}: evidence { "offered": "<product code or plan:<path>>" } takes the product only`);
    } else {
      if (typeof e["query"] !== "string" || !e["query"]) out.push(`${at}: evidence names its kept query ("query")`);
      if (e["where"] !== undefined && !isObject(e["where"])) out.push(`${at}: evidence "where" is an object of field → value`);
      else for (const [k, v] of Object.entries((e["where"] as Record<string, unknown> | undefined) ?? {})) {
        const p = whereProblem(v);
        if (p) out.push(`${at}: evidence "where.${k}": ${p}`);
      }
      const hasField = typeof e["field"] === "string" && !!e["field"];
      const agg = e["aggregate"];
      const aggOk = agg === "count" || agg === "exists" || (typeof agg === "string" && /^sum:.+/.test(agg));
      if (hasField === (agg !== undefined)) out.push(`${at}: evidence gives "field" (one row) or "aggregate" (count, exists, sum:<field>), one of the two`);
      else if (agg !== undefined && !aggOk) out.push(`${at}: aggregate ${JSON.stringify(agg)} is not count, exists or sum:<field>`);
      if ("ifNone" in e && (!hasField || e["ifNone"] !== null)) out.push(`${at}: evidence "ifNone" is null, on one row's field: no row matching is then read as no value`);
      if (e["as"] !== undefined) {
        if (!hasField) out.push(`${at}: evidence "as" converts one row's field; an aggregate takes none`);
        else if (typeof e["as"] !== "string" || !(COMPARE_AS.includes(e["as"] as CompareAs) || e["as"].startsWith(PLAN))) out.push(`${at}: evidence "as" is "number", "text" or "plan:<path>" naming one of them`);
      }
    }
    const each = a["each"];
    if (each !== undefined) {
      if (typeof each !== "string" || !ROLES.includes(each as Role)) out.push(`${at}: "each" is one of ${ROLES.join(", ")}`);
      else {
        if (!hasInputs) out.push(`${at}: "each" is over the plan's products, which only a test that declares inputs has`);
        const t = ROLE_TOKENS[each as Role];
        const name = String(a["check"] ?? "");
        for (const k of t.needed) if (!tokensIn(name).includes(k)) out.push(`${at}: a check written for each ${each} names {${k}} in "check", so that each member's row is its own`);
        const shownName = isObject(e) && typeof e["shown"] === "string" ? e["shown"] : "";
        for (const k of [...tokensIn(name), ...tokensIn(typeof a["group"] === "string" ? a["group"] : ""), ...tokensIn(shownName)]) if (!t.all.includes(k)) out.push(`${at}: {${k}} is not a token of ${each} (it has ${t.all.map((x) => `{${x}}`).join(", ")})`);
      }
    } else if ([...textsOf(a["expected"]), ...textsOf(a["evidence"])].some((s) => s.startsWith(MEMBER))) out.push(`${at}: "plan:@…" names a member of a role: it needs "each"`);
    const ap = a["applies"];
    if (ap !== undefined && ap !== "always") {
      if (!isObject(ap)) out.push(`${at}: "applies" is "always" or { doors, classes }`);
      else {
        if (!hasInputs) out.push(`${at}: "applies" by door or class needs a test that declares inputs; a test without them has "always" only`);
        if (ap["doors"] !== undefined && (!Array.isArray(ap["doors"]) || !ap["doors"].length || ap["doors"].some((d) => d !== "ui" && d !== "api"))) out.push(`${at}: "applies.doors" lists ui and/or api`);
        if (ap["classes"] !== undefined && (!Array.isArray(ap["classes"]) || !ap["classes"].length || ap["classes"].some((c) => typeof c !== "string" || !c))) out.push(`${at}: "applies.classes" lists input classes`);
      }
    }
    // One identity twice is refused only where both can apply to one run (2026-12-04): the same check written for two
    // classes with different evidence is two assertions that never meet.
    const id = identityOf(a as unknown as RequiredAssertion);
    const where = a["applies"] as Applies | undefined;
    const twin = seen.find((s) => s.id === id && overlaps(s.applies, where));
    if (twin) out.push(`${at}: ${id} is required twice for the same runs (with ${twin.at}; their "applies" meet)`);
    seen.push({ id, applies: where, at });
  });
  return out;
}

/** A member of a role in the run's plan: its tokens, its own plan path and its product's. */
interface Member {
  tokens: Record<string, string>;
  at: string;
  product: string;
}

/** The members of a role in a plan, or why the plan cannot give them. */
export function membersOf(role: Role, plan: unknown, linesDoor?: string | null): Member[] | { missing: string } {
  const products = valueAt(plan, "products");
  if (!Array.isArray(products)) return { missing: "the run recorded no plan with products, so the members of a role are not known" };
  const out: Member[] = [];
  products.forEach((raw: unknown, i) => {
    if (!isObject(raw)) return;
    const p = raw as Record<string, unknown> & Parameters<typeof outcomeOf>[0];
    const code = String(p["code"] ?? "");
    const name = String(p["name"] ?? code);
    const base = { tokens: { code, name, index: String(i) }, at: `products.${i}`, product: `products.${i}` };
    const outcome = outcomeOf(p, linesDoor);
    const sold = outcome === "line";
    if (role === "product") out.push(base);
    else if (role === "sold" && sold) out.push(base);
    else if (role === "unsold" && !sold) out.push(base);
    else if (role === "notOffered" && outcome === "notOffered") out.push(base);
    else if (role === "priced" && sold && isObject(p["entry"]) && isObject((p["entry"] as Record<string, unknown>)["value"])) out.push(base);
    else if (role === "promotion" && sold && isObject(p["promotion"])) out.push({ ...base, at: `products.${i}.promotion` });
    else if (role === "component" && sold) {
      const comps = Array.isArray(p["components"]) ? (p["components"] as Record<string, unknown>[]) : [];
      const want = Array.isArray(p["expectedComponents"]) ? (p["expectedComponents"] as string[]) : [];
      for (const k of want) {
        const j = comps.findIndex((c) => isObject(c) && c["code"] === k);
        out.push({ tokens: { code: k, root: code, rootName: name }, at: j >= 0 ? `products.${i}.components.${j}` : `products.${i}`, product: `products.${i}` });
      }
    } else if (role === "attribute" && sold) {
      const attrs = Array.isArray(p["attributes"]) ? (p["attributes"] as Record<string, unknown>[]) : [];
      attrs.forEach((x, j) => {
        if (!isObject(x)) return;
        out.push({ tokens: { code, name, attribute: String(x["code"] ?? ""), label: String(x["name"] ?? x["code"] ?? "") }, at: `products.${i}.attributes.${j}`, product: `products.${i}` });
      });
    }
  });
  return out;
}

/** A templated assertion for one member: its tokens filled, its `plan:@` paths made the member's own. */
function bindTo(a: RequiredAssertion, m: Member): RequiredAssertion {
  const fill = (s: string): string => s.replace(/\{([A-Za-z]+)\}/g, (w, k: string) => m.tokens[k] ?? w);
  const path = (s: string): string =>
    s.startsWith(`${MEMBER}product`) ? `${PLAN}${m.product}${s.slice(`${MEMBER}product`.length)}` : s.startsWith(MEMBER) ? `${PLAN}${m.at}${s.slice(MEMBER.length)}` : s;
  const deep = (v: unknown): unknown => (typeof v === "string" ? path(v) : Array.isArray(v) ? v.map(deep) : isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : v);
  const { each: _each, ...rest } = a;
  const evidence = "shown" in a.evidence ? { shown: fill(a.evidence.shown) } : (deep(a.evidence) as Evidence);
  return { ...rest, check: fill(a.check), ...(a.group !== undefined ? { group: fill(a.group) } : {}), expected: deep(a.expected), evidence };
}

/** The assertions an assertion stands for in this run: itself, or one per member of its role. */
export function instancesOf(a: RequiredAssertion, ctx: Pick<RequiredContext, "plan" | "linesDoor">): RequiredAssertion[] | { missing: string } {
  if (!a.each) return [a];
  const ms = membersOf(a.each, ctx.plan, ctx.linesDoor);
  if (!Array.isArray(ms)) return ms;
  return ms.map((m) => bindTo(a, m));
}

/** An assertion's identity in words: criterion, group, check. */
export const identityOf = (a: Pick<RequiredAssertion, "ac" | "group" | "check">): string => `${a.ac} · ${a.group ? `${a.group} · ` : ""}${a.check}`;

/** A value at a dot path ("products.0.entry.value.unitPrice"); undefined when the path leads nowhere. */
export function valueAt(root: unknown, path: string): unknown {
  let v: unknown = root;
  for (const k of path.split(".").filter(Boolean)) {
    if (Array.isArray(v) && /^\d+$/.test(k)) v = v[Number(k)];
    else if (isObject(v)) v = v[k];
    else return undefined;
  }
  return v;
}

/** A declared value, or the plan's value when it is written "plan:<path>". */
function resolved(v: unknown, plan: unknown): { value: unknown } | { missing: string } {
  const path = typeof v === "string" && v.startsWith(PLAN) ? v.slice(PLAN.length) : isFrom(v) && v.from.startsWith(PLAN) ? v.from.slice(PLAN.length) : null;
  if (path === null) return { value: v };
  if (plan === null || plan === undefined) return { missing: `the run recorded no plan to read ${PLAN}${path} from` };
  const x = valueAt(plan, path);
  return x === undefined ? { missing: `the plan holds nothing at ${path}` } : { value: x };
}

/** Whether an assertion applies to this run: true, false, or why it cannot be known (a class asked of a run with none). */
export function applies(a: Pick<RequiredAssertion, "applies">, ctx: Pick<RequiredContext, "door" | "inputClass" | "hasInputs">): true | false | { unknown: string } {
  const ap = a.applies ?? "always";
  if (ap === "always") return true;
  if (!ctx.hasInputs) return false;
  if (ap.doors && (!ctx.door || !ap.doors.includes(ctx.door))) return false;
  if (ap.classes) {
    if (!ctx.inputClass) return { unknown: "the run recorded no plan, so its input class is not known" };
    if (!ap.classes.includes(ctx.inputClass)) return false;
  }
  return true;
}

/**
 * Before admission: a run of a test with inputs and required assertions whose door has none that could apply is
 * refused (exit 2). Its class is not known before its plan; that half is judged at the end (`judgeRequired`).
 */
export function doorHasRequired(required: readonly RequiredAssertion[] | undefined, door: RunDoor): boolean {
  if (!required?.length) return true;
  return required.some((a) => !a.applies || a.applies === "always" || !a.applies.doors || a.applies.doors.includes(door));
}

const sameText = (a: string, b: string, quoted = false): boolean => stableText(a, { quoted }) === stableText(b, { quoted });

/** The value the evidence holds, or why it holds none. */
function fromEvidence(e: Evidence, ctx: RequiredContext): { value: unknown } | { missing: string } {
  if ("shown" in e) {
    if (!(e.shown in ctx.shown)) return { missing: `the page's "${e.shown}" was not recorded (observation.shown)` };
    return { value: ctx.shown[e.shown] };
  }
  if ("offered" in e) {
    const code = resolved(e.offered, ctx.plan);
    if ("missing" in code) return code;
    const offered = ctx.offered ?? {};
    if (typeof code.value !== "string" || !(code.value in offered)) return { missing: `whether the catalog offered ${JSON.stringify(code.value)} was not recorded (observation.offered)` };
    return { value: offered[code.value] };
  }
  const kept = [...ctx.queries].reverse().find((q) => q.name === e.query) ?? [...ctx.queries].reverse().find((q) => sameText(q.name, e.query));
  if (!kept) return { missing: `no kept query named "${e.query}" (run.snap)` };
  // Each condition resolved once: a value (equality), `notNull`, or `in` over resolved values.
  type Cond = { eq: unknown } | { notNull: true } | { in: unknown[] };
  const where: [string, Cond][] = [];
  for (const [k, v] of Object.entries(e.where ?? {})) {
    if (isNotNull(v)) {
      where.push([k, { notNull: true }]);
      continue;
    }
    if (isIn(v)) {
      const vals: unknown[] = [];
      for (const x of v.in) {
        const r = resolved(x, ctx.plan);
        if ("missing" in r) return r;
        vals.push(r.value);
      }
      where.push([k, { in: vals }]);
      continue;
    }
    const r = resolved(v, ctx.plan);
    if ("missing" in r) return r;
    where.push([k, { eq: r.value }]);
  }
  const holds = (value: unknown, c: Cond): boolean => ("notNull" in c ? value !== null : "in" in c ? c.in.some((x) => isDeepStrictEqual(value, x)) : isDeepStrictEqual(value, c.eq));
  // Every field the evidence names must have been read in every row it considers (review, 2026-12-04): a field the
  // query never selected is not acquired, and is never taken for "no match" or for an empty value. An empty answer
  // considers no row and stays evidence (count 0, exists false, sum 0).
  const unread = (rows: readonly Record<string, unknown>[], fields: readonly string[], which: string): { missing: string } | null => {
    for (const row of rows) for (const f of fields) if (fieldOf(row, f) === NOT_READ) return { missing: `${f} of ${which} of "${e.query}" was not read (the query did not select it)` };
    return null;
  };
  const notRead = unread(kept.rows, where.map(([k]) => k), "a row");
  if (notRead) return notRead;
  const rows = kept.rows.filter((row) => where.every(([k, c]) => holds(fieldOf(row, k), c)));
  if ("aggregate" in e) {
    if (e.aggregate === "count") return { value: rows.length };
    if (e.aggregate === "exists") return { value: rows.length > 0 };
    // An empty answer sums to 0. A matching row whose field was never read (the query did not select it) refuses the
    // assertion: it is not evidence of 0. A field read and empty (null) is no value: skipped; when every matching row
    // is null there is nothing to add up and the sum is null, never 0 (review, 2026-12-04).
    const f = e.aggregate.slice("sum:".length);
    let sum = 0;
    let numbers = 0;
    const sumUnread = unread(rows, [f], "a matching row");
    if (sumUnread) return sumUnread;
    for (const row of rows) {
      const n = fieldOf(row, f);
      if (n === null) continue;
      if (typeof n !== "number") return { missing: `${f} of a matching row of "${e.query}" is not a number` };
      sum += n;
      numbers++;
    }
    return { value: rows.length && !numbers ? null : sum };
  }
  const say = `${where.map(([k, c]) => `${k} ${"notNull" in c ? "is not null" : "in" in c ? `in ${JSON.stringify(c.in)}` : `= ${JSON.stringify(c.eq)}`}`).join(", ") || "no condition"}`;
  if (rows.length === 0 && "ifNone" in e && e.ifNone === null) return { value: null };
  if (rows.length !== 1) return { missing: `"${e.query}" has ${rows.length} rows where ${say}; the evidence needs exactly one` };
  const fieldUnread = unread(rows, [e.field], "a row");
  if (fieldUnread) return fieldUnread;
  const value = fieldOf(rows[0]!, e.field);
  if (e.as === undefined) return { value };
  // Compared by its data type: the plan may name it (`plan:@.compareAs`), or the assertion says it.
  const as = resolved(e.as, ctx.plan);
  if ("missing" in as) return as;
  if (!COMPARE_AS.includes(as.value as CompareAs)) return { missing: `"as" gives ${JSON.stringify(as.value)}, not number or text` };
  return { value: typedValue(value, as.value as CompareAs) };
}

/** A field never read: its key is absent from the row (the query did not select it). Not a value. */
const NOT_READ: unique symbol = Symbol("not read");

/**
 * A field of a row by its path ("UnitPrice", "Product2.ProductCode"): its value, null when it or a relationship on the
 * way was read and is empty (`Product2: null`), or `NOT_READ` when a key on the way is absent or undefined.
 */
function fieldOf(row: unknown, path: string): unknown {
  let v: unknown = row;
  for (const k of path.split(".").filter(Boolean)) {
    if (v === null) return null;
    // A child query's records by index (`QuoteLineItems.records.0.UnitPrice`): an index past the end is not read.
    if (Array.isArray(v)) {
      if (!/^\d+$/.test(k) || Number(k) >= v.length || v[Number(k)] === undefined) return NOT_READ;
      v = v[Number(k)];
      continue;
    }
    if (!isObject(v) || !(k in v) || v[k] === undefined) return NOT_READ;
    v = v[k];
  }
  return v;
}

/** Why one assertion is not satisfied in this run, or null when it is. Assumes it applies. */
export function unsatisfied(a: RequiredAssertion, ctx: RequiredContext): string | null {
  const id = `required check ${identityOf(a)}`;
  const mine = ctx.rows.filter((r) => r.ac === a.ac && sameText(r.field, a.check) && (a.group === undefined || sameText(r.group, a.group, true)));
  if (!mine.length) return `${id} was omitted`;
  if (mine.length > 1) return `${id} was made ${mine.length} times; it must be one row`;
  const row = mine[0]!;
  if (row.missing || (row.status !== "PASS" && row.status !== "FAIL")) return `${id} was INFO, not judged`;
  const exp = resolved(a.expected, ctx.plan);
  if ("missing" in exp) return `${id} was not judged against its expectation: ${exp.missing}`;
  if (isFrom(a.expected) && row.from !== undefined && row.from !== a.expected.from) return `${id} was given another expectation (from ${row.from}, not ${a.expected.from})`;
  if (!isDeepStrictEqual(row.expected, exp.value)) return `${id} was given another expectation (${JSON.stringify(row.expected)}, not ${JSON.stringify(exp.value)})`;
  const ev = fromEvidence(a.evidence, ctx);
  if ("missing" in ev) return `${id} was not what its evidence holds: ${ev.missing}`;
  if (!isDeepStrictEqual(row.actual, ev.value)) return `${id} was not what its evidence holds (${JSON.stringify(row.actual)} judged, ${JSON.stringify(ev.value)} in the evidence)`;
  // The kit's own comparison decides the status a required check must carry: equality of the expectation and the
  // evidence. A status forced by the caller (`run.check`'s `ok`) that disagrees does not satisfy it (review,
  // 2026-12-04); `ok` stays free for checks that are not required.
  const kit = isDeepStrictEqual(exp.value, ev.value) ? "PASS" : "FAIL";
  if (row.status !== kit) return `${id} was ${row.status}, but its expectation against its evidence gives ${kit} (a status set by the script, not by the comparison)`;
  return null;
}

/**
 * Why a run is not a result by its required assertions, or null when every one that applies is satisfied. A run with
 * inputs to which none applies is not a result either ("no required assertions for <class> on the <door> door").
 */
export function judgeRequired(required: readonly RequiredAssertion[] | undefined, ctx: RequiredContext): string | null {
  if (!required?.length) return null;
  let any = false;
  // Every concrete identity once per run: two assertions (or two members of one template) asking for the same row
  // could be satisfied by one row judged for only one of them.
  const asked = new Map<string, string>();
  for (const a of required) {
    const ap = applies(a, ctx);
    if (ap === false) continue;
    if (ap !== true) return `required check ${identityOf(a)} could not be placed: ${ap.unknown}`;
    const list = instancesOf(a, ctx);
    if (!Array.isArray(list)) return `required check ${identityOf(a)} (for each ${a.each}) could not be placed: ${list.missing}`;
    for (const one of list) {
      const key = `${one.ac}|${stableText(one.check)}|${one.group === undefined ? "" : stableText(one.group, { quoted: true })}`;
      if (asked.has(key)) return `required check ${identityOf(one)} is asked twice of this run (${asked.get(key)} and ${a.each ? `each ${a.each}` : "a fixed assertion"}): its members are not told apart`;
      asked.set(key, a.each ? `each ${a.each}` : "a fixed assertion");
      any = true;
      const why = unsatisfied(one, ctx);
      if (why) return why;
    }
  }
  if (!any && ctx.hasInputs) return `no required assertions for ${ctx.inputClass ?? "this input class"} on the ${ctx.door ?? "?"} door`;
  return null;
}

/** The stopped run's error for a run that is not a result: the words of §11.4b. */
export const notAResult = (why: string): string => `NOT A RESULT: ${why}`;
