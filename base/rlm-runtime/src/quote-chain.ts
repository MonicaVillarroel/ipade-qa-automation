// ══════════════════════════════════════════════════════════
// ── Steps 1–2: Account + Opportunity, then the Quote ───────
// ══════════════════════════════════════════════════════════
//
// The reference flow's first two steps, and they are SEPARATE functions because they are separate
// steps in that document — step 1 is "Account + Opportunity creation", step 2 is "Quote creation".
// They were one function until the step model landed, and fusing them meant the sequence could not
// be edited, which the flow requires (see steps/step.ts).
//
// Both are tagged "Standard platform", which is why they live in Zone A: they run on any Revenue
// Cloud org. Everything org-specific arrives through `TransactionContext`, which READ it.
//
// ── Why the order matters more than it looks ──
//
// A child is created only after its parent exists, and each id is appended to the ledger the instant
// the org returns it. That gives cleanup a correct children-before-parents order for free — reversed
// creation order — with no object-relationship knowledge anywhere (`rlm-infra/ledger`).
//
// ── A run owns its whole parent chain ──
//
// Every run creates its OWN Account rather than attaching to a shared one. That is the measured rule
// from the prior art (ARCHITECTURE — Run isolation): concurrent DML under a shared parent produces
// `UNABLE_TO_LOCK_ROW`, proved at 5/8/10 parallel creations. It also means a failed run's data is
// deletable without touching anything anyone else made.
//
// ── What is deliberately NOT created here ──
//
// No `OpportunityLineItem`. The instruction is explicit: products are NEVER configured on an Opportunity
// by hand — they reach it only through Sync (step 7).
// Creating them directly would test a path the business abandoned.

import type { NamingPolicy } from "@rlm/contracts";
import type { RecordTypeObject, TransactionContext } from "./context";
import type { WriteSession } from "./write";

/** One checked expectation. `INFO` is a fact worth printing that cannot fail the run. */
export interface ChainCheck {
  step: string;
  what: string;
  status: "PASS" | "FAIL" | "INFO";
  expected?: string;
  actual?: string;
  /**
   * WHO decided this row's expected value — and it changes where the row is rendered, not whether it
   * is kept.
   *
   * `"test"` marks a check that compares a value THIS RUN TYPED against itself: the tool sent a name,
   * read it back, and confirmed the org echoed it. That is a fact about the deal, not a judgement the
   * platform made, so while it PASSES it belongs in Test Data — a listed fact — and repeating it in Key
   * Validations pads a table a person is meant to read. Absent (the default) means the PLATFORM decided:
   * a price it computed, a lookup it resolved, a status it moved.
   *
   * When such a row FAILS it goes back into Key Validations in full, and that is the whole reason the
   * distinction is declared rather than inferred. It is the `fill()` scar: a page displayed a value the
   * save had silently dropped, and the echo was the only evidence the input ever reached the org.
   *
   * Inferring this from `expected === actual` was rejected — an honest lookup comparison has exactly
   * the same shape, and the two would be indistinguishable on every passing run.
   */
  decidedBy?: "test";
}

// ══════════════════════════════════════════════════════════
// ── The address a quote is BOUND to ───────────────────────
// ══════════════════════════════════════════════════════════
//
// Distinct from the SITE addresses of step 3, and the two are easy to conflate. A site address goes
// on a `QuoteLineItemRecipient` and says where service is delivered; this one says which postal
// address the quote itself belongs to, and it exists whether or not the flow uses locations at all.
//
// ── Why it lands on the ACCOUNT and is READ on the quote ──
//
// Measured on the engagement org 2026-07-30: of every quote carrying a billing address, **6 of 6**
// matched its Account's, field for field. So the address lives on the Account and the quote carries
// it. Setting it in both places would make the check that they agree a tautology — the tool would be
// comparing its own two writes. Setting it once and READING the quote back is a real assertion about
// the platform, and when the platform does not copy it, the report says so instead of hiding it.

/**
 * A postal address as the fixtures carry it. Every part optional: a fixture row with no country is a
 * real row, and refusing it would be stricter than the platform.
 */
export interface TestAddress {
  street?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  country?: string;
}

/**
 * Read an address out of a fixture row. The site fixtures name their columns for the RECIPIENT object
 * (`ServiceStreet`), so a row destined for an Account's `Billing*` fields has to be mapped — and this
 * is the only place that mapping exists. Plain names are accepted too, so a UI that sends
 * `{street, city}` needs no adapter of its own.
 */
export function addressFromRow(row: Record<string, unknown> | undefined): TestAddress | undefined {
  if (!row) return undefined;
  const pick = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = row[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return undefined;
  };
  const a: TestAddress = {
    ...(pick("ServiceStreet", "BillingStreet", "street", "Street") !== undefined
      ? { street: pick("ServiceStreet", "BillingStreet", "street", "Street")! }
      : {}),
    ...(pick("ServiceCity", "BillingCity", "city", "City") !== undefined
      ? { city: pick("ServiceCity", "BillingCity", "city", "City")! }
      : {}),
    ...(pick("ServiceState", "BillingState", "state", "State") !== undefined
      ? { state: pick("ServiceState", "BillingState", "state", "State")! }
      : {}),
    ...(pick("ServicePostalCode", "BillingPostalCode", "postalCode", "PostalCode") !== undefined
      ? { postalCode: pick("ServicePostalCode", "BillingPostalCode", "postalCode", "PostalCode")! }
      : {}),
    ...(pick("ServiceCountry", "BillingCountry", "country", "Country") !== undefined
      ? { country: pick("ServiceCountry", "BillingCountry", "country", "Country")! }
      : {}),
  };
  // An object with no parts is not an address. Returning `{}` would let a run claim it bound the
  // quote to something while sending five nulls.
  return Object.keys(a).length ? a : undefined;
}

/** The `Billing*` field set for an Account or a Quote. Only the parts that are present. */
export function billingFields(a: TestAddress): Record<string, string> {
  return {
    ...(a.street ? { BillingStreet: a.street } : {}),
    ...(a.city ? { BillingCity: a.city } : {}),
    ...(a.state ? { BillingState: a.state } : {}),
    ...(a.postalCode ? { BillingPostalCode: a.postalCode } : {}),
    ...(a.country ? { BillingCountry: a.country } : {}),
  };
}

/**
 * One human line — what a report prints and a log says. Comma-joined in postal order, skipping the
 * parts that are absent, so a fixture without a country does not render a trailing comma.
 */
export function addressLine(a: TestAddress | undefined): string {
  if (!a) return "";
  const tail = [a.city, [a.state, a.postalCode].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return [a.street, tail, a.country].filter(Boolean).join(", ");
}

/** Build a comparison check; `INFO` rows are pushed directly by callers. */
function compare(
  step: string,
  what: string,
  expected: unknown,
  actual: unknown,
): ChainCheck {
  return {
    step,
    what,
    status: expected === actual ? "PASS" : "FAIL",
    expected: expected === undefined || expected === null ? "—" : String(expected),
    actual: actual === undefined || actual === null ? "—" : String(actual),
  };
}

/**
 * A record NAME this run typed, read back — where the org may DECORATE it.
 *
 * Measured on a real org's first write run: automation rewrote every Opportunity name to
 * `Oppty-{our name}--{record type}-{date}`. Strict equality then failed a record that was created exactly
 * as asked. What identifies the record is that the run-unique name we sent (it carries the run's stamp and
 * short id) SURVIVES in what the org stored — so a name kept inside the org's own convention passes, and
 * the row says what the org made of it. A name REPLACED outright still fails: our stamp is no longer there,
 * and neither is the proof this is our record.
 */
export function compareName(step: string, what: string, sent: string, stored: string | null | undefined): ChainCheck {
  if (typeof stored === "string" && stored !== sent && sent && stored.includes(sent)) {
    return { step, what: `${what} (the org's naming rule kept our name inside its own)`, status: "PASS", expected: sent, actual: stored };
  }
  return compare(step, what, sent, stored);
}

/**
 * A LOOKUP compared by Id and reported by NAME.
 *
 * The comparison must be on the Id — that is the fact the platform stored, and two records can share a
 * name. But a report row reading `<18-char Id> | the same 18-char Id | PASS` tells a business reader
 * nothing at all, and on a real report a whole group of Key Validations rows was exactly that: a pair of
 * record keys. The Id survives in `report.json`, where a developer looks; the HTML says which RECORD.
 *
 * ── Business language on PASS, the Id on FAIL ──
 *
 * The name is only known to BE the linked record's name while the Ids agree, so `actual` may print it
 * only then. On a mismatch the name would be a false statement — and the Id is exactly what somebody
 * needs in order to go and look. So the row becomes MORE diagnostic precisely when it fails, which is
 * the opposite of what "make the report friendlier" usually costs.
 */
function compareRef(
  step: string,
  what: string,
  /** The business name of the record this link is expected to point at. */
  name: string,
  wantId: string | undefined,
  gotId: string | null | undefined,
): ChainCheck {
  const ok = !!wantId && gotId === wantId;
  return {
    step,
    what,
    status: ok ? "PASS" : "FAIL",
    expected: name,
    actual: ok ? name : gotId ? `a different record (${gotId})` : "not linked",
  };
}

/**
 * The record type a created record carries, against the one the transaction resolved — reported by NAME.
 *
 * One row for BOTH doors, because the doors used to disagree on exactly this and neither noticed: the API
 * door set the resolved type, the UI door accepted whatever the chooser pre-selected, and no check read the
 * field back. `undefined` when the object has no record type on offer — there is nothing to compare, and an
 * always-PASS row would be the tick that means nothing.
 */
export function recordTypeCheck(
  step: string,
  sobject: RecordTypeObject,
  ctx: TransactionContext,
  gotId: string | null | undefined,
): ChainCheck | undefined {
  const rt = ctx.recordTypes?.[sobject];
  if (!rt) return undefined;
  return compareRef(step, `${sobject} record type`, rt.name, rt.id, gotId);
}

export interface ChainNaming {
  ctx: TransactionContext;
  naming: NamingPolicy;
  /** Unique per run — the collision guard in every name (DATA-LAYOUT §5). */
  runShort: string;
  now: Date;
  /** Which executor is driving. Goes into every name, so a UI record never claims to be an API one. */
  method: "API" | "UI";
  /** The scenario being run, so two runs in the org are distinguishable without opening a report. */
  scenario?: string;
  /**
   * The postal address this run's quote is bound to, written onto the ACCOUNT. Omitted → the account
   * is created with no address, which is what every run did before this existed and is still a valid
   * run: the flow does not require one.
   */
  address?: TestAddress;
}

// ══ step 1 — Account + Opportunity ══

export interface AccountOpportunity {
  accountId: string;
  opportunityId: string;
  names: { account: string; opportunity: string };
}

export async function createAccountAndOpportunity(
  session: WriteSession,
  input: ChainNaming & {
    /**
     * Runs after the Account exists and before the Opportunity is created; returns extra Opportunity fields.
     * It is how the create-form plan reaches this door: a required lookup's record must hang on the Account,
     * so it can only be made in between. Omitted → the Opportunity carries exactly the fields below.
     */
    opportunityExtra?: (accountId: string) => Promise<Record<string, unknown>>;
    /** Extra Account fields — the Account's create-form plan. Never overrides a field set below. */
    accountExtra?: Record<string, unknown>;
  },
): Promise<AccountOpportunity> {
  const { ctx, naming, runShort, now, method, scenario, address } = input;
  const named = (kind: string) =>
    naming.testDataName({ kind, method, now, runShort, ...(scenario ? { scenario } : {}) });
  const names = {
    account: named("account"),
    opportunity: named("opportunity"),
  };

  const accountId = await session.create(
    "Account",
    {
      // First, so a plan can never overwrite a field this function sets on purpose.
      ...(input.accountExtra ?? {}),
      Name: names.account,
      ...(ctx.accountRecordTypeId ? { RecordTypeId: ctx.accountRecordTypeId } : {}),
      // ── The run's currency starts on the ACCOUNT ──
      //
      // An org may derive the deal's currency from its Account — measured: a before-save automation set
      // `Opportunity.CurrencyIsoCode` from the Account's on every create, so the currency this function sent on the
      // Opportunity was overwritten by the Account's form default, the Quote inherited that, and the line
      // step failed on a currency mismatch. Setting it here costs nothing on an org that does not do this.
      ...(ctx.currency ? { CurrencyIsoCode: ctx.currency } : {}),
      // The quote's address, on the Account — see the block at the top of this file for why here and
      // not on the Quote.
      ...(address ? billingFields(address) : {}),
    },
    { Name: names.account },
  );

  const extra = input.opportunityExtra ? await input.opportunityExtra(accountId) : {};

  // `Pricebook2Id` is set explicitly rather than left to the platform default: the reference
  // document's own check for this step is "the Opportunity has a Price Book", and a defaulted field
  // is not the same as a chosen one — the default can be absent on an org with no standard book
  // flagged, and then the step silently passes with a null.
  const opportunityId = await session.create(
    "Opportunity",
    {
      // First, so a plan can never overwrite a field this function sets on purpose.
      ...extra,
      Name: names.opportunity,
      AccountId: accountId,
      StageName: ctx.stageName,
      CloseDate: ctx.closeDate,
      Pricebook2Id: ctx.pricebookId,
      // Set on the OPPORTUNITY too, not only on the Quote: the quote inherits the deal's currency and
      // Salesforce validates the pair, so setting it in one place only moves the same failure one step
      // later.
      ...(ctx.currency ? { CurrencyIsoCode: ctx.currency } : {}),
      ...(ctx.opportunityRecordTypeId ? { RecordTypeId: ctx.opportunityRecordTypeId } : {}),
    },
    { Name: names.opportunity },
  );

  return { accountId, opportunityId, names };
}

/**
 * The Account as the ORG holds it: the name this run gave it and, when the scenario bound one, the billing
 * address — read back, never trusted. ONE implementation for both doors: the API step reaches it through
 * `verifyAccountAndOpportunity`, the UI step calls it directly, so "the record has what the scenario said"
 * is the same claim, worded the same, whichever door made the record.
 */
export async function verifyAccount(
  session: WriteSession,
  accountId: string,
  expectedName: string,
  address?: TestAddress,
): Promise<ChainCheck[]> {
  const checks: ChainCheck[] = [];
  const fields = address
    ? ["Name", "BillingStreet", "BillingCity", "BillingState", "BillingPostalCode", "BillingCountry"]
    : ["Name"];
  const account = await session.readBack<Record<string, string | null>>("Account", accountId, fields);
  // `decidedBy: "test"` — the name is what this run TYPED, so a PASS here is not a comparison of two
  // independent facts. It is still a read-back CONTROL, which is why it is marked rather than deleted:
  // while it passes it is a listed fact, and the day it fails it is back in Key Validations in full.
  checks.push({
    ...compareName("1", "Account", expectedName, account?.["Name"]),
    decidedBy: "test",
  });

  // The address is asserted on the Account because that is where this run WROTE it — one write, one
  // check. The quote's copy of it is step 2's business.
  if (address) {
    checks.push({
      ...compare("1", "Account billing address", addressLine(address), addressLine(addressFromRow(account ?? undefined))),
      // Test-decided for the same reason as the name — the fixture chose this address — and reading a
      // real report found it a THIRD copy of one fact: Test Data carries the quote address, step 2
      // checks it, and this row checked the account own. It stays as a control, listed not asserted.
      decidedBy: "test" as const,
    });
  }
  return checks;
}

/**
 * Verify step 1 as the document states it: "Account + Opportunity exist and are related; the
 * Opportunity has a Price Book" — by READING THE ORG BACK, never by trusting the ids we sent. A
 * create that returns 201 and a record that is actually related are different claims.
 */
export async function verifyAccountAndOpportunity(
  session: WriteSession,
  made: AccountOpportunity,
  ctx: TransactionContext,
  address?: TestAddress,
): Promise<ChainCheck[]> {
  const checks: ChainCheck[] = await verifyAccount(session, made.accountId, made.names.account, address);

  const opp = await session.readBack<{
    Name: string;
    AccountId: string;
    Pricebook2Id: string | null;
    RecordTypeId?: string | null;
    CurrencyIsoCode?: string | null;
  }>("Opportunity", made.opportunityId, [
    "Name",
    "AccountId",
    "Pricebook2Id",
    ...(ctx.recordTypes?.Opportunity ? ["RecordTypeId"] : []),
    // Only when the run asked for one: an org without multi-currency has no such field to read.
    ...(ctx.currency ? ["CurrencyIsoCode"] : []),
  ]);
  checks.push({
    ...compareName("1", "Opportunity", made.names.opportunity, opp?.Name),
    decidedBy: "test",
  });
  const rtRow = recordTypeCheck("1", "Opportunity", ctx, opp?.RecordTypeId);
  if (rtRow) checks.push(rtRow);
  checks.push(
    compareRef("1", "Opportunity is on the Account", made.names.account, made.accountId, opp?.AccountId),
  );
  // ── ONE price-book row, not two ──
  //
  // There used to be a pair: "has a Price Book | any | <id>" followed by "is the resolved one". The
  // first is SUBSUMED by the second — a book that is the resolved one is a book — so the pair was one
  // event reported twice, which is the same fold this project already applies to priced findings.
  //
  // Removing the weaker row costs no coverage: an Opportunity with no book fails this one on
  // `not linked`, which says more than `expected: any` ever did.
  //
  // Reported by NAME. `pricebookName` sits on the context precisely because resolving it twice is how
  // the two halves of one fact come to disagree (see context.ts), so the name is already in hand and
  // this costs no extra call to the org.
  checks.push(
    compareRef(
      "1",
      "Opportunity price book",
      ctx.pricebookName ?? ctx.pricebookId,
      ctx.pricebookId,
      opp?.Pricebook2Id,
    ),
  );
  // The currency the ORG kept, not the one sent: org automation can overwrite it, and a mismatch left here
  // surfaces three steps later as a line insert the platform refuses with no hint of where it started.
  if (ctx.currency) checks.push(compare("1", "Opportunity currency", ctx.currency, opp?.CurrencyIsoCode ?? undefined));
  return checks;
}

// ══ step 2 — the Quote ══

export interface QuoteMade {
  quoteId: string;
  name: string;
  /**
   * The address the quote ENDED UP with, and how it got there. `undefined` when the run bound no
   * address at all.
   *
   * `inherited` — the platform copied the Account's address onto the quote by itself.
   * `set` — it did not, so the tool wrote it onto the quote. Either way the quote is bound; the
   *         report says WHICH, because "the platform does this for you" is exactly the kind of claim
   *         that turns out to be UI-only and nobody notices until it is load-bearing.
   * `entered` — the UI door typed it on the create form, whatever the form started with.
   */
  address?: { value: TestAddress; how: "inherited" | "set" | "entered" };
  /**
   * The price book this run ASKED FOR, recorded at the moment the quote was created.
   *
   * Carried on the record rather than passed into `verifyQuote` as a second argument, because it is a
   * fact about what was requested and the verify's job is to measure the org against it. A verify that
   * can only compare the quote with its own Opportunity cannot see the case where both of them hold a
   * book nobody asked for — which is exactly the case that hid a whole price book from testing.
   */
  pricebookId?: string;
  /**
   * WHICH call put the price book on the quote.
   *
   * Only the create can know: by the time `verify` reads the record it carries the right book either
   * way. Reported only when it took a SECOND call — the row exists to name an anomaly, not to confirm
   * that the ordinary thing happened.
   */
  pricebookAppliedBy?: "the create itself" | "a second call, because the insert did not keep it";
  /** The currency this run ASKED FOR — carried for the same reason as `pricebookId`. Absent → none was asked. */
  currency?: string;
}

export interface CreateQuoteInput extends ChainNaming {
  opportunityId: string;
  /**
   * Extra fields for the Quote, supplied by the CALLER — in practice an engagement scenario. This is
   * how a client-specific field reaches the record without Zone A ever naming it. The case it was
   * built for: an org whose document generation renders a custom contract-term field with its own
   * picklist of allowed durations — a field that exists on exactly one org, so naming it HERE would be
   * the leak this parameter exists to avoid.
   */
  quoteFields?: Record<string, unknown>;
}

export async function createQuote(
  session: WriteSession,
  input: CreateQuoteInput,
): Promise<QuoteMade> {
  const { ctx, naming, runShort, now, method, scenario, opportunityId } = input;
  const name = naming.testDataName({
    kind: "quote",
    method,
    now,
    runShort,
    ...(scenario ? { scenario } : {}),
  });

  // The Quote's price book must be the Opportunity's: a quote priced from a different book than the
  // deal it belongs to is a defect that only surfaces at line level, several steps later.
  //
  // `SalesTransactionTypeId` is absent unless a caller named one — the org's own quotes never carry
  // it and the build author's instruction is "do not touch it" (see context.ts).
  //
  // One limit of doing this over the API, stated because it will matter at step 11: in the UI a
  // Quote is created by the "New Quote" button, and an Order by a "Create Order" BUTTON that is a
  // screen flow doing more than an insert. A REST create is NOT equivalent to that button even for the
  // Quote — see the price-book re-apply below, which is precisely a thing the button does and the
  // insert does not. For the Order the gap will be larger still.
  const quoteId = await session.create(
    "Quote",
    {
      Name: name,
      OpportunityId: opportunityId,
      Pricebook2Id: ctx.pricebookId,
      // The line-level failure this prevents, measured: an entry in one currency cannot be added to a
      // Quote carrying the org's default, and the error arrives several steps later rather than here.
      // Absent → the org default, which is every run's behaviour up to now.
      ...(ctx.currency ? { CurrencyIsoCode: ctx.currency } : {}),
      ...(ctx.salesTransactionTypeId ? { SalesTransactionTypeId: ctx.salesTransactionTypeId } : {}),
      ...(ctx.quoteRecordTypeId ? { RecordTypeId: ctx.quoteRecordTypeId } : {}),
      ...(input.quoteFields ?? {}),
    },
    { Name: name },
  );

  // ── The price book is APPLIED AGAIN, because the insert does not keep it ──
  //
  // Measured on a live org, and it is the reason a whole price book could not be tested:
  // `Quote.Pricebook2Id` is `createable: true`, it is sent on the insert, the parent Opportunity holds
  // the wanted book — and the created Quote comes back carrying the STANDARD book. Salesforce accepts
  // the field and stores something else. The same value applied by an UPDATE sticks.
  //
  // Consequences, both measured: a collection through a non-standard book failed every product at the
  // line step with `the price book entry is in a different price book than the one assigned to the
  // Quote`, and it was invisible for as long as the only book in use happened to BE the standard one.
  //
  // Read first, write only on a mismatch: an unconditional second call would hide whether the platform
  // ever honours the insert, and the day it starts we would never learn.
  const afterInsert = await session.readBack<{ Pricebook2Id: string | null }>("Quote", quoteId, [
    "Pricebook2Id",
  ]);
  // Which call actually put the book there — recorded because `verify` cannot re-derive it: by then the
  // record carries the right book either way. Only the CREATE knows whether it took two calls.
  let pricebookAppliedBy: "the create itself" | "a second call, because the insert did not keep it" =
    "the create itself";
  if (ctx.pricebookId && afterInsert?.Pricebook2Id !== ctx.pricebookId) {
    // Allowed without a stated reason: this session created the record, which is exactly the case the
    // update guard exists to distinguish from touching someone else's data.
    await session.update("Quote", quoteId, { Pricebook2Id: ctx.pricebookId });
    pricebookAppliedBy = "a second call, because the insert did not keep it";
  }

  // ── Bind the quote to its address, and find out who did it ──
  //
  // The Account already carries it (step 1). Whether a quote inserted over REST inherits it is a
  // platform behaviour this tool must not assume: in the UI the "New Quote" button is a flow that
  // copies the account address, and a plain REST insert is not that button. So: read the quote, and
  // write the address only if it did not arrive on its own. The alternative — always writing it —
  // would make "the quote carries the account's address" a comparison between two of our own writes.
  let address: QuoteMade["address"];
  if (input.address) {
    const got = await session.readBack<Record<string, string | null>>("Quote", quoteId, [
      "BillingStreet",
      "BillingCity",
      "BillingState",
      "BillingPostalCode",
      "BillingCountry",
    ]);
    if (got?.["BillingStreet"]) {
      address = { value: addressFromRow(got)!, how: "inherited" };
    } else {
      await session.update("Quote", quoteId, billingFields(input.address));
      address = { value: input.address, how: "set" };
    }
  }

  return {
    quoteId,
    name,
    ...(address ? { address } : {}),
    ...(ctx.pricebookId ? { pricebookId: ctx.pricebookId } : {}),
    pricebookAppliedBy,
    ...(ctx.currency ? { currency: ctx.currency } : {}),
  };
}

/** Verify step 2: "Quote created and linked to the Opportunity". */
export async function verifyQuote(
  session: WriteSession,
  made: QuoteMade,
  opportunityId: string,
): Promise<ChainCheck[]> {
  const checks: ChainCheck[] = [];
  const quote = await session.readBack<{
    Name: string;
    OpportunityId: string;
    Pricebook2Id: string | null;
    Status: string;
    BillingStreet: string | null;
    BillingCity: string | null;
    BillingState: string | null;
    BillingPostalCode: string | null;
    BillingCountry: string | null;
    CurrencyIsoCode?: string | null;
  }>("Quote", made.quoteId, [
    "Name",
    "OpportunityId",
    "Pricebook2Id",
    "Status",
    "BillingStreet",
    "BillingCity",
    "BillingState",
    "BillingPostalCode",
    "BillingCountry",
    ...(made.currency ? ["CurrencyIsoCode"] : []),
  ]);

  checks.push({ ...compareName("2", "Quote", made.name, quote?.Name), decidedBy: "test" });
  // The Quote inherits its Opportunity's currency, so step 1's row usually names the cause first. This one
  // is the gate the line step depends on: the chosen entries are in `made.currency`, and the platform refuses
  // a line whose entry currency differs from the Quote's.
  if (made.currency) checks.push(compare("2", "Quote currency", made.currency, quote?.CurrencyIsoCode ?? undefined));

  // `Name` is read alongside the book, and only so the row below can NAME the record instead of printing
  // a pair of 18-character keys. One read, two uses — a second round trip for a label would be worse
  // than the label is worth.
  const opp = await session.readBack<{ Name: string; Pricebook2Id: string | null }>(
    "Opportunity",
    opportunityId,
    ["Name", "Pricebook2Id"],
  );
  checks.push(
    compareRef(
      "2",
      "Quote is on the Opportunity",
      opp?.Name ?? "the Opportunity",
      opportunityId,
      quote?.OpportunityId,
    ),
  );
  // An Opportunity with NO price book is not a mismatch: the UI door leaves it unset when the org's page
  // offers no Price Book field, and the price book is then chosen on the Quote. Step 1 owns the assertion
  // about the Opportunity's own book (and the API door always sets it), so here the row says what happened
  // instead of failing a comparison with nothing on one side.
  if (opp && !opp.Pricebook2Id) {
    checks.push({
      step: "2",
      what: "Quote price book matches the Opportunity's",
      status: "INFO",
      expected: "—",
      actual: `the Opportunity carries no price book; the Quote's is ${quote?.Pricebook2Id ?? "—"}`,
    });
  } else checks.push(
    compare("2", "Quote price book matches the Opportunity's", opp?.Pricebook2Id, quote?.Pricebook2Id),
  );
  // ── And that it is the book the CONTEXT asked for, which is a strictly stronger claim ──
  //
  // The check above is internal consistency: it passes whenever the two records agree, INCLUDING the
  // case where both hold the standard book while the run was asked for another one. That is not a
  // hypothetical — it is how a whole price book went untested. The child run resolved its own context,
  // never received the chosen book, created both records against the standard one (so this pair agreed),
  // and the mismatch only surfaced at the line step, where the chosen ENTRIES belonged to a different
  // book. This row is the one that would have named it at step 2.
  //
  // It is also the assertion that guards the re-apply in `createQuote`: the day the platform starts
  // honouring `Pricebook2Id` on insert, or stops honouring the update, this says so.
  // ── Reported ONLY when the platform needed a second call ──
  //
  // On the ordinary path this row would say "the create itself" on every run for ever, which is a line
  // confirming that nothing unusual happened. The row exists to NAME an anomaly: the platform accepting
  // `Pricebook2Id` on insert and storing another book. When that happens a reader needs to know the tool
  // corrected it, because it means the quote was briefly on the wrong book.
  if (made.pricebookAppliedBy === "a second call, because the insert did not keep it") {
    checks.push({
      step: "2",
      what: "Quote price book applied by",
      status: "INFO",
      actual: made.pricebookAppliedBy,
    });
  }

  // Skipped rather than asserted when the run recorded no book: an older caller that did not carry one
  // must not produce a FAIL against `undefined`, which would say the org is wrong about a question
  // nobody asked.
  if (made.pricebookId) {
    checks.push(
      compare("2", "Quote price book is the resolved one", made.pricebookId, quote?.Pricebook2Id),
    );
  }

  // Not asserted: the starting status is the org's own default and this base has no business
  // declaring what it should be. Recorded because a later step (approval) moves it, and the run that
  // establishes the starting point is the one that should say what it was.
  checks.push({
    step: "2",
    what: "Quote status at creation",
    status: "INFO",
    actual: quote?.Status ?? "—",
  });

  // ── The address the quote is bound to ──
  //
  // Read from the ORG, not from what the run believes it wrote — the whole point of a verify. The
  // check is unconditional in one direction: if this run bound an address, the quote must carry it.
  // A quote that "should have" an address and does not is the failure the owner asked the report to
  // make visible, and leaving it as INFO would be the green-report-with-no-claim trap again.
  const onQuote = addressFromRow(quote ?? undefined);
  if (made.address) {
    // ── ONE address row, carrying HOW it arrived ──
    //
    // There were two: the address, then an INFO row saying whether the platform copied it or the tool
    // wrote it. Both are about one field, and a reader met the same address twice in a row — the second
    // time as a sentence with no value in it.
    //
    // The provenance is not dropped, because it is the part that could change under us: the day the
    // platform stops copying the Account's address, this is what says so. It is a PARENTHETICAL on the
    // value it describes, which is where a reader can use it.
    const arrived =
      made.address.how === "inherited"
        ? "inherited from the Account by the platform"
        : made.address.how === "entered"
          ? "entered on the create form by the test"
          : "set by the test — the platform did not copy the Account's";
    const want = addressLine(made.address.value);
    const got = addressLine(onQuote);
    checks.push({
      ...compare("2", "Quote address", want, got),
      // Only on the PASS: on a mismatch the value is the finding and a note about how the wrong value
      // arrived is a distraction from it.
      ...(want === got ? { actual: `${got} (${arrived})` } : {}),
    });
  } else {
    // No address requested. Stated rather than silent: "this quote is bound to no address" is a fact
    // a reader of a locations-free run needs, and its absence reads like an omission.
    checks.push({
      step: "2",
      what: "Quote address",
      status: "INFO",
      actual: addressLine(onQuote) || "none — this run bound no address",
    });
  }
  return checks;
}
