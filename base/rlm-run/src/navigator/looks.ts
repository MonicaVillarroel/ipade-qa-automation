// ── What a navigator may ask the browser for: to LOOK, and nothing else ──
//
// A paused run hands its helper the same port the steps drive (`BrowserDriver`), narrowed to the
// methods that read the page. The narrowing is the design, and the reason is the ledger: a record this
// tool creates is recorded when the org returns its Id to a STEP, and cleanup deletes by those Ids and
// no others. A press a helper made on its own would be in no ledger — and a caption alone does not say
// which control it reaches: the same word sits on a harmless dialog and on one that saves. So a helper
// cannot press, type, choose, upload, navigate, switch user or close. Not "should not": there is no
// name here that reaches any of those, and a name that is not here is refused before the driver is
// called.
//
// ── `optionsOf` is NOT a look, though it reads ──
//
// It answers a question about a picklist, and to answer it the real driver OPENS the picklist with a
// click and closes it with a key press. That moves focus and changes what is on the page — and can
// leave a list open if it fails half-way. "Reads a value" is not the test; "leaves the page as it was"
// is, and by that test it is an act. A step may call it. A helper may not.
//
// `pageSays` is the one look the port does not have by that name: "does the visible text contain
// this" — `visibleText` and a comparison, so it adds no way of touching the page either.

import type { BrowserDriver, WaitFor } from "@rlm/contracts";
import { mustNotBeStored } from "./scrub";

type Arg = "string" | "number";

interface Look {
  args: readonly Arg[];
  call(b: BrowserDriver, a: readonly unknown[]): Promise<unknown>;
}

const s = (a: readonly unknown[], i: number): string => a[i] as string;
const n = (a: readonly unknown[], i: number): number => a[i] as number;

/** Every look a command can name. A name that is not a key here is refused. */
export const LOOKS: Readonly<Record<string, Look>> = {
  visibleText: { args: [], call: (b) => b.visibleText() },
  screenshot: { args: ["string"], call: (b, a) => b.screenshot(s(a, 0)) },
  isButtonVisible: { args: ["string"], call: (b, a) => b.isButtonVisible(s(a, 0)) },
  pathShows: { args: ["string", "number"], call: (b, a) => b.pathShows(s(a, 0), n(a, 1)) },
  disabledInSection: { args: ["string", "string"], call: (b, a) => b.disabledInSection(s(a, 0), s(a, 1)) },
  pageSays: { args: ["string"], call: async (b, a) => (await b.visibleText()).includes(s(a, 0)) },
};

const look = (name: string): Look | undefined => (Object.prototype.hasOwnProperty.call(LOOKS, name) ? LOOKS[name] : undefined);

/** The port's own "it was not there": `false`, `null`, `0`, `appeared: false`. Never a failure by itself. */
export function isNegative(result: unknown): boolean {
  if (result === false || result === null || result === 0) return true;
  return typeof result === "object" && result !== null && (result as { appeared?: unknown }).appeared === false;
}

/** Why this look may not be made — or `null` when it may. */
export function refusalOf(name: string, args: readonly unknown[]): string | null {
  const callable = look(name);
  if (!callable) {
    return `"${name.slice(0, 40)}" is not something a navigator can ask for — it can look (${Object.keys(LOOKS).join(", ")}) and answer retry or fail; it cannot press, type or navigate`;
  }
  if (args.length !== callable.args.length) {
    return `"${name}" takes ${callable.args.length} argument(s) (${callable.args.join(", ") || "none"}), got ${args.length}`;
  }
  for (let i = 0; i < callable.args.length; i++) {
    const want = callable.args[i];
    const got = args[i];
    if (want === "string" ? typeof got !== "string" : typeof got !== "number" || !Number.isFinite(got)) {
      return `"${name}" argument ${i + 1} must be a ${want}`;
    }
  }
  if (mustNotBeStored(args)) {
    return `an argument of "${name}" looks like a credential or an authentication path — it is not carried out`;
  }
  return null;
}

/** Make a look `refusalOf` accepted. Throws whatever the driver throws. */
export function callLook(browser: BrowserDriver, name: string, args: readonly unknown[]): Promise<unknown> {
  return (LOOKS[name] as Look).call(browser, args);
}

/** Is this a wait condition this version reads — or why not. */
export function waitForRefusal(w: unknown): string | null {
  const v = w as Partial<WaitFor> | null;
  if (!v || typeof v !== "object" || (v.look !== "isButtonVisible" && v.look !== "pageSays") || typeof v.text !== "string" || !v.text) {
    return `a wait condition is { look: "isButtonVisible" | "pageSays", text }`;
  }
  if (mustNotBeStored(v.text)) return "the wait condition looks like a credential or an authentication path — it is not used";
  return null;
}

/** Read the condition once. */
export async function holds(browser: BrowserDriver, w: WaitFor): Promise<boolean> {
  return (await callLook(browser, w.look, [w.text])) === true;
}
