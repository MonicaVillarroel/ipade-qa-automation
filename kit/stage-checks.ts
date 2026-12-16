// The checks of a run that takes inputs, as pure functions of the plan and the observations (docs/REDESIGN.md §11.2,
// §11.2b, step B1.4, 2026-12-04). The same for both doors: what differs by door is only whether a criterion can be
// judged on the door a stage actually took.
//
// Coverage (§11.2b): a criterion names the facts it needs (`needs: ["quote.priceBook"]`) and may say which door can
// check it (`checkedBy`, absent = any). It is tested only when every stage that makes those facts ran on a door that
// can, and was not `setup`. Otherwise its rows are not judged and it gets one "not run" row: INFO, "not tested on
// the API door" (rule 14: no fourth status; `notRun` makes the criterion INFO, never PASS).
//
// Absence acquired is evidence (§11.0a): an expected line not there, a book that is null, are judged and can FAIL.
// A value never acquired never reaches here: the reader threw and the run stopped (kit/observe.ts).
//
// Every judged row compares its expectation and its value by equality, in one vocabulary the required assertions can
// also extract from the kept evidence (2026-12-04, after the first universal scenario): `equals` (a field of one row),
// `count` (how many lines match), `exists` (whether a record was read back). So any of them can be a required
// assertion (kit/required.ts). The one exception is said where it is made: the org's refusal message, matched by
// "contains" (`ok`), which no required assertion can take.
//
// Each row says the stage whose step shows it (`stage`), and `stageChecks(..., { stage })` gives only those rows, so
// a script puts each row in the step that shows it without re-sorting them.

import { endsReached, latest, STAGES, type EndRules, type Observation, type Stage } from "./observe";
import { typedValue } from "./compare-as";
import { outcomeOf, soldProducts, type ProductOutcome } from "./outcome";
import type { Plan } from "./plan";
import type { Run } from "./run";

export type CheckedBy = "any" | "ui" | "api";
/** The door each stage took. A run's own `run.inputs.door` fits as it is (its keys are the declaration's stages). */
export type StageDoorOf = Readonly<Partial<Record<string, "ui" | "api" | "setup">>>;

/** An acceptance criterion as the stage checks see it. */
export interface CriterionSpec {
  ac: string;
  checkedBy?: CheckedBy;
  /**
   * The facts it needs, as "<part>.<field>" ("lines.unitPrice", "quote.priceBook", "shown.<name>",
   * "offered.<code>"); "<part>" alone takes every field of it.
   */
  needs: string[];
}

/**
 * How a judged row's value was made, in the vocabulary of the required assertions' evidence: a field of one row
 * (`equals`), a number of matching rows (`count`), whether a record was read (`exists`); `contains` only for the
 * refusal message (`ok`, never requirable).
 */
export type Measure = "equals" | "count" | "exists" | "contains";

export type CheckRow =
  | { kind: "check"; name: string; group: string; fact: string; stage: Stage; measure: Measure; expected: unknown; actual: unknown; source: string; ok?: boolean; ac?: string }
  | { kind: "notRun"; name: string; group: string; stage: Stage; why: string; fact?: string; ac?: string };

/** The stage that makes a fact: its part; `offered` is the lines stage's; `shown` whichever stage the page was read in. */
const PART_STAGE: Record<string, Stage> = { customer: "customer", quote: "quote", lines: "lines", price: "price", offered: "lines" };
const partOf = (fact: string): string => fact.split(".")[0]!;
const DOOR_WORD = { ui: "screen", api: "API" } as const;

/** A run's end as a stage of the observation, or a refusal naming the stages. */
export function asStage(end: string): Stage {
  if (!(STAGES as readonly string[]).includes(end)) throw new Error(`"${end}" is not a stage the observation knows (${STAGES.join(", ")})`);
  return end as Stage;
}

/**
 * Whether a criterion can be judged on this run: every fact it needs is made by a stage the run reached in its door
 * map, on a door the criterion allows, and not set up. `shown` facts need the screen door wherever they were read;
 * `offered` facts need the lines stage on the screen door (the catalog browser is the screen's).
 */
export function coverage(c: CriterionSpec, door: StageDoorOf): { tested: true } | { tested: false; why: string } {
  for (const fact of c.needs) {
    const part = partOf(fact);
    if (part === "shown") {
      const doors = Object.values(door);
      if (!doors.includes("ui")) return { tested: false, why: `not tested on the ${DOOR_WORD.api} door: "${fact}" is what the page shows, read on the screen door only` };
      continue;
    }
    const stage = PART_STAGE[part];
    if (!stage) return { tested: false, why: `"${fact}" is not a fact of any stage` };
    const d = door[stage];
    if (!d) return { tested: false, why: `the run ends before stage ${stage}, which makes "${fact}"` };
    if (d === "setup") return { tested: false, why: `stage ${stage} was set up through the API on this run, so "${fact}" is not tested` };
    if (part === "offered" && d !== "ui") return { tested: false, why: `not tested on the ${DOOR_WORD[d]} door: "${fact}" is what the catalog browser offers, on the screen door only` };
    const by = c.checkedBy ?? "any";
    if (by !== "any" && by !== d) return { tested: false, why: `not tested on the ${DOOR_WORD[d]} door: the criterion is checked on the ${DOOR_WORD[by]} door only` };
  }
  return { tested: true };
}

const covers = (c: CriterionSpec, fact: string): boolean => c.needs.some((n) => n === fact || (!n.includes(".") && partOf(fact) === n));

/** The end the run is expected to reach: its own end, or `quote` when no product is expected to become a line. */
export function expectedEnd(plan: Pick<Plan, "products">, end: string, linesDoor?: string | null): Stage {
  const e = asStage(end);
  return plan.products.every((p) => outcomeOf(p, linesDoor) !== "line") && STAGES.indexOf(e) > STAGES.indexOf("quote") ? "quote" : e;
}

export interface StageChecksContext {
  /** The door each stage took: `run.inputs.door` as it is. */
  door: StageDoorOf;
  /** The run's end: `run.inputs.end` as it is (a stage of the observation, else refused). */
  end: string;
  endRules: EndRules;
  criteria?: CriterionSpec[];
  /**
   * Only the rows of this stage (or these stages): those its step shows. The end row is the stage of the run's end;
   * a criterion's "not judged" row is the stage of the first fact it needs. Absent: every row, as before.
   */
  stage?: Stage | readonly Stage[];
}

/**
 * The rows of a run: per stage reached, the plan's expectations against the latest observation; the end the run
 * reached against the end expected; then, per criterion, its rows, or one "not run" row when this run cannot judge
 * it. Pure. With `stage`, only that stage's rows (call it once per stage, after the stage's observation).
 */
export function stageChecks(plan: Plan, obs: readonly Observation[], ctx: StageChecksContext): CheckRow[] {
  const end = asStage(ctx.end);
  const linesDoor = ctx.door["lines"] ?? null;
  const rows: CheckRow[] = [];
  const add = (stage: Stage, group: string, name: string, fact: string, measure: Measure, expected: unknown, actual: unknown, source: string, ok?: boolean): void => {
    rows.push({ kind: "check", name, group, fact, stage, measure, expected, actual, source, ...(ok !== undefined ? { ok } : {}) });
  };
  const notRun = (stage: Stage, group: string, name: string, fact: string, why: string): void => void rows.push({ kind: "notRun", name, group, stage, fact, why });
  const capture = plan.capture.source;
  const ends = endsReached(plan, obs, ctx.endRules, linesDoor);
  const want = expectedEnd(plan, end, linesDoor);
  add(end, "Ends", "the run reached its end", "end", "equals", want, ends.reached ?? "none", `the plan: end ${end}${want !== end ? ", no product expected to become a line" : ""}`);

  const c = latest(obs, "customer");
  if (c) {
    add("customer", "Customer", "an Account was made", "customer.accountId", "exists", true, c.accountId !== null, "the scenario: the run's Account, read back by its Id");
    add("customer", "Customer", "the customer's country", "customer.country", "equals", plan.country, c.country, "the run's inputs");
  }
  const q = latest(obs, "quote");
  if (q) {
    add("quote", "Quote", "the quote's currency", "quote.currency", "equals", plan.currency, q.currency, plan.priceBook.source);
    add("quote", "Quote", "the quote's price book", "quote.priceBook", "equals", plan.priceBook.value, q.priceBook, plan.priceBook.source);
  }
  const lines = latest(obs, "lines");
  const price = latest(obs, "price");
  const offered = latest(obs, "offered");
  if (lines) {
    for (const p of plan.products) {
      const outcome: ProductOutcome = outcomeOf(p, linesDoor);
      const ofProduct = lines.filter((l) => l.code === p.code);
      if (outcome !== "line") {
        const source = outcome === "notOffered" ? p.outcome?.source ?? `a product disqualification in force (${p.disqualified.source})` : (p.expectRefusal?.source ?? p.outcome?.source ?? capture);
        add("lines", "Lines", `${p.code}: no line on the quote`, "lines.code", "count", 0, ofProduct.length, source);
        if (outcome === "notOffered") {
          const fact = `offered.${p.code}`;
          if (offered && p.code in offered) add("lines", "Lines", `${p.code}: offered in the catalog`, fact, "equals", false, offered[p.code], source);
          else notRun("lines", "Lines", `${p.code}: offered in the catalog`, fact, `whether the catalog offered ${p.code} was not recorded at the lines stage (observation.offered)`);
        } else if (price && p.expectRefusal) {
          // The one row matched by "contains": the org's message is longer than the rule's words. Not requirable.
          add("lines", "Lines", `${p.code}: the org's refusal`, "price.refused", "contains", p.expectRefusal.value.message, price.refused, p.expectRefusal.source, !!price.refused && price.refused.toLowerCase().includes(p.expectRefusal.value.message.toLowerCase()));
        }
        continue;
      }
      // The product's root line. When it is not there, every row of it is still made, with what was acquired: no
      // value (null). A missing line is the org's FAIL in each of them, never a row left out (which a required
      // assertion would read as "omitted", making a real defect "not a result").
      const roots = ofProduct.filter((l) => l.parentCode === null);
      const line = roots[0];
      add("lines", "Lines", `${p.code}: a line on the quote`, "lines.code", "count", 1, roots.length, "the run's inputs");
      add("lines", "Lines", `${p.code}: quantity`, "lines.quantity", "equals", p.quantity, line?.quantity ?? null, "the run's inputs");
      if (p.entry.value) {
        add("lines", "Lines", `${p.code}: price-book entry`, "lines.entryId", "equals", p.entry.value.id, line?.entryId ?? null, p.entry.source);
        add("lines", "Lines", `${p.code}: list price`, "lines.listPrice", "equals", p.entry.value.unitPrice, line?.listPrice ?? null, p.entry.source);
        if (p.entry.value.sellingModel !== null) add("lines", "Lines", `${p.code}: selling model`, "lines.sellingModel", "equals", p.entry.value.sellingModel, line?.sellingModel ?? null, p.entry.source);
      } else notRun("lines", "Lines", `${p.code}: price-book entry and list price`, "lines.listPrice", `the plan holds no entry of ${p.code} in ${plan.priceBook.value} (${capture}): there is no expected price to judge`);
      for (const a of p.attributes) {
        // Compared by the attribute's data type (number as number, any other as text); a plan of before has no type.
        const as = a.compareAs ?? "text";
        const held = line?.attributes ? (line.attributes[a.code] ?? null) : null;
        add(
          "lines",
          "Lines",
          `${p.code}: attribute ${a.code}`,
          "lines.attributes",
          "equals",
          a.expected !== undefined ? a.expected : a.value,
          typedValue(held, as),
          `${a.chosen !== null ? "the run's inputs" : `the attribute's default in ${capture}`}; compared as ${as === "number" ? `a number (data type ${a.dataType})` : "text"}`,
        );
      }
      if (p.promotion) {
        const match = p.promotion.match !== undefined ? p.promotion.match : p.promotion.code;
        const by = p.promotion.matchBy ?? "code";
        const name = `${p.code}: promotion ${p.promotion.code} applied`;
        if (match === null) notRun("lines", "Lines", name, "lines.promotions", `the capture holds no ${by} of promotion ${p.promotion.code}, by which a line names it`);
        else
          add("lines", "Lines", name, "lines.promotions", "exists", p.promotion.onProduct, (line?.promotions ?? []).includes(match), `the run's inputs; matched by the promotion's ${by} "${match}"; ${p.promotion.onProduct ? "the promotion lists the product" : "the promotion does not list the product"} in ${capture}`);
      }
      if (p.discountPct !== null) add("lines", "Lines", `${p.code}: discount`, "lines.discountPct", "equals", p.discountPct, line?.discountPct ?? null, "the run's inputs");
      for (const k of p.expectedComponents) {
        const n = lines.filter((l) => l.code === k && l.parentCode === p.code).length;
        add("lines", "Lines", `${p.code}: component ${k} under its root`, "lines.parentCode", "count", 1, n, `the bundle's structure in ${capture}: ${k} is a required or default component of ${p.code}`);
      }
    }
  }
  // The price is judged whenever it was observed on a run that expects lines, also when a line is missing: the end
  // row and the line's own rows FAIL then, and the price rows say what the org priced (2026-12-04; until then they
  // were left out, and a required price check read as "omitted").
  if (price && soldProducts(plan.products, linesDoor).length > 0) {
    const complete = ctx.endRules.pricingComplete;
    if (complete.length === 1) add("price", "Price", "pricing complete", "price.pricingStatus", "equals", complete[0], price.pricingStatus, "the client's end rules");
    else add("price", "Price", "pricing complete", "price.pricingStatus", "contains", complete.join(" or "), price.pricingStatus, "the client's end rules", complete.includes(price.pricingStatus ?? ""));
    const expectedLines = plan.expectedLines ?? (lines ?? []).length;
    add("price", "Price", "every line priced", "lines.unitPrice", "count", expectedLines, (lines ?? []).filter((l) => l.unitPrice !== null).length, "the plan: one line per product taken and per expected component, each with a unit price");
    for (const p of plan.products) {
      if (outcomeOf(p, linesDoor) !== "line") continue;
      const line = (lines ?? []).find((l) => l.code === p.code && l.parentCode === null);
      const plain = !p.promotion && p.discountPct === null && p.entry.value;
      if (plain) add("price", "Price", `${p.code}: unit price`, "lines.unitPrice", "equals", p.entry.value!.unitPrice, line?.unitPrice ?? null, p.entry.source);
      // No expected amount (no entry, or a promotion or discount the plan does not compute): that it has one at all.
      else add("price", "Price", `${p.code}: unit price`, "lines.unitPrice", "exists", true, !!line && line.unitPrice !== null, `the end price: a unit price (${!p.entry.value ? "no entry in the book to expect an amount from" : "a promotion or a discount changes it; the plan does not compute the adjustment"})`);
    }
  }

  // Criteria: each row goes to the first criterion that needs its fact; a criterion this run cannot judge loses its
  // rows and gets one "not run" row instead.
  const criteria = ctx.criteria ?? [];
  const out: CheckRow[] = [];
  const untested = new Map<string, { why: string; stage: Stage }>();
  for (const cr of criteria) {
    const cov = coverage(cr, ctx.door);
    if (!cov.tested) {
      const stages = cr.needs.map((n) => PART_STAGE[partOf(n)]).filter((s): s is Stage => !!s);
      const first = stages.length ? STAGES.find((s) => stages.includes(s))! : end;
      untested.set(cr.ac, { why: cov.why, stage: first });
    }
  }
  for (const r of rows) {
    const fact = r.fact ?? "";
    const cr = criteria.find((x) => fact && covers(x, fact));
    if (cr && untested.has(cr.ac)) continue;
    out.push(cr ? { ...r, ac: cr.ac } : r);
  }
  for (const [ac, u] of untested) out.push({ kind: "notRun", name: `${ac}: not judged on this run`, group: "Not tested on this door", stage: u.stage, why: u.why, ac });
  if (ctx.stage === undefined) return out;
  const only = (typeof ctx.stage === "string" ? [ctx.stage] : ctx.stage).map(asStage);
  return out.filter((r) => only.includes(r.stage));
}

/** Hand the rows to a run: a check is `run.check`, a part not judged is `run.notRun` (INFO; its criterion is INFO). */
export function applyRows(run: Pick<Run, "check" | "notRun">, rows: readonly CheckRow[]): void {
  for (const r of rows) {
    if (r.kind === "notRun") run.notRun(r.name, { why: r.why, group: r.group, ...(r.ac ? { ac: r.ac } : {}) });
    else run.check(r.name, { expected: r.expected, actual: r.actual, source: r.source, group: r.group, ...(r.ok !== undefined ? { ok: r.ok } : {}), ...(r.ac ? { ac: r.ac } : {}) });
  }
}
