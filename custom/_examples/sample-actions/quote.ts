// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: the scenario names `quote-only` / `quote-with-one-line` (they must exist in your custom/<client>/scenarios/index.ts).
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// Action: a new customer's quote through the API — Account → Contact → Opportunity → Quote, optionally with one
// priced line. It does not re-create the chain: it runs the engine's own flow (`executeRun`, the same code the
// dashboard's quote test runs), which knows the org's create forms, required fields, record types, price book and
// naming from the engagement's scenarios and ports. See quote.md.

import { defaultNamingPolicy } from "@rlm/runtime";
import { gitSha, openAs, runPersona, runShortId } from "@rlm/infra";
import { compareOptionsFrom, executeRun } from "@rlm/run";
import { renderReportHtml } from "@rlm/report";
import { stampId } from "@rlm/contracts";
import { loadScenarioModule } from "../../../scripts/lib/engagement";
import { runCommandFromFlags } from "../../../scripts/lib/commands";
import { guardedLoginAs, processLocks } from "../../../scripts/lib/process-locks";
import type { Run } from "@kit";

export interface NewQuote {
  quoteId: string;
  quoteName: string;
  accountId: string;
  opportunityId: string;
  /** The engine run that made the records; they are in the ledger under this id and the kit deletes them at the end. */
  engineRunId: string;
  /** Priced lines, when the scenario adds a product. */
  lines: { productCode?: string; quantity?: number; unitPrice?: number; totalPrice?: number }[];
}

export interface NewQuoteOptions {
  /**
   * Which engine scenario builds it (`custom/<client>/scenarios/index.ts`):
   * `quote-only` (no lines) or `quote-with-one-line` (one product from the scenario's price book, priced).
   */
  scenario?: "quote-only" | "quote-with-one-line";
  /** Create as this persona (API door, through Login As). Default: the operator. */
  persona?: string;
}

/** Create the chain through the API door and leave it in the org for the test; cleanup is the run's. */
export async function createQuote(run: Run, o: NewQuoteOptions = {}): Promise<NewQuote> {
  const scenario = o.scenario ?? "quote-only";
  const profile = run.profile;
  const paths = run.enginePaths;
  const ports = run.enginePorts;
  const locks = processLocks(profile);
  const now = new Date();
  const short = runShortId();
  const engineRunId = stampId(now, short);
  const { scenarios } = await loadScenarioModule(paths.root);
  const command = runCommandFromFlags({ scenario, keep: true, dryRun: false, ...(o.persona ? { persona: o.persona } : {}) }, "API");

  // Registered with the test's run BEFORE the engine starts: whatever the engine does next, a throw after it created
  // records included (it releases its lease, then writes its report), the test's cleanup deletes what the ledger holds
  // under this id. Learning the id only after the engine returned would leave such records to nobody. The engine is
  // given the test's stop: a stopped test stops it between its steps.
  const execution = await run.nested(engineRunId, (stop) => executeRun({
    command,
    profile,
    paths,
    scenarios,
    runId: engineRunId,
    now,
    runShort: short,
    open: (persona) => openAs(profile, ports, { loginAs: guardedLoginAs(locks, profile), ...(persona ? { requested: persona } : {}) }),
    locks,
    stop,
    events: { log: () => {}, identity: () => {} },
    naming: ports?.naming ?? defaultNamingPolicy,
    compare: compareOptionsFrom(ports).options,
    ...(ports ? { ports } : {}),
    persona: (opened) => runPersona(opened, ports?.personas),
    auth: "SF CLI (OAuth token)",
    renderHtml: renderReportHtml,
    buildSha: gitSha(),
  }));

  if (execution.outcome !== "ran") throw new Error(`the quote could not be created: ${(execution as { message?: string; reason?: string }).message ?? (execution as { reason?: string }).reason ?? execution.outcome}`);
  const result = execution.result;
  if (result.verdict !== "PASSED" || !result.quoteId) {
    throw new Error(`the quote flow ended ${result.verdict}: ${result.error ?? result.refusal ?? result.interruptedReason ?? "see its report " + engineRunId}`);
  }
  const row = (await run.soql<{ AccountId: string; OpportunityId: string }>(`SELECT AccountId, OpportunityId FROM Quote WHERE Id = '${result.quoteId}'`))[0];
  if (!row) throw new Error(`quote ${result.quoteId} was reported created but cannot be read`);
  return {
    quoteId: result.quoteId,
    quoteName: result.quoteName ?? "",
    accountId: row.AccountId,
    opportunityId: row.OpportunityId,
    engineRunId,
    lines: (result.prices?.lines ?? []).map((l) => ({ ...(l as object) })) as NewQuote["lines"],
  };
}
