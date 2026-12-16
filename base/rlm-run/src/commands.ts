// ══════════════════════════════════════════════════════════
// ── Run commands — ONE meaning for every door ──────────────
// ══════════════════════════════════════════════════════════
//
// A run is asked for from three places: a CLI's argv, an HTTP body, and the browser that builds that
// body. Each used to read its own input its own way, and the differences were not cosmetic — measured
// when this module was written:
//
//   · the UI door named the quote's address `address`, the API door `quoteAddress`;
//   · the UI door refused a non-integer quantity, the API door passed it through to the run;
//   · the API form sent `locationsFile` and the UI form sent `product.code/name/search` — fields no route
//     read, so a control looked like configuring a run and configured nothing;
//   · the browser handed over `npm run bulk -- … --book <id>` for a sweep in a chosen price book, and the
//     CLI refused `--book` as an unknown flag;
//   · every HTTP route took its body as `as XRequestBody`, which TypeScript does not check at run time.
//
// So the doors no longer interpret. Each one turns its input into the CANONICAL shape below (a CLI maps
// its flags onto it; HTTP and the browser send it as is), and ONE normalizer per kind decides: types,
// ranges, mutually exclusive fields, defaults. An unknown field is an error naming the field, because a
// field nobody reads is exactly how a control comes to configure nothing. Every refusal is returned
// before a run is registered, so a refused request never shows up as a run that started.
//
// Pure: no I/O, no org. Whether a scenario NAME exists, whether a persona can log in, whether an Id is a
// price book entry — those are answered where the org and the engagement are, after this.

/** A normalizer's answer: the command, or every reason it was refused (all of them, not the first). */
export type CommandResult<T> = { ok: true; command: T } | { ok: false; errors: string[] };

/** Which products a single run prices. Exactly one of these, decided here. */
export type ProductChoice =
  /** Nothing chosen — the scenario's own product rule decides. */
  | { kind: "scenario" }
  /** `N` products by role on one quote, priced in one call (the CLI's `--products N`). */
  | { kind: "byRole"; count: number }
  /** One price book entry, with its quantity when one was asked for. */
  | { kind: "one"; pricebookEntryId: string; quantity?: number }
  /** A hand-picked set — ids only: a set carries no per-line quantity. */
  | { kind: "set"; pricebookEntryIds: string[] };

/** A single quote run, API or UI, normalized. */
export interface RunCommand {
  door: "API" | "UI";
  /** The persona to act as. Absent → the org's own logged-in account. */
  persona?: string;
  /** A scenario NAME. Absent → each door's stated rule for an unnamed scenario. */
  scenario?: string;
  product: ProductChoice;
  quoteAddress?: Record<string, string>;
  /** Present-and-empty is "zero sites", a different instruction from absent ("the scenario decides"). */
  sites?: Array<Record<string, string>>;
  attributeValues?: Record<string, string>;
  only?: string[];
  skip?: string[];
  /** Records stay in the org. Defaults OFF: cleanup runs unless asked not to, because this writes to an org a client is shown. */
  keep: boolean;
  dryRun: boolean;
  /** UI door only. */
  ui?: {
    /** A visible browser. */
    headed: boolean;
    /** Values a UI step reads by name (`stage`, an existing Account) — merged into the scenario first. */
    uiOptions?: Record<string, unknown>;
  };
}

// ── shape checks — each records its own error and returns undefined on a bad value ──

type Errors = string[];
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function str(raw: Record<string, unknown>, key: string, errors: Errors): string | undefined {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") {
    errors.push(`"${key}" must be a string, not ${JSON.stringify(v)}`);
    return undefined;
  }
  // An empty string is "not given" — a cleared form field, never a name or a value.
  return v.trim() === "" ? undefined : v;
}

function bool(raw: Record<string, unknown>, key: string, errors: Errors): boolean | undefined {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  // Strictly a boolean: `Boolean("false")` is true, which is how a string forced a baseline replace once.
  if (typeof v !== "boolean") {
    errors.push(`"${key}" must be true or false, not ${JSON.stringify(v)}`);
    return undefined;
  }
  return v;
}

function positiveInt(raw: Record<string, unknown>, key: string, errors: Errors): number | undefined {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) {
    errors.push(`"${key}" must be a positive whole number, not ${JSON.stringify(v)}`);
    return undefined;
  }
  return v;
}

function stringList(raw: Record<string, unknown>, key: string, errors: Errors): string[] | undefined {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x.trim() === "")) {
    errors.push(`"${key}" must be a list of non-empty strings, not ${JSON.stringify(v)}`);
    return undefined;
  }
  return v.length ? (v as string[]) : undefined;
}

function stringRecord(value: unknown, label: string, errors: Errors): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value) || Object.values(value).some((x) => typeof x !== "string")) {
    errors.push(`${label} must be an object of string values, not ${JSON.stringify(value)}`);
    return undefined;
  }
  return value as Record<string, string>;
}

function rows(raw: Record<string, unknown>, key: string, errors: Errors): Array<Record<string, string>> | undefined {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) {
    errors.push(`"${key}" must be a list of rows, not ${JSON.stringify(v)}`);
    return undefined;
  }
  const out: Array<Record<string, string>> = [];
  v.forEach((row, i) => {
    const r = stringRecord(row, `"${key}[${i}]"`, errors);
    if (r) out.push(r);
  });
  return out;
}

/** "an API" / "a UI" — the door as an error message names it. */
const doorPhrase = (door: "API" | "UI"): string => (door === "API" ? "an API" : "a UI");

function unknownFields(raw: Record<string, unknown>, allowed: readonly string[], errors: Errors, what: string): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      errors.push(`unknown field "${key}" in ${what} — nothing reads it, so it would configure nothing`);
    }
  }
}

// ── the single run ──

const RUN_FIELDS = [
  "persona",
  "scenario",
  "lines",
  "productCount",
  "quoteAddress",
  "sites",
  "attributeValues",
  "steps",
  "skip",
  "cleanup",
  "dryRun",
] as const;
// `partOfSweep` was a third, sent by the browser's own UI Bulk loop so each unit would not mint a Test Run #.
// The loop is the server's now (`runBulkSweep` with a browser executor), and a sweep's units never pass
// through a door — so the field is gone, and a stale page that still sends it is refused by name.
const UI_RUN_FIELDS = ["watch", "uiOptions"] as const;

/**
 * The canonical run request, as an HTTP body or as a CLI's flags mapped onto it:
 *
 * ```
 * { persona?, scenario?, lines?: [{ pricebookEntryId, quantity? }], productCount?,
 *   quoteAddress?, sites?, attributeValues?, steps?, skip?, cleanup?, dryRun?,
 *   watch?, uiOptions? }        ← the last two on the UI door only
 * ```
 */
export function normalizeRunCommand(raw: unknown, door: "API" | "UI"): CommandResult<RunCommand> {
  if (!isPlainObject(raw)) return { ok: false, errors: [`a run request must be a JSON object, not ${JSON.stringify(raw)}`] };
  const errors: Errors = [];
  unknownFields(raw, door === "UI" ? [...RUN_FIELDS, ...UI_RUN_FIELDS] : RUN_FIELDS, errors, `${doorPhrase(door)} run request`);

  const product = productChoiceOf(raw, errors);
  const persona = str(raw, "persona", errors);
  const scenario = str(raw, "scenario", errors);
  const quoteAddress = stringRecord(raw["quoteAddress"], `"quoteAddress"`, errors);
  const sites = rows(raw, "sites", errors);
  const attributeValues = stringRecord(raw["attributeValues"], `"attributeValues"`, errors);
  const only = stringList(raw, "steps", errors);
  const skip = stringList(raw, "skip", errors);
  const cleanup = bool(raw, "cleanup", errors);
  const dryRun = bool(raw, "dryRun", errors);

  const ui = door === "UI" ? uiFieldsOf(raw, errors) : undefined;

  if (errors.length || !product) return { ok: false, errors };
  return {
    ok: true,
    command: {
      door,
      product,
      // Cleanup defaults ON: only an explicit `false` keeps records.
      keep: cleanup === false,
      dryRun: dryRun ?? false,
      ...(persona ? { persona } : {}),
      ...(scenario ? { scenario } : {}),
      ...(quoteAddress ? { quoteAddress } : {}),
      ...(sites ? { sites } : {}),
      ...(attributeValues && Object.keys(attributeValues).length ? { attributeValues } : {}),
      ...(only ? { only } : {}),
      ...(skip ? { skip } : {}),
      ...(ui ? { ui } : {}),
    },
  };
}

/** The UI door's own fields — one reading for the single run and the sweep. */
function uiFieldsOf(raw: Record<string, unknown>, errors: Errors): NonNullable<RunCommand["ui"]> {
  const headed = bool(raw, "watch", errors);
  const uiOptions = raw["uiOptions"];
  if (uiOptions !== undefined && uiOptions !== null && !isPlainObject(uiOptions)) {
    errors.push(`"uiOptions" must be an object, not ${JSON.stringify(uiOptions)}`);
  }
  return {
    headed: headed ?? false,
    ...(isPlainObject(uiOptions) && Object.keys(uiOptions).length ? { uiOptions } : {}),
  };
}

/**
 * `lines` and `productCount` → one `ProductChoice`.
 *
 * One line keeps its quantity; several become a hand-picked set, which carries ids only — a set that tries
 * to carry a per-line quantity is REFUSED rather than stripped, because dropping it would run something
 * other than what was asked and report it under what was asked. A width by role and a hand-picked set
 * select different products, so both at once is refused rather than reconciled.
 */
function productChoiceOf(raw: Record<string, unknown>, errors: Errors): ProductChoice | undefined {
  const count = positiveInt(raw, "productCount", errors);
  const linesRaw = raw["lines"];
  if (linesRaw !== undefined && linesRaw !== null && !Array.isArray(linesRaw)) {
    errors.push(`"lines" must be a list of { pricebookEntryId, quantity? }, not ${JSON.stringify(linesRaw)}`);
    return undefined;
  }
  const lines: Array<{ pricebookEntryId: string; quantity?: number }> = [];
  ((linesRaw as unknown[] | undefined) ?? []).forEach((line, i) => {
    if (!isPlainObject(line)) {
      errors.push(`"lines[${i}]" must be { pricebookEntryId, quantity? }, not ${JSON.stringify(line)}`);
      return;
    }
    unknownFields(line, ["pricebookEntryId", "quantity"], errors, `"lines[${i}]"`);
    const id = str(line, "pricebookEntryId", errors);
    const quantity = positiveInt(line, "quantity", errors);
    if (!id) {
      errors.push(`"lines[${i}]" names no pricebookEntryId`);
      return;
    }
    lines.push({ pricebookEntryId: id, ...(quantity !== undefined ? { quantity } : {}) });
  });

  if (count !== undefined && lines.length) {
    errors.push(
      `"lines" and "productCount" select different products — a hand-picked set and a width by role; send one`,
    );
    return undefined;
  }
  if (count !== undefined) return { kind: "byRole", count };
  if (!lines.length) return { kind: "scenario" };
  if (lines.length === 1) {
    const one = lines[0]!;
    return { kind: "one", pricebookEntryId: one.pricebookEntryId, ...(one.quantity !== undefined ? { quantity: one.quantity } : {}) };
  }
  const quantified = lines.filter((l) => (l.quantity ?? 1) !== 1);
  if (quantified.length) {
    errors.push(
      `a hand-picked set of ${lines.length} lines cannot carry a per-line quantity — ${quantified.length} of ` +
        `them do. Quantity applies to a single-product run; for a set, send each line once.`,
    );
    return undefined;
  }
  return { kind: "set", pricebookEntryIds: [...new Set(lines.map((l) => l.pricebookEntryId))] };
}

/**
 * The command as `runQuoteFlow` arguments — the ONE mapping, so no door re-derives "which product field",
 * "is an empty sites list zero sites" or "does an omitted cleanup mean keep".
 */
export function runArgsOf(command: RunCommand): {
  pricebookEntryId?: string;
  quantity?: number;
  pricebookEntryIds?: string[];
  productCount?: number;
  quoteAddress?: Record<string, string>;
  sites?: Array<Record<string, string>>;
  attributeValues?: Record<string, string>;
  only?: string[];
  skip?: string[];
  keep: boolean;
  dryRun: boolean;
  uiOptions?: Record<string, unknown>;
} {
  const p = command.product;
  return {
    ...(p.kind === "one"
      ? { pricebookEntryId: p.pricebookEntryId, ...(p.quantity !== undefined ? { quantity: p.quantity } : {}) }
      : p.kind === "set"
        ? { pricebookEntryIds: p.pricebookEntryIds }
        : p.kind === "byRole"
          ? { productCount: p.count }
          : {}),
    ...(command.quoteAddress ? { quoteAddress: command.quoteAddress } : {}),
    ...(command.sites ? { sites: command.sites } : {}),
    ...(command.attributeValues ? { attributeValues: command.attributeValues } : {}),
    ...(command.only ? { only: command.only } : {}),
    ...(command.skip ? { skip: command.skip } : {}),
    ...(command.ui?.uiOptions ? { uiOptions: command.ui.uiOptions } : {}),
    keep: command.keep,
    dryRun: command.dryRun,
  };
}

// ── the sweep, on either door ──

/** Revenue kinds a sweep may be narrowed to. */
export const SWEEP_KINDS = ["recurring", "one-time", "any"] as const;

/** A pricing sweep, normalized. */
export interface BulkCommand {
  /** Which executor prices each unit — the API, or a real browser per quote. */
  door: "API" | "UI";
  persona?: string;
  scenario?: string;
  /** A width by role, or a hand-picked set (optionally grouped onto shared quotes). */
  selection:
    | { kind: "width"; products: number }
    | { kind: "picked"; pbeIds: string[]; groups?: Record<string, string>; attributeValues?: Record<string, string> };
  revenueKind?: (typeof SWEEP_KINDS)[number];
  /** Products per batch, as asked — a door may clamp it to its own cap and says so. */
  batch?: number;
  /** A named address pool file. */
  addresses?: string;
  sites?: Array<Record<string, string>>;
  pricebookId?: string;
  /** Freeze the swept prices as this priced baseline label when the sweep ends — always as a CANDIDATE. */
  freezeAs?: string;
  /** Compare the sweep with this priced baseline when it ends (before any `freezeAs`). */
  compareWith?: string;
  keep: boolean;
  /** UI door only — the same two fields a single UI run takes, applied to every unit's browser. */
  ui?: NonNullable<RunCommand["ui"]>;
}

const BULK_FIELDS = [
  "persona",
  "scenario",
  "products",
  "pbeIds",
  "groups",
  "attributeValues",
  "kind",
  "batch",
  "addresses",
  "sites",
  "pricebookId",
  "freezeAs",
  "compareWith",
  "cleanup",
] as const;

/**
 * The canonical sweep request:
 *
 * ```
 * { persona?, scenario?, products? | pbeIds?, groups?, attributeValues?, kind?, batch?, addresses?,
 *   sites?, pricebookId?, freezeAs?, compareWith?, cleanup?,
 *   watch?, uiOptions? }        ← the last two on the UI door only, as for a single UI run
 * ```
 *
 * A width and a pick select different products, so both at once is refused — the CLI always refused it and
 * the HTTP door let the pick win silently; one rule now, the stricter one (no browser control sends both).
 * Neither is refused too: a sweep's set is its cost and its coverage, so it is never guessed.
 */
export function normalizeBulkCommand(raw: unknown, door: "API" | "UI" = "API"): CommandResult<BulkCommand> {
  if (!isPlainObject(raw)) return { ok: false, errors: [`a sweep request must be a JSON object, not ${JSON.stringify(raw)}`] };
  const errors: Errors = [];
  unknownFields(raw, door === "UI" ? [...BULK_FIELDS, ...UI_RUN_FIELDS] : BULK_FIELDS, errors, `${doorPhrase(door)} sweep request`);
  const ui = door === "UI" ? uiFieldsOf(raw, errors) : undefined;

  const width = positiveInt(raw, "products", errors);
  const listed = stringList(raw, "pbeIds", errors);
  const pbeIds = [...new Set(listed ?? [])];
  const groups = stringRecord(raw["groups"], `"groups"`, errors);
  const attributeValues = stringRecord(raw["attributeValues"], `"attributeValues"`, errors);
  const kindRaw = str(raw, "kind", errors);
  if (kindRaw !== undefined && !(SWEEP_KINDS as readonly string[]).includes(kindRaw)) {
    errors.push(`"kind" must be one of ${SWEEP_KINDS.join(", ")}, not ${JSON.stringify(kindRaw)}`);
  }
  const batch = positiveInt(raw, "batch", errors);
  const persona = str(raw, "persona", errors);
  const scenario = str(raw, "scenario", errors);
  const addresses = str(raw, "addresses", errors);
  const sites = rows(raw, "sites", errors);
  const pricebookId = str(raw, "pricebookId", errors);
  const freezeAs = str(raw, "freezeAs", errors);
  const compareWith = str(raw, "compareWith", errors);
  const cleanup = bool(raw, "cleanup", errors);
  // A baseline label is kebab-case (DATA-LAYOUT §5). Refused HERE, before the sweep: the freeze refuses it too,
  // but only after every quote of the sweep was created, priced and deleted.
  for (const [field, label] of [["freezeAs", freezeAs], ["compareWith", compareWith]] as const) {
    if (label && !/^[a-z0-9][a-z0-9-]*$/.test(label)) {
      errors.push(`"${field}" must be a kebab-case label (lowercase letters, digits, hyphens), not ${JSON.stringify(label)}`);
    }
  }

  if (!pbeIds.length && width === undefined && !errors.some((e) => e.startsWith(`"products"`))) {
    errors.push(
      "pick at least one product, or state a width — a sweep's set is its cost and its coverage, so it is never guessed",
    );
  }
  if (pbeIds.length && width !== undefined) {
    errors.push(`"products" (${width}) and "pbeIds" (${pbeIds.length} entries) select different products — send one`);
  }
  // Grouping and attribute picks name ENTRIES; a width by role has none to name.
  if (!pbeIds.length && groups && Object.keys(groups).length) errors.push(`"groups" applies to a hand-picked set (pbeIds) only`);
  if (!pbeIds.length && attributeValues && Object.keys(attributeValues).length) {
    errors.push(`"attributeValues" applies to a hand-picked set (pbeIds) only`);
  }
  if (errors.length) return { ok: false, errors };

  return {
    ok: true,
    command: {
      door,
      ...(ui ? { ui } : {}),
      selection: pbeIds.length
        ? {
            kind: "picked",
            pbeIds,
            ...(groups && Object.keys(groups).length ? { groups } : {}),
            ...(attributeValues && Object.keys(attributeValues).length ? { attributeValues } : {}),
          }
        : { kind: "width", products: width! },
      keep: cleanup === false,
      ...(persona ? { persona } : {}),
      ...(scenario ? { scenario } : {}),
      ...(kindRaw ? { revenueKind: kindRaw as BulkCommand["revenueKind"] & string } : {}),
      ...(batch !== undefined ? { batch } : {}),
      ...(addresses ? { addresses } : {}),
      ...(sites ? { sites } : {}),
      ...(pricebookId ? { pricebookId } : {}),
      ...(freezeAs ? { freezeAs } : {}),
      ...(compareWith ? { compareWith } : {}),
    },
  };
}
