// ══════════════════════════════════════════════════════════
// ── Existing-Account search — the "reuse an Account" picker's typeahead ──
// ══════════════════════════════════════════════════════════
//
// LIVE, unlike the capture-backed reads: an Account is transactional business data, not catalog
// metadata, so a capture would be stale the moment it was written (DATA-LAYOUT's own rule for why a
// capture is immutable does not apply to a record that changes on its own schedule).
//
// Contains-match, not prefix — a person types what they remember of a name, not necessarily its
// start, the same way Salesforce's own global search behaves. `soqlEscape` is the ONLY sanctioned
// way to inline the typed text; the query is otherwise a literal string built here, so an unescaped
// `q` would be a SOQL injection point reachable from a text box.
//
// "Valid and active" — Account carries no standard `IsActive` field (unlike Product2, Pricebook2 and
// PricebookEntry, which do). A plain SOQL query already excludes a soft-deleted record — see
// DATA-LAYOUT's note that a REST DELETE is a soft delete — so "returned by this query" already means
// "exists and is not deleted", which is the only universal definition Zone A can assert about an
// Account without inventing an org fact (hard rule #2). An engagement whose org tracks activity
// through a custom field would extend this WHERE clause with a name read from `scenario` or org
// config, the same way every other org-specific field name in this codebase arrives — never a
// hardcoded field here.

import { type OrgConnection, soqlEscape } from "@rlm/infra";

/** The shortest text worth asking the org about — one character would match most of the table. */
const MIN_QUERY_LENGTH = 2;

export interface AccountHit {
  id: string;
  name: string;
}

/** Up to ten Accounts whose name contains `q`, by name — or none, without a query, when `q` is too short. */
export async function searchAccounts(conn: OrgConnection, q: string): Promise<AccountHit[]> {
  const text = q.trim();
  if (text.length < MIN_QUERY_LENGTH) return [];
  const result = await conn.query<{ Id: string; Name: string | null }>(
    `SELECT Id, Name FROM Account WHERE Name LIKE '%${soqlEscape(text)}%' ORDER BY Name LIMIT 10`,
  );
  return result.records.map((r) => ({ id: r.Id, name: r.Name ?? "" }));
}
