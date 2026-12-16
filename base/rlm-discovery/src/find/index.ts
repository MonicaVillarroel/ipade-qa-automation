// ══════════════════════════════════════════════════════════
// ── find — "what does the org hold about X", from a capture alone ──
// ══════════════════════════════════════════════════════════
//
// Read-only and offline: no org call. A test task starts by reading the org around it (objects, fields, rules,
// automation); a capture already holds most of that, so a session asks the capture first and queries the org
// only for what a capture does not hold. Pure over a loaded capture, so it is tested on a fixture and the
// command line (`npm run org:find`) only finds the capture and prints.
//
// Matching is by WORDS, all of which must appear (case-insensitive) in one thing's text: an object's and
// field's API name, label and help text; a row's key and names; a rule's object, name, message and formula.

import type { AxisId, FieldFacts, Row } from "@rlm/contracts";
import { axisById } from "@rlm/platform";
import type { AutomationFile, ApexTriggerHeader, ApprovalProcessHeader, FlowHeader, ValidationRuleHeader } from "../automation";
import type { LoadedCapture } from "../capture";

/** A capture older than this is said loudly: the org may have moved since. */
export const STALE_AFTER_DAYS = 7;
/** Rows shown per axis before "and N more". */
export const DEFAULT_ROWS_PER_AXIS = 5;

export interface CaptureAbout {
  captureId: string;
  org: string;
  capturedAt: string;
  ageDays: number;
  stale: boolean;
  /** The strategy the scope fell back to, when it did. */
  scopeFallback?: string;
  sampleScope: boolean;
  /** Whether this capture holds the automation part and field facts — older ones do not. */
  hasAutomation: boolean;
  hasFieldFacts: boolean;
}

export interface FieldHit {
  object: string;
  field: string;
  facts?: FieldFacts;
  /** Hidden from the user who took the capture: in the org's metadata, not offered by describe. */
  hidden?: boolean;
}

export interface RowHit {
  axis: AxisId;
  object: string;
  total: number;
  rows: Array<{ key: string; fields: Record<string, unknown> }>;
  more: number;
}

export interface AutomationHits {
  validationRules: ValidationRuleHeader[];
  flows: FlowHeader[];
  triggers: ApexTriggerHeader[];
  approvalProcesses: ApprovalProcessHeader[];
}

export interface FindResult {
  about: CaptureAbout;
  words: string[];
  object?: string;
  /** For `object`: how many rows the capture holds for it, per axis; absent when no axis reads it. */
  objectRows?: Record<AxisId, number>;
  fields: FieldHit[];
  rows: RowHit[];
  automation: AutomationHits | null;
}

export interface FindOptions {
  /** Everything about one object: its fields, rows, and the automation on it. Words then narrow the fields. */
  object?: string;
  rowsPerAxis?: number;
  now: Date;
}

/** Who answered and how fresh it is — the first thing a reader must know. */
export function aboutCapture(capture: LoadedCapture, automation: AutomationFile | null, now: Date): CaptureAbout {
  const ageDays = Math.max(0, (now.getTime() - Date.parse(capture.meta.capturedAt)) / 86_400_000);
  const fallback = capture.meta.scopeFallback?.used ?? (capture.scope.fellThrough && Object.keys(capture.scope.fellThrough).length ? capture.scope.strategy : undefined);
  return {
    captureId: capture.captureId,
    org: capture.meta.org,
    capturedAt: capture.meta.capturedAt,
    ageDays: Math.round(ageDays * 10) / 10,
    stale: ageDays > STALE_AFTER_DAYS,
    ...(fallback ? { scopeFallback: fallback } : {}),
    sampleScope: capture.scope.strategy === "sample",
    hasAutomation: automation !== null,
    hasFieldFacts: Object.values(capture.fields.objects).some((o) => o.facts !== undefined),
  };
}

const lower = (s: unknown) => (typeof s === "string" ? s.toLowerCase() : "");
const matches = (words: readonly string[], ...texts: unknown[]) => {
  const hay = texts.map(lower).join(" ");
  return words.every((w) => hay.includes(w));
};

/** Row fields a reader recognises a row by, in this order, when present and non-empty. */
const TELLING = [
  "Name", "Label", "MasterLabel", "DeveloperName", "ApiName", "ProductCode", "Code", "Title", "PromotionCode",
  "CouponCode", "IsActive", "Status", "Type", "UsageType", "StartDate", "EndDate", "UnitPrice", "CurrencyIsoCode",
];
/** Field names whose values identify a row, besides its key. */
const NAMING = ["Name", "Label", "MasterLabel", "DeveloperName", "ApiName", "ProductCode", "Code", "Title", "PromotionCode", "CouponCode"];

function tellingFields(axis: AxisId, row: Row): Record<string, unknown> {
  const def = axisById.get(axis);
  const want = [...(def?.naturalFields ?? []), ...TELLING];
  const out: Record<string, unknown> = {};
  const add = (f: string) => {
    const v = row[f];
    if (v === null || v === undefined || v === "" || f in out || Object.keys(out).length >= 8) return;
    out[f] = v;
  };
  for (const f of want) add(f);
  // A settings row's meaning is its custom fields.
  for (const f of Object.keys(row).filter((k) => k.endsWith("__c")).sort()) add(f);
  return out;
}

/** Answer one question from a capture. */
export function findInCapture(
  capture: LoadedCapture,
  automation: AutomationFile | null,
  words: readonly string[],
  opts: FindOptions,
): FindResult {
  const ws = words.map((w) => w.toLowerCase()).filter(Boolean);
  const perAxis = opts.rowsPerAxis ?? DEFAULT_ROWS_PER_AXIS;
  const only = opts.object;
  const result: FindResult = {
    about: aboutCapture(capture, automation, opts.now),
    words: [...words],
    ...(only ? { object: only } : {}),
    fields: [],
    rows: [],
    automation: null,
  };

  // ── fields ──
  for (const [object, entry] of Object.entries(capture.fields.objects).sort(([a], [b]) => a.localeCompare(b))) {
    if (only && object !== only) continue;
    const names = [...new Set([...entry.std, ...entry.custom, ...Object.keys(entry.excluded ?? {}), ...Object.keys(entry.facts ?? {})])].sort();
    // An object whose NAME carries the words (a settings type) shows its own custom fields — its standard
    // bookkeeping fields (Id, Language, SystemModstamp) answer nothing.
    const objectMatches = ws.length > 0 && matches(ws, object);
    for (const field of names) {
      const facts = entry.facts?.[field];
      const byObject = objectMatches && field.endsWith("__c");
      if (ws.length && !byObject && !matches(ws, field, facts?.label, facts?.help)) continue;
      result.fields.push({ object, field, ...(facts ? { facts } : {}) });
    }
    for (const field of entry.hidden ?? []) {
      if (ws.length && !objectMatches && !matches(ws, field)) continue;
      result.fields.push({ object, field, hidden: true });
    }
  }

  // ── rows ──
  if (only) {
    const counts: Record<AxisId, number> = {};
    for (const [axis, rows] of Object.entries(capture.catalog)) {
      if (axisById.get(axis)?.object === only || capture.probe.axes[axis]?.object === only) counts[axis] = rows.length;
    }
    if (Object.keys(counts).length) result.objectRows = counts;
  }
  for (const [axis, rows] of Object.entries(capture.catalog).sort(([a], [b]) => a.localeCompare(b))) {
    const object = axisById.get(axis)?.object ?? capture.probe.axes[axis]?.object ?? axis;
    if (only && object !== only) continue;
    if (!ws.length && !only) continue;
    // Every row of an axis whose object or id carries the words (a settings type: "margin", "default pricebook").
    const whole = ws.length > 0 && matches(ws, object.replace(/_/g, " "), object, axis);
    const hits = ws.length && !whole ? rows.filter((r) => matches(ws, r.key, ...NAMING.map((f) => r[f]))) : rows;
    if (!hits.length) continue;
    result.rows.push({
      axis,
      object,
      total: hits.length,
      rows: hits.slice(0, perAxis).map((r) => ({ key: r.key, fields: tellingFields(axis, r) })),
      more: Math.max(0, hits.length - perAxis),
    });
  }

  // ── automation ──
  if (automation) {
    const on = (o: string | null) => !only || o === only;
    const any = ws.length === 0;
    result.automation = {
      validationRules: automation.validationRules.filter(
        (r) => on(r.object) && (any || matches(ws, r.object, r.name, r.errorMessage, r.formula, r.description)),
      ),
      flows: automation.flows.filter((f) => on(f.triggerObject) && (any || matches(ws, f.apiName, f.label, f.triggerObject))),
      triggers: automation.triggers.filter((t) => on(t.object) && (any || matches(ws, t.name, t.object))),
      approvalProcesses: automation.approvalProcesses.filter(
        (p) => on(p.object) && (any || matches(ws, p.name, p.developerName, p.object)),
      ),
    };
    // Without words and without an object, listing every flow of the org answers no question.
    if (any && !only) result.automation = { validationRules: [], flows: [], triggers: [], approvalProcesses: [] };
  }
  return result;
}

// ── rendering: plain text a model or a person reads in one pass ──

const short = (v: unknown, n = 120): string => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat;
};

/** The first line of every answer: which capture, how old, and anything that changes what it means. */
export function headline(about: CaptureAbout): string {
  const parts = [`capture ${about.captureId} of ${about.org}, taken ${about.capturedAt.slice(0, 16).replace("T", " ")}Z, ${about.ageDays} day(s) old`];
  const warn: string[] = [];
  if (about.stale) warn.push(`OLDER THAN ${STALE_AFTER_DAYS} DAYS — REFRESH WITH npm run discover BEFORE TRUSTING IT`);
  if (about.scopeFallback) warn.push(`SCOPE FELL BACK TO "${about.scopeFallback.toUpperCase()}"${about.sampleScope ? " — PRODUCTS ARE A SAMPLE, NOT THE CATALOG" : ""}`);
  if (!about.hasAutomation) warn.push("no automation part in this capture (taken before it existed, or skipped) — rules and flows not answered");
  if (!about.hasFieldFacts) warn.push("no field facts in this capture (labels, picklists, help) — re-run discovery for them");
  return [parts.join(""), ...warn.map((w) => `⚠ ${w}`)].join("\n");
}

function fieldLine(h: FieldHit): string {
  if (h.hidden) return `  ${h.object}.${h.field}  HIDDEN FROM THE RUNNING USER (in the metadata, not offered by describe)`;
  const f = h.facts;
  if (!f) return `  ${h.object}.${h.field}`;
  const bits = [`${h.object}.${h.field}`, `"${f.label}"`, f.type];
  if (f.required) bits.push("required");
  if (f.updateable === false) bits.push("read-only");
  if (f.references?.length) bits.push(`→ ${f.references.join("|")}`);
  if (f.picklist?.length) {
    const vals = f.picklist.slice(0, 12).map((p) => (p.label === p.value ? p.value : `${p.value} (${p.label})`));
    bits.push(`values: ${vals.join(", ")}${f.picklist.length > 12 ? `, … +${f.picklist.length - 12}` : ""}`);
  }
  const line = `  ${bits.join("  ")}`;
  return f.help ? `${line}\n      help: ${short(f.help, 200)}` : line;
}

export function renderFind(r: FindResult): string {
  const out: string[] = [headline(r.about)];
  out.push(
    r.object
      ? `\nabout object ${r.object}${r.words.length ? `, narrowed to "${r.words.join(" ")}"` : ""}`
      : `\nwords: "${r.words.join(" ")}"`,
  );
  if (r.object) {
    out.push(
      r.objectRows
        ? `rows in the capture: ${Object.entries(r.objectRows).map(([a, n]) => `${n} (axis ${a})`).join(", ")}`
        : "rows in the capture: none — no axis reads this object (records of quotes, orders and the like are run data, never captured)",
    );
  }

  out.push(`\nFIELDS (${r.fields.length})`);
  out.push(...(r.fields.length ? r.fields.map(fieldLine) : ["  none"]));

  if (r.rows.length || !r.object) {
    out.push(`\nROWS (${r.rows.reduce((n, a) => n + a.total, 0)} in ${r.rows.length} axis/axes)`);
    if (!r.rows.length) out.push("  none");
    for (const a of r.rows) {
      out.push(`  ${a.axis} (${a.object}): ${a.total} row(s)`);
      for (const row of a.rows) {
        const f = Object.entries(row.fields).map(([k, v]) => `${k}=${short(v, 60)}`).join(" · ");
        out.push(`    ${row.key}${f ? `  —  ${f}` : ""}`);
      }
      if (a.more) out.push(`    … and ${a.more} more (narrow the words, or --rows <n>)`);
    }
  }

  if (r.automation) {
    const a = r.automation;
    out.push(`\nVALIDATION RULES (${a.validationRules.length})`);
    for (const v of a.validationRules) {
      out.push(`  ${v.object}.${v.name}  ${v.active ? "active" : "INACTIVE"}  message: ${short(v.errorMessage ?? "", 140)}`);
      if (v.formula) out.push(`      formula: ${short(v.formula, 300)}`);
    }
    out.push(`\nFLOWS (${a.flows.length})`);
    for (const f of a.flows) {
      const on = f.triggerObject ? ` on ${f.triggerObject}${f.recordTriggerType ? ` (${f.recordTriggerType})` : ""}` : "";
      out.push(`  ${f.apiName}  "${f.label}"  ${f.processType ?? ""}${f.triggerType ? ` ${f.triggerType}` : ""}${on}  ${f.isActive ? "active" : "inactive"}${f.versionNumber ? ` v${f.versionNumber}` : ""}`);
    }
    out.push(`\nAPEX TRIGGERS (${a.triggers.length})`);
    for (const t of a.triggers) out.push(`  ${t.object}.${t.name}  ${t.status}  ${t.events.join(", ")}`);
    out.push(`\nAPPROVAL PROCESSES (${a.approvalProcesses.length})`);
    for (const p of a.approvalProcesses) out.push(`  ${p.object}.${p.developerName}  "${p.name}"  ${p.state}  ${p.type}`);
  }
  out.push(
    "\nNot in a capture: records of quotes, orders, assets and approvals; pricing-procedure step bodies; what a user other than the capturing one can see. Query the org for those.",
  );
  return out.join("\n");
}
