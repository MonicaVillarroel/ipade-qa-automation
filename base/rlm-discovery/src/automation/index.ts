// ══════════════════════════════════════════════════════════
// ── The automation part — what guards the selling objects ──
// ══════════════════════════════════════════════════════════
//
// Read-only. Validation rules, flows, Apex triggers and approval processes decide what a user can save and
// what happens when they do — but they are METADATA, not rows, and they do not fit the axis model: no product
// scope, no natural key shared across orgs for a flow version, and a formula is not a catalog value. So they
// are captured as their own file (`automation.json`) with their own reader, as HEADERS: names, objects, active
// flags, error messages, validation formulas where the Tooling API serves them. Never the flow's body.
//
// It is kept OUT of the baseline comparison on purpose, and the capture's summary says so (`meta.parts`).
// A comparison over it would need its own rules (which flow version change matters, which does not); until
// those exist, the file is evidence a reader opens, not a verdict.
//
// A part that cannot be read is NAMED in `unreadable`, never written as an empty list: "this org has no
// validation rules on Quote" and "we could not ask" must not look the same.

import type { Log } from "@rlm/contracts";
import {
  AuthExpiredError,
  EmergencyStopError,
  type OrgConnection,
  pace,
  type PaceOptions,
  soqlIn,
} from "@rlm/infra";

/**
 * The standard objects a sale moves through, plus the promotion and approval objects. Platform names, not a
 * client's. The caller adds every object its axes read.
 */
export const SELLING_OBJECTS: readonly string[] = [
  "Account",
  "Opportunity",
  "OpportunityLineItem",
  "Quote",
  "QuoteLineItem",
  "Order",
  "OrderItem",
  "Contract",
  "Asset",
  "Product2",
  "PricebookEntry",
  "Promotion",
  "Coupon",
  "PromotionProduct",
  "ApprovalSubmission",
  "ApprovalWorkItem",
];

export interface ValidationRuleHeader {
  object: string;
  name: string;
  active: boolean;
  errorMessage: string | null;
  errorField: string | null;
  description: string | null;
  /** The rule's formula, from the Tooling API's `Metadata`; absent when it could not be read. */
  formula?: string;
}

export interface FlowHeader {
  apiName: string;
  label: string;
  processType: string | null;
  triggerType: string | null;
  /** The object a record-triggered flow starts on, by API name. */
  triggerObject: string | null;
  recordTriggerType: string | null;
  isActive: boolean;
  /** The active version's number; the latest when none is active. */
  versionNumber: number | null;
  namespace: string | null;
}

export interface ApexTriggerHeader {
  object: string;
  name: string;
  status: string;
  /** `before insert`, `after update`, … — what the trigger runs on. */
  events: string[];
}

export interface ApprovalProcessHeader {
  name: string;
  developerName: string;
  object: string;
  state: string;
  type: string;
}

/** automation.json. */
export interface AutomationFile {
  /** The objects validation rules and triggers were asked for. Flows and approval processes are read whole. */
  objects: string[];
  validationRules: ValidationRuleHeader[];
  flows: FlowHeader[];
  triggers: ApexTriggerHeader[];
  approvalProcesses: ApprovalProcessHeader[];
  /** Part → why it could not be read. A part named here has no list above, by design. */
  unreadable: Record<string, string>;
  /** Validation rules whose formula could not be read, by `object.name` → why. */
  formulaUnread?: Record<string, string>;
}

export interface AutomationOptions {
  log?: Log;
  paceOptions?: PaceOptions;
  /** Formulas are one Tooling call per rule; above this many rules they are skipped and the skip recorded. */
  maxFormulaReads?: number;
}

const DEFAULT_MAX_FORMULA_READS = 300;

function isRunFatal(err: unknown): boolean {
  return err instanceof AuthExpiredError || err instanceof EmergencyStopError;
}

const why = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

type Rec = Record<string, unknown>;

/** A Tooling API query, followed to its last page. */
async function toolingQuery(conn: OrgConnection, soql: string): Promise<Rec[]> {
  const records: Rec[] = [];
  let page = (await conn.request(`/tooling/query?q=${encodeURIComponent(soql)}`)) as {
    records?: Rec[];
    done?: boolean;
    nextRecordsUrl?: string;
  };
  for (;;) {
    records.push(...(page.records ?? []));
    if (page.done !== false || !page.nextRecordsUrl) return records;
    page = (await conn.request(page.nextRecordsUrl)) as typeof page;
  }
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

const TRIGGER_EVENTS: Array<[string, string]> = [
  ["UsageBeforeInsert", "before insert"],
  ["UsageAfterInsert", "after insert"],
  ["UsageBeforeUpdate", "before update"],
  ["UsageAfterUpdate", "after update"],
  ["UsageBeforeDelete", "before delete"],
  ["UsageAfterDelete", "after delete"],
  ["UsageAfterUndelete", "after undelete"],
];

/** Read the automation headers for these objects. Throws only on a run-fatal error. */
export async function readAutomation(
  conn: OrgConnection,
  objects: readonly string[],
  opts: AutomationOptions = {},
): Promise<AutomationFile> {
  const asked = [...new Set(objects)].sort();
  const out: AutomationFile = {
    objects: asked,
    validationRules: [],
    flows: [],
    triggers: [],
    approvalProcesses: [],
    unreadable: {},
  };
  const step = async (part: string, read: () => Promise<void>) => {
    try {
      await read();
    } catch (e) {
      if (isRunFatal(e)) throw e;
      out.unreadable[part] = why(e);
      opts.log?.warn("automation part could not be read", { part, reason: out.unreadable[part] });
    }
    await pace("read", opts.paceOptions);
  };

  // ── validation rules (Tooling), then each rule's formula ──
  const ruleIds: Array<{ id: string; rule: ValidationRuleHeader }> = [];
  await step("validationRules", async () => {
    const rows: Rec[] = [];
    for (let i = 0; i < asked.length; i += 50) {
      rows.push(
        ...(await toolingQuery(
          conn,
          "SELECT Id, ValidationName, Active, ErrorMessage, ErrorDisplayField, Description, " +
            `EntityDefinition.QualifiedApiName FROM ValidationRule WHERE ${soqlIn("EntityDefinition.QualifiedApiName", asked.slice(i, i + 50))}`,
        )),
      );
    }
    for (const r of rows) {
      const rule: ValidationRuleHeader = {
        object: str((r["EntityDefinition"] as Rec | null)?.["QualifiedApiName"]) ?? "",
        name: String(r["ValidationName"]),
        active: r["Active"] === true,
        errorMessage: str(r["ErrorMessage"]),
        errorField: str(r["ErrorDisplayField"]),
        description: str(r["Description"]),
      };
      out.validationRules.push(rule);
      ruleIds.push({ id: String(r["Id"]), rule });
    }
  });
  const cap = opts.maxFormulaReads ?? DEFAULT_MAX_FORMULA_READS;
  if (ruleIds.length > cap) {
    out.unreadable["validationRuleFormulas"] =
      `${ruleIds.length} rules, above the ${cap} formula reads one capture spends — headers only`;
  } else {
    for (const { id, rule } of ruleIds) {
      try {
        // `Metadata` is served for one row per query only.
        const [r] = await toolingQuery(conn, `SELECT Metadata FROM ValidationRule WHERE Id = '${id}'`);
        const formula = str((r?.["Metadata"] as Rec | undefined)?.["errorConditionFormula"]);
        if (formula !== null) rule.formula = formula;
      } catch (e) {
        if (isRunFatal(e)) throw e;
        (out.formulaUnread ??= {})[`${rule.object}.${rule.name}`] = why(e);
      }
      await pace("read", opts.paceOptions);
    }
  }

  // ── flows: every definition's header, read whole — an approval or orchestration flow has no trigger object ──
  await step("flows", async () => {
    const r = await conn.query<Rec>(
      "SELECT ApiName, Label, ProcessType, TriggerType, TriggerObjectOrEvent.QualifiedApiName, RecordTriggerType, " +
        "IsActive, VersionNumber, NamespacePrefix FROM FlowDefinitionView",
    );
    out.flows = r.records.map((f) => ({
      apiName: String(f["ApiName"]),
      label: String(f["Label"]),
      processType: str(f["ProcessType"]),
      triggerType: str(f["TriggerType"]),
      triggerObject: str((f["TriggerObjectOrEvent"] as Rec | null)?.["QualifiedApiName"]),
      recordTriggerType: str(f["RecordTriggerType"]),
      isActive: f["IsActive"] === true,
      versionNumber: typeof f["VersionNumber"] === "number" ? f["VersionNumber"] : null,
      namespace: str(f["NamespacePrefix"]),
    }));
  });

  // ── Apex triggers on the asked objects ──
  await step("triggers", async () => {
    const r = await conn.query<Rec>(
      `SELECT Name, TableEnumOrId, Status, ${TRIGGER_EVENTS.map(([f]) => f).join(", ")} FROM ApexTrigger ` +
        `WHERE ${soqlIn("TableEnumOrId", asked)}`,
    );
    out.triggers = r.records.map((t) => ({
      object: String(t["TableEnumOrId"]),
      name: String(t["Name"]),
      status: String(t["Status"]),
      events: TRIGGER_EVENTS.filter(([f]) => t[f] === true).map(([, e]) => e),
    }));
  });

  // ── approval processes (the classic ones; flow-based approvals are among the flows) ──
  await step("approvalProcesses", async () => {
    const r = await conn.query<Rec>("SELECT Name, DeveloperName, TableEnumOrId, State, Type FROM ProcessDefinition");
    out.approvalProcesses = r.records.map((p) => ({
      name: String(p["Name"]),
      developerName: String(p["DeveloperName"]),
      object: String(p["TableEnumOrId"]),
      state: String(p["State"]),
      type: String(p["Type"]),
    }));
  });

  const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  out.validationRules.sort((a, b) => byText(a.object, b.object) || byText(a.name, b.name));
  out.flows.sort((a, b) => byText(a.apiName, b.apiName));
  out.triggers.sort((a, b) => byText(a.object, b.object) || byText(a.name, b.name));
  out.approvalProcesses.sort((a, b) => byText(a.object, b.object) || byText(a.developerName, b.developerName));
  return out;
}

/** One line per part for a run header: how many of each were read, and which parts could not be. */
export function automationSummary(a: AutomationFile): string {
  const parts = [
    `${a.validationRules.length} validation rules`,
    `${a.flows.length} flows`,
    `${a.triggers.length} Apex triggers`,
    `${a.approvalProcesses.length} approval processes`,
  ];
  const missing = Object.keys(a.unreadable);
  return parts.join(" · ") + (missing.length ? ` · UNREADABLE: ${missing.join(", ")}` : "");
}
