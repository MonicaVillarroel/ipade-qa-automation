// ══════════════════════════════════════════════════════════
// ── Transaction context — every parent-chain choice, READ ──
// ══════════════════════════════════════════════════════════
//
// Creating an Account → Opportunity → Quote needs half a dozen org facts: which record type,
// which sales stage, which price book, which sales-transaction type. Every one of them differs
// per org, and hard rule #2 is absolute about it — the tool reads, it does not know. A constant
// here would make the whole base work on exactly one org.
//
// So this module resolves each fact BY ROLE against the connected org, and records where every
// value came from (`resolvedFrom`) so a run can be explained afterwards:
//
//   record types      → describe(...).recordTypeInfos, the org's DEFAULT unless named
//   opportunity stage → OpportunityStage: first ACTIVE, NOT-CLOSED stage by SortOrder
//   price book        → Pricebook2 where IsStandard, or NAMED by the scenario, or supplied by the orchestrator from a capture
//   transaction type  → SalesTransactionType, and see the refusal below
//
// ── Never guess, and do not "helpfully" fill a field the org leaves empty ──
//
// `SalesTransactionType` is the instructive case. The reference document lists it among the
// Quote's key fields, so the first design resolved it — and, finding TWO rows with no
// `IsDefault` and no `IsActive` on the object, REFUSED as ambiguous rather than pick one.
//
// Both were wrong, and two independent sources say so:
//   · MEASURED — every Quote that exists on the engagement org has it NULL. All of them,
//     including quotes carrying 100 lines that ran the whole flow.
//   · STATED — the build author, on the walkthrough: "Sales Transaction — do not touch it."
//
// So it is OMITTED unless a caller names one. A refusal is the right answer to an ambiguous
// REQUIRED choice; here the honest answer was that the field is not part of the flow at all,
// and refusing would have blocked a scenario over a field the org never populates. Setting it
// would be worse: a quote priced through a procedure no real quote uses, passing.
//
// The general rule this leaves behind: read what the org DOES, not only what it permits.
//
// Why overrides are plain arguments and not an 8th port: exactly one or two fields need a
// client decision today. When a third arrives they belong together in a port — "extract at
// two, never before" applies to ports as much as to modules.

import type { OrgConnection } from "@rlm/infra";

/** Values a caller may pin. Everything omitted is resolved from the org by role. */
export interface TransactionContextInput {
  /** `Name` of the SalesTransactionType. Required when the org offers more than one. */
  salesTransactionType?: string;
  /** Record type NAME (label) per object; omitted → the org's default record type. */
  accountRecordType?: string;
  opportunityRecordType?: string;
  quoteRecordType?: string;
  /** `ApiName` of an OpportunityStage; omitted → first active, not-closed stage. */
  stageName?: string;
  /** Days from `now` for `CloseDate`. Default 30. */
  closeInDays?: number;
  /**
   * Price book Id, normally passed in from a capture by the orchestrator — the capture IS the
   * tool's knowledge of the org (DATA-LAYOUT §0). Omitted → the org's standard book, read live.
   */
  pricebookId?: string;
  /**
   * `Name` of the price book this transaction is created in — how a SCENARIO names its book, the way it
   * names a record type. Omitted → the org's standard book.
   *
   * Why it had to exist: the only two ways in were an Id (a fact about one org, so not something a scenario
   * can carry) and the standard book — and an org whose deals run through named books may have NO active
   * standard book at all. Measured on two orgs: one has it active, one has it switched off, and on the second
   * every run stopped here before anything was created.
   *
   * With `pricebookId` as well, the two must be PROVEN to be the same book, or the run is refused: the
   * caller and the scenario disagreeing is a false statement in the report whichever one wins, and a
   * comparison that could not be made is not an agreement.
   */
  pricebook?: string;
  /**
   * The ISO currency every record in this transaction is created in. Omitted → the org/user default,
   * which is what every run did before this existed.
   *
   * Why it comes from the SELECTION and not from the book: a price book can hold entries in more than
   * one currency at once — measured on a live org, the standard book carried a full set in each of two —
   * so a book does not determine a currency; the chosen ENTRIES do. A sweep already computes it and
   * already refuses a set spanning two, in its own words: a quote has one currency. This field carries
   * that answer down to the records.
   *
   * The failure that made it necessary, in the platform's own words: a collection through a second
   * currency's book failed every product with `FIELD_INTEGRITY_EXCEPTION` — the price book entry
   * currency code differs from the one assigned to the Quote. The earlier steps passed; the line step
   * could not add anything. The Quote had been created without a currency, so it took the org default,
   * while the entry was in the other one. Setting the book without setting the currency is only correct
   * while the two happen to agree.
   */
  currency?: string;
  /**
   * Who that currency came from, for the run header and for the one step that must tell an ASKED-FOR currency
   * from one a sweep handed down: `caller` and `scenario` are named, `sweep-selection` is a sweep passing on the
   * currency of the set it selected. Absent with a currency → it is the caller's, as it always was.
   */
  currencyOrigin?: "caller" | "scenario" | "sweep-selection";
  /** Injected for tests; the caller's clock otherwise. */
  now?: Date;
}

export interface TransactionContext {
  accountRecordTypeId?: string;
  opportunityRecordTypeId?: string;
  quoteRecordTypeId?: string;
  /**
   * The same record types by NAME, with every name the object offers this user.
   *
   * Read at the same moment as the ids, for the reason `pricebookName` is: a UI run meets the human form of
   * one fact. The record-type chooser offers labels, not ids — and a UI step that "accepted the pre-selected
   * one" created a DIFFERENT record type from the API step whenever a scenario named a non-default type,
   * measured on a real org where the default type is refused by a validation rule. `offered` lets that step
   * refuse a name the chooser cannot tell apart from another (it matches radios by substring).
   */
  recordTypes?: Partial<Record<RecordTypeObject, ResolvedRecordType>>;
  stageName: string;
  /**
   * The forecast category the org maps that stage to (`OpportunityStage.ForecastCategoryName`).
   *
   * What an API insert gets without asking — the platform derives the field from the stage — and therefore
   * what the UI form's required `Forecast Category` must be given for the two doors to create the same
   * record. Absent when the org's stage row carries none.
   */
  forecastCategory?: string;
  /** `yyyy-MM-dd`, the only format a Salesforce date field accepts unambiguously. */
  closeDate: string;
  pricebookId: string;
  /**
   * The same book's NAME.
   *
   * Read at the same moment as the id and kept, because a UI run needs the human form of one fact: a person
   * picks a price book by name in a lookup, an API insert sets the id. Resolving it twice — once here, once
   * in a step — is how the two come to disagree about which book the run used.
   */
  pricebookName?: string;
  /** ISO currency for the records this transaction creates; absent → the org default. */
  currency?: string;
  /** Present with `currency`: whether it was named (`caller`, `scenario`) or handed down by a sweep. */
  currencyOrigin?: "caller" | "scenario" | "sweep-selection";
  salesTransactionTypeId?: string;
  /** Where every value above came from — read, defaulted, or supplied. For the run header. */
  resolvedFrom: Record<string, string>;
}

/** The objects of the parent chain whose record type the transaction resolves. */
export type RecordTypeObject = "Account" | "Opportunity" | "Quote";

/** One resolved record type, in the form both doors need. */
export interface ResolvedRecordType {
  id: string;
  /** The label a person sees in the chooser — `recordTypeInfos[].name`. */
  name: string;
  /** Every available, non-Master record type NAME on this object, for this user. */
  offered: string[];
}

interface RecordTypeInfo {
  name?: string;
  recordTypeId?: string;
  available?: boolean;
  defaultRecordTypeMapping?: boolean;
  master?: boolean;
}

/** ISO calendar date in the caller's locale-free form. */
export function isoDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Record type for one object: the named one if asked for, else the org's DEFAULT. The Master
 * record type is never chosen — it is not a business record type and assigning it produces rows
 * that behave unlike anything a user would create.
 */
async function recordTypeFor(
  conn: OrgConnection,
  sobject: RecordTypeObject,
  wanted: string | undefined,
  provenance: Record<string, string>,
): Promise<ResolvedRecordType | undefined> {
  const described = (await conn.request(`/sobjects/${sobject}/describe`)) as {
    recordTypeInfos?: RecordTypeInfo[];
  };
  const usable = (described.recordTypeInfos ?? []).filter(
    (r): r is RecordTypeInfo & { name: string; recordTypeId: string } =>
      r.available === true && r.master !== true && !!r.name && !!r.recordTypeId,
  );
  if (!usable.length) {
    provenance[`${sobject}.RecordTypeId`] = "none available — omitted";
    return undefined;
  }
  const offered = usable.map((r) => r.name);

  if (wanted) {
    const named = usable.find((r) => r.name === wanted);
    if (!named) {
      throw new Error(
        `${sobject}: no available record type named "${wanted}". This org offers: ` +
          usable.map((r) => `"${r.name}"`).join(", "),
      );
    }
    provenance[`${sobject}.RecordTypeId`] = `named "${wanted}"`;
    return { id: named.recordTypeId, name: named.name, offered };
  }

  const fallback = usable.find((r) => r.defaultRecordTypeMapping === true) ?? usable[0]!;
  provenance[`${sobject}.RecordTypeId`] =
    `org default "${fallback.name}"` +
    (fallback.defaultRecordTypeMapping ? "" : " (no default flagged — first available)");
  return { id: fallback.recordTypeId, name: fallback.name, offered };
}

/**
 * The forecast category the org maps one stage to — what the platform sets on an Opportunity in that stage
 * when nobody names one. Undefined when the stage is unknown or maps to none.
 */
export async function forecastCategoryOf(
  rows: (soql: string) => Promise<{ ForecastCategoryName?: string | null }[]>,
  stageApiName: string,
): Promise<string | undefined> {
  const safe = stageApiName.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const found = await rows(`SELECT ForecastCategoryName FROM OpportunityStage WHERE ApiName = '${safe}' LIMIT 1`);
  return found[0]?.ForecastCategoryName ?? undefined;
}

/** Resolve every parent-chain fact against this org. Read-only; no record is created here. */
export async function resolveTransactionContext(
  conn: OrgConnection,
  input: TransactionContextInput = {},
): Promise<TransactionContext> {
  const resolvedFrom: Record<string, string> = {};
  const now = input.now ?? new Date();

  const recordTypes: Partial<Record<RecordTypeObject, ResolvedRecordType>> = {};
  const wantedType: Record<RecordTypeObject, string | undefined> = {
    Account: input.accountRecordType,
    Opportunity: input.opportunityRecordType,
    Quote: input.quoteRecordType,
  };
  for (const sobject of ["Account", "Opportunity", "Quote"] as const) {
    const rt = await recordTypeFor(conn, sobject, wantedType[sobject], resolvedFrom);
    if (rt) recordTypes[sobject] = rt;
  }
  const accountRecordTypeId = recordTypes.Account?.id;
  const opportunityRecordTypeId = recordTypes.Opportunity?.id;
  const quoteRecordTypeId = recordTypes.Quote?.id;

  // ── stage: the first stage a real deal would sit in ──
  let stageName = input.stageName;
  let forecastCategory: string | undefined;
  if (stageName) {
    resolvedFrom["Opportunity.StageName"] = `named "${stageName}"`;
    forecastCategory = await forecastCategoryOf(
      async (q) => (await conn.query<{ ForecastCategoryName?: string | null }>(q)).records,
      stageName,
    );
  } else {
    const stages = await conn.query<{ ApiName: string; ForecastCategoryName?: string | null }>(
      "SELECT ApiName, ForecastCategoryName FROM OpportunityStage WHERE IsActive = true AND IsClosed = false ORDER BY SortOrder LIMIT 1",
    );
    const first = stages.records[0]?.ApiName;
    if (!first) {
      throw new Error(
        "no active, open OpportunityStage on this org — an Opportunity cannot be created without one",
      );
    }
    stageName = first;
    forecastCategory = stages.records[0]?.ForecastCategoryName ?? undefined;
    resolvedFrom["Opportunity.StageName"] = `read: first open stage "${first}"`;
  }
  resolvedFrom["Opportunity.ForecastCategoryName"] = forecastCategory
    ? `read: the stage's own mapping "${forecastCategory}"`
    : "the stage maps to none";

  // ── price book ──
  let pricebookId = input.pricebookId;
  let pricebookName: string | undefined;
  const wantedBook = input.pricebook;
  /** The org's active books, for a refusal that has to say what COULD have been named. */
  const activeBooks = async (): Promise<string> => {
    // This list is a HINT added to a refusal already decided. If reading it fails, the refusal keeps its own
    // reason and says the list could not be read — a thrown read here would replace "the book you named is
    // inactive" with an unrelated query error, and "could not read" must never be worded as "there are none".
    try {
      const rows = await conn.query<{ Name: string }>("SELECT Name FROM Pricebook2 WHERE IsActive = true ORDER BY Name");
      const names = rows.records.map((r) => `"${r.Name}"`);
      return names.length ? `Active price books on this org: ${names.join(", ")}` : "This org has no active price book at all";
    } catch (err) {
      return `The list of active price books could not be read (${err instanceof Error ? err.message : String(err)})`;
    }
  };
  if (pricebookId) {
    // The NAME is read for a book supplied by Id too. A UI run picks the book by name in the Opportunity's
    // lookup, and without it the step left the field empty — measured on the first server-side UI sweep: every
    // unit is handed its book by Id, every Opportunity was saved with no price book, and step 1 failed on each.
    // A single UI run never met it, because a book it RESOLVES arrives with its name.
    if (!/^[A-Za-z0-9]{15,18}$/.test(pricebookId)) throw new Error(`"${pricebookId}" is not a Pricebook2 Id`);
    if (wantedBook === undefined) {
      const named = await conn.query<{ Name: string }>(`SELECT Name FROM Pricebook2 WHERE Id = '${pricebookId}'`);
      pricebookName = named.records[0]?.Name;
      resolvedFrom["Pricebook2Id"] = pricebookName
        ? `supplied by the caller: "${pricebookName}"`
        : "supplied by the caller — not readable by this user, so a UI step cannot pick it by name";
    } else {
      // Both an Id and a name: they must be shown to be ONE book. An unreadable name is not agreement —
      // letting the run go on would report the scenario's book over a run made in another.
      let named: { records: { Name: string }[] };
      try {
        named = await conn.query<{ Name: string }>(`SELECT Name FROM Pricebook2 WHERE Id = '${pricebookId}'`);
      } catch (err) {
        throw new Error(
          `the run was given price book ${pricebookId} and the scenario names "${wantedBook}", and whether they are ` +
            `the same book could not be checked — reading the book by Id failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const found = named.records[0]?.Name;
      if (found === undefined) {
        throw new Error(
          `the run was given price book ${pricebookId} and the scenario names "${wantedBook}", and whether they are ` +
            "the same book could not be checked — the book's name is not readable by this user (or the Id is not on this org)",
        );
      }
      if (found !== wantedBook) {
        throw new Error(
          `the run was given price book ${pricebookId} ("${found}") but the scenario names "${wantedBook}" — ` +
            "one run cannot be made in two books; drop one of the two",
        );
      }
      pricebookName = found;
      resolvedFrom["Pricebook2Id"] = `supplied by the caller: "${found}" — the book the scenario names`;
    }
  } else if (wantedBook !== undefined) {
    const safe = wantedBook.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const books = await conn.query<{ Id: string; Name: string; IsActive: boolean }>(
      `SELECT Id, Name, IsActive FROM Pricebook2 WHERE Name = '${safe}'`,
    );
    const active = books.records.filter((b) => b.IsActive === true);
    if (active.length !== 1) {
      const why = !books.records.length
        ? "no price book has that name"
        : !active.length
          ? "the price book with that name is not active"
          : `${active.length} active price books share that name, and a name that picks one of several by position picks a book nobody chose`;
      throw new Error(`the scenario names price book "${wantedBook}", and ${why}. ${await activeBooks()}`);
    }
    pricebookId = active[0]!.Id;
    pricebookName = active[0]!.Name;
    resolvedFrom["Pricebook2Id"] = `named by the scenario: "${pricebookName}"`;
  } else {
    const books = await conn.query<{ Id: string; Name: string }>(
      "SELECT Id, Name FROM Pricebook2 WHERE IsStandard = true AND IsActive = true LIMIT 2",
    );
    const book = books.records[0];
    if (!book) {
      throw new Error(
        "no active standard Pricebook2 on this org — a priced quote has nothing to price against. An org that " +
          "sells through named books may keep its standard book switched off: name the scenario's book in " +
          `\`context.pricebook\`. ${await activeBooks()}`,
      );
    }
    pricebookId = book.Id;
    pricebookName = book.Name;
    resolvedFrom["Pricebook2Id"] = `read: standard book "${book.Name}"`;
  }

  // ── currency: never resolved here — stated, with who stated it ──
  if (input.currency) {
    const origin = input.currencyOrigin ?? "caller";
    resolvedFrom["CurrencyIsoCode"] =
      origin === "scenario"
        ? `named by the scenario: ${input.currency}`
        : origin === "sweep-selection"
          ? `from the sweep's selection: ${input.currency}`
          : `named by the caller: ${input.currency}`;
  }

  // ── sales transaction type: omitted unless named (see the header) ──
  let salesTransactionTypeId: string | undefined;
  if (input.salesTransactionType) {
    const types = await conn.query<{ Id: string; Name: string }>(
      "SELECT Id, Name FROM SalesTransactionType ORDER BY Name",
    );
    const named = types.records.find((t) => t.Name === input.salesTransactionType);
    if (!named) {
      throw new Error(
        `no SalesTransactionType named "${input.salesTransactionType}". This org offers: ` +
          (types.records.map((t) => `"${t.Name}"`).join(", ") || "none"),
      );
    }
    salesTransactionTypeId = named.Id;
    resolvedFrom["Quote.SalesTransactionTypeId"] = `named "${named.Name}"`;
  } else {
    // Not queried at all when nobody asked: an API call to decide a field we will not send is
    // an API call spent to reach the same conclusion the header already records.
    resolvedFrom["Quote.SalesTransactionTypeId"] = "omitted — not populated on this org's quotes";
  }

  const closeInDays = input.closeInDays ?? 30;
  const close = new Date(now.getTime());
  close.setDate(close.getDate() + closeInDays);
  resolvedFrom["Opportunity.CloseDate"] = `now + ${closeInDays}d`;

  return {
    ...(accountRecordTypeId ? { accountRecordTypeId } : {}),
    ...(opportunityRecordTypeId ? { opportunityRecordTypeId } : {}),
    ...(quoteRecordTypeId ? { quoteRecordTypeId } : {}),
    ...(Object.keys(recordTypes).length ? { recordTypes } : {}),
    stageName,
    ...(forecastCategory ? { forecastCategory } : {}),
    closeDate: isoDate(close),
    pricebookId,
    ...(pricebookName ? { pricebookName } : {}),
    ...(input.currency ? { currency: input.currency, currencyOrigin: input.currencyOrigin ?? "caller" } : {}),
    ...(salesTransactionTypeId ? { salesTransactionTypeId } : {}),
    resolvedFrom,
  };
}
