// Public surface of rlm-runtime — the module that WRITES, behind the safety gate.
//
// Everything able to change an org is reachable only through `WriteSession`, whose
// constructor is private: obtaining one runs both halves of the write gate.
export * from "./naming";
export * from "./apex";
export * from "./write";
export * from "./delete-guard";
export * from "./cleanup";
export * from "./context";
// The create-form plan: what a step must enter on the org's own form. Public because `npm run forms:verify`
// reads it as a gate — reached through this index, not by a path into the module.
export * from "./create-form";
export * from "./quote-chain";
export * from "./products";
export * from "./select-products";
export * from "./discovery-products";
export * from "./sync";
export * from "./approvals";
export * from "./orders";
export * from "./fulfillment";
export * from "./assets";
export * from "./recipients";
export * from "./steps/step";
export * from "./steps/standard";
// The step contract (what a step says about itself), the words the base's steps share, and the registry
// the catalogue and the entry points both read.
export * from "./steps/contract";
export * from "./steps/declared";
export * from "./steps/registry";
// UI-driven steps. Separate objects rather than a mode flag on the standard ones: a step is a value, and
// "click Save in a modal" and "POST an Account" share a NUMBER, not an implementation.
export * from "./steps/ui";
