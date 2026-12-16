// ══════════════════════════════════════════════════════════
// ── Step 3: locations as QuoteLineItemRecipient rows ───────
// ══════════════════════════════════════════════════════════
//
// "Standard platform" in the reference flow, so Zone A: one recipient per customer site, each
// pointing at the Quote. Measured against the org rather than taken from the document —
// `QuoteLineItemRecipient` requires only `Name` and `QuoteId`, and `RecipientType` is a picklist
// offering `Location | Subscriber | Site`; every recipient that exists on this org is a `Location`.
//
// ── The rows come from the CALLER, and the field names are the platform's ──
//
// The engagement's fixtures are CSV files whose columns already ARE the field names
// (`ServiceStreet`, `ServiceCity`, `ServiceState`, `ServicePostalCode`, `ServiceCountry`) — those
// are standard ARM fields, so naming them here is a platform fact, not a client one. What stays
// out of Zone A is the FILE: which fixture, how many rows, and which addresses are the
// engagement's business. This takes rows.
//
// ── Why the site names are used verbatim ──
//
// Every other record this tool creates is named through `NamingPolicy` so a human can tell test
// data at a glance. A recipient is different: its name is a SITE label ("Example HQ"), the
// address validation matches on the address, and the recipients are children of a Quote that the
// ledger already tracks — so cleanup reaches them by recorded Id regardless of their names.
// Renaming them would make the run less like the thing being tested for no safety gained.
//
// ── The picklist is validated once, not per row ──
//
// A non-restricted picklist accepts an unknown value silently, so a typo in `recipientType` would
// create 100 rows of a type nothing reads. One describe turns that into a named refusal.

import type { CsvRow } from "@rlm/infra";
import type { ChainCheck } from "./quote-chain";
import type { WriteSession } from "./write";

/** Fields this module will send if a row carries them. Standard ARM address fields. */
const ADDRESS_FIELDS = [
  "ServiceStreet",
  "ServiceCity",
  "ServiceState",
  "ServicePostalCode",
  "ServiceCountry",
] as const;

export interface RecipientsInput {
  quoteId: string;
  /** Header-keyed rows — `Name` is required, the address fields optional. */
  rows: readonly CsvRow[];
  /** Picklist value; validated against the org. Default `Location`. */
  recipientType?: string;
  /** Where the rows came from, for the error message when one is unusable. */
  source?: string;
}

export interface RecipientsResult {
  ids: string[];
  names: string[];
  recipientType: string;
}

/** Read the org's own allowed values for a picklist field. */
async function picklistValues(
  session: WriteSession,
  sobject: string,
  field: string,
): Promise<string[]> {
  const fields = await session.describe(sobject);
  const f = fields.find((x) => x.name === field);
  return f?.picklistValues ?? [];
}

/**
 * Create one recipient per row, in file order. Each id is appended to the ledger as it returns,
 * so a failure part-way through leaves exactly what was made — deletable, and in an order that
 * puts these children before the Quote they hang off.
 *
 * ── One record per site, and one request per record ──
 *
 * In the UI this step is a file upload; on the platform that file becomes N
 * `QuoteLineItemRecipient` rows, which is what the org's existing recipients look like (checked
 * before writing this: three rows on one quote, all `RecipientType = Location`). So N sites is N
 * records — a 3-site fixture leaves 3 recipients plus the 3 parents from steps 1–2.
 *
 * Sequential, and PACED, because writes into a shared org are throttled (hard rule #8). That is
 * right at 3 or 10 sites and wrong at 100: 100 creates is 100 round trips plus ~2.5 minutes of
 * deliberate sleeping. The fixtures go up to 100, so the volume path (composite/batch — a
 * recorded HARVEST pattern) is a real piece of work, not a micro-optimisation. It is not built,
 * and this comment is the honest place to say so rather than discovering it at 100 rows.
 */
export async function createRecipients(
  session: WriteSession,
  input: RecipientsInput,
): Promise<RecipientsResult> {
  const { quoteId, rows } = input;
  const recipientType = input.recipientType ?? "Location";
  const source = input.source ?? "rows";

  if (!rows.length) {
    throw new Error(`${source} has no rows — a locations step with nothing to load is not a test`);
  }

  const allowed = await picklistValues(session, "QuoteLineItemRecipient", "RecipientType");
  if (allowed.length && !allowed.includes(recipientType)) {
    throw new Error(
      `RecipientType "${recipientType}" is not offered by this org. Allowed: ` +
        allowed.map((v) => `"${v}"`).join(", "),
    );
  }

  const ids: string[] = [];
  const names: string[] = [];
  for (const [index, row] of rows.entries()) {
    const name = (row["Name"] ?? "").trim();
    if (!name) {
      // Refuse rather than invent one: `Name` is required, and a generated placeholder would put
      // a row in the org that matches nothing in the fixture it came from.
      throw new Error(`${source} row ${index + 2}: no Name, and QuoteLineItemRecipient requires one`);
    }
    const fields: Record<string, unknown> = { Name: name, QuoteId: quoteId, RecipientType: recipientType };
    for (const f of ADDRESS_FIELDS) {
      if (row[f]) fields[f] = row[f];
    }
    ids.push(await session.create("QuoteLineItemRecipient", fields, { Name: name }));
    names.push(name);
  }
  return { ids, names, recipientType };
}

/**
 * Verify step 3 as the reference document states it: "N recipient records exist for the quote".
 *
 * Counted by QUERYING THE QUOTE, not by counting what we sent — the difference matters, because
 * the failure this catches is a recipient created against the wrong quote, which a count of our
 * own successful creates would report as fine. The addresses are compared too: a row silently
 * shifted by one column (the CSV failure mode) produces a recipient whose city is in its postal
 * code, and that only surfaces at address validation otherwise.
 */
export async function verifyRecipients(
  session: WriteSession,
  quoteId: string,
  expected: readonly CsvRow[],
): Promise<ChainCheck[]> {
  const checks: ChainCheck[] = [];
  const found = await session.queryChildren<Record<string, string | null>>(
    "QuoteLineItemRecipient",
    ["Id", "Name", "RecipientType", ...ADDRESS_FIELDS],
    "QuoteId",
    quoteId,
  );

  checks.push({
    step: "3",
    what: "recipients on the quote",
    status: found.length === expected.length ? "PASS" : "FAIL",
    expected: String(expected.length),
    actual: String(found.length),
  });

  const byName = new Map(found.map((r) => [String(r["Name"] ?? ""), r]));
  for (const row of expected) {
    const name = (row["Name"] ?? "").trim();
    const actual = byName.get(name);
    if (!actual) {
      checks.push({ step: "3", what: `location "${name}" exists`, status: "FAIL", expected: name, actual: "—" });
      continue;
    }
    // One check per site rather than per field: a site is right or it is not, and a per-field
    // explosion over 100 locations buries the one that moved.
    const wrong = ADDRESS_FIELDS.filter((f) => row[f] && row[f] !== (actual[f] ?? ""));
    checks.push({
      step: "3",
      what: `location "${name}" address`,
      status: wrong.length ? "FAIL" : "PASS",
      ...(wrong.length
        ? {
            expected: wrong.map((f) => `${f}=${row[f]}`).join(" · "),
            actual: wrong.map((f) => `${f}=${actual[f] ?? "—"}`).join(" · "),
          }
        : {}),
    });
  }
  return checks;
}
