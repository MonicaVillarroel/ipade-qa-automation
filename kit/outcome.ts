// What the org is expected to do with a planned product (2026-12-04, after the walks of a quote scenario), in one
// place for the plan (kit/plan.ts), the ends and stage checks (kit/observe.ts, kit/stage-checks.ts) and the required
// assertions' roles (kit/required.ts). No imports: kit/required.ts is under every test, and this keeps the capture's
// reader out of what it stands on.
//
//   - `line`: the org takes it as a line;
//   - `notOffered`: the catalog does not offer it (a product disqualification in force: Browse Catalogs answers "No
//     results found"; nothing is pressed, no message, no line). The catalog browser is the screen's;
//   - `refused`: offered, and the line is refused by the client's rule (a closed product that is not disqualified).

export type ProductOutcome = "line" | "notOffered" | "refused";

/** The facts of a planned product the outcome is read from; a plan written before `outcome` existed has only the two. */
export interface OutcomeFacts {
  expectRefusal?: unknown;
  disqualified?: { value: boolean } | null;
  outcome?: { value: ProductOutcome; source?: string } | null;
}

/** The outcome by the plan's two facts: disqualified → not offered; closed → refused by the rule; else a line. */
export function outcomeFrom(disqualified: boolean, closed: boolean): ProductOutcome {
  return disqualified ? "notOffered" : closed ? "refused" : "line";
}

/**
 * What the org is expected to do with a planned product on the door its `lines` stage took. "Not offered" is the
 * catalog browser's: through the API (or a stage set up through it) the product is not filtered, so a closed product
 * is refused by the rule there and an open one is taken.
 */
export function outcomeOf(p: OutcomeFacts, linesDoor?: string | null): ProductOutcome {
  const o = p.outcome?.value ?? outcomeFrom(!!p.disqualified?.value, !!p.expectRefusal);
  if (o === "notOffered" && (linesDoor === "api" || linesDoor === "setup")) return p.expectRefusal ? "refused" : "line";
  return o;
}

/** The planned products the org is expected to take as lines (on that door). */
export const soldProducts = <P extends OutcomeFacts>(products: readonly P[], linesDoor?: string | null): P[] => products.filter((p) => outcomeOf(p, linesDoor) === "line");
