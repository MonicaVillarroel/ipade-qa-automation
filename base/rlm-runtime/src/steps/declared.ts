// ══════════════════════════════════════════════════════════
// ── What the base's steps declare, stated once ─────────────
// ══════════════════════════════════════════════════════════
//
// Two kinds of thing are said here rather than inside a step, and for one reason each.
//
// A LOGICAL step's `key` and `what` are one statement shared by its doors. Written twice — once in the
// API file, once in the UI file — they are two sentences that drift, and the catalogue would then have
// to pick one. So each door spreads the same value.
//
// A scenario FIELD read by several implementations (the address, the products, a caption two pages
// share) has one meaning. Declared per reader it becomes several descriptions of one datum.
//
// Nothing here is read to decide behaviour. A step reads its scenario exactly as it did before this
// file existed; these are the words the catalogue prints.

import type { StepParam } from "./step";

/** `key` + `what` of each logical step in the base. Spread into BOTH doors of the step. */
export const LOGICAL = {
  accountOpportunity: {
    key: "account-opportunity.create",
    what:
      "Creates a new test Account and a new Opportunity on it; through the browser it can instead put the " +
      "Opportunity on an Account that already exists, when the scenario says so. The starting point of a " +
      "flow: it needs nothing from an earlier step.",
  },
  quote: {
    key: "quote.create",
    what: "Creates a Quote on the Opportunity that an earlier step of the same run made.",
  },
  locations: {
    key: "locations.upload",
    what:
      "Adds the scenario's locations (sites) to the Quote made earlier in the run, as recipients of its " +
      "lines. Skipped, and reported as skipped, when the scenario has no sites.",
  },
  products: {
    key: "products.add",
    what:
      "Puts the scenario's products on the Quote made earlier in the run and prices it. Skipped, and " +
      "reported as skipped, when the scenario names no products.",
  },
  sync: {
    key: "quote.sync",
    what:
      "Syncs the Quote made earlier in the run to its Opportunity, so the platform copies the quote's " +
      "lines onto the Opportunity.",
  },
  order: {
    key: "order.create",
    what:
      "Re-prices the Quote made earlier in the run and creates an Order from it. Skipped when no " +
      "product line was placed.",
  },
  fulfillment: {
    key: "order.submit",
    what:
      "Activates the Order made earlier in the run and submits it for fulfillment. After the run the " +
      "Order is put back to Draft, because an activated Order cannot be deleted.",
  },
  assets: {
    key: "assets.await",
    what:
      "Waits for the platform to turn the fulfilled Order into Assets and checks them. It only reads: the " +
      "Assets are a consequence of submitting the Order, which is another step.",
  },
} as const;

/** A caption or label a UI step looks for on the page, which an org may word differently. */
export const caption = (name: string, of: string): StepParam => ({
  name,
  type: "text",
  required: false,
  meaning: `${of}, for an org that words it differently`,
});

/** Scenario fields with one meaning wherever they are read. */
export const FIELD = {
  address: {
    name: "address",
    type: "address (street, city, state, postalCode, country)",
    required: false,
    meaning: "The address put on the Account and on the Quote; without it the records carry none",
  },
  fieldValues: {
    name: "fieldValues",
    type: "map of object → (field → value)",
    required: false,
    meaning:
      "Values the engagement declares for fields the org's own create form requires, keyed by object " +
      "API name",
  },
  quoteFields: {
    name: "quoteFields",
    type: "map of field API name → value",
    required: false,
    meaning: "The engagement's own fields to set on the Quote",
  },
  sites: {
    name: "sites",
    type: "list of location rows",
    required: true,
    meaning: "The locations to add to the Quote; the step is skipped when there are none",
  },
  sitesSource: {
    name: "sitesSource",
    type: "text",
    required: false,
    meaning: "Where the location rows came from (a fixture, a form) — named in records and messages",
  },
  sitesFile: {
    name: "sitesFile",
    type: "file path",
    required: true,
    meaning:
      "The CSV file the page uploads. The UI adds locations only by uploading a file, so rows without " +
      "one are refused by name",
  },
  products: {
    name: "products",
    type: "list of product choices (selected from the org's captured catalog)",
    required: true,
    meaning: "The products to put on the Quote; the step is skipped when there are none",
  },
  lightningApp: {
    name: "lightningApp",
    type: "text",
    required: false,
    meaning:
      "The Lightning app whose pages a UI run opens. Comes from the org config, not from the scenario",
  },
  saveCaption: caption("saveCaption", "Caption of the Save button on a create form"),
  repriceCaption: caption("repriceCaption", "Caption of the button that re-prices the Quote"),
  locationsTabCaption: caption("locationsTabCaption", "Caption of the Locations tab on the Quote page"),
  locationsUploadCaption: caption(
    "locationsUploadCaption",
    "Caption of the button that adds locations from a file",
  ),
} as const satisfies Record<string, StepParam>;
