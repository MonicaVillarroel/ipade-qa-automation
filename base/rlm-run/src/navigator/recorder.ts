// ── A browser driver that writes down every call made through it — and changes none ──
//
// The decorator is the record of a trip: which acts the tool made, in which step, and what the page
// answered. It sits on the port (`BrowserDriver`), so it sees a step's calls and a navigator's calls
// alike and cannot tell a Playwright driver from a test fake.
//
// It must be invisible to the run. The result of every call is returned untouched and every throw is
// rethrown as it was — `SessionRefusedError` above all, which the runner recognises by a field on the
// object. A recorder that wrapped errors would turn "the org ended the session" into a product FAIL.

import type { BrowserDriver, NavActor, WalkEntry } from "@rlm/contracts";
import { isNegative } from "./looks";

/** Methods whose arguments are never written: a user switch carries who is being impersonated. */
const ARGS_NOT_RECORDED = new Set(["switchUser"]);

/** A result worth keeping whole is small; a page's text is not, and the walk is not a page dump. */
function brief(result: unknown): unknown {
  if (typeof result === "string") return result.length > 200 ? `${result.slice(0, 200)}… (${result.length} chars)` : result;
  if (Array.isArray(result)) return result.length > 30 ? [...result.slice(0, 30), `… (${result.length} items)`] : result;
  return result;
}

export interface RecorderOptions {
  write(entry: WalkEntry): void;
  /** The flow step executing right now, when one is. */
  currentStep(): string | null;
  now?: () => number;
  /** The walk's line numbers, when several recorders write one walk. Absent → this recorder counts alone. */
  nextSeq?: () => number;
}

/**
 * Wrap `inner` so each call is written through `o.write`, attributed to `by`.
 *
 * `switchUser` exists on the result exactly when it exists on `inner`: the port makes that method
 * optional so a driver that cannot switch says so by its absence, and a wrapper that always defined it
 * would turn "cannot" into a call that fails later and elsewhere.
 */
export function recordingDriver(inner: BrowserDriver, by: NavActor, o: RecorderOptions): BrowserDriver {
  const now = o.now ?? Date.now;
  let own = 0;
  const nextSeq = o.nextSeq ?? (() => ++own);

  const record = <A extends unknown[], R>(method: string, call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const startedAt = now();
      const base = {
        seq: nextSeq(),
        at: new Date(startedAt).toISOString(),
        by,
        step: o.currentStep(),
        method,
        ...(ARGS_NOT_RECORDED.has(method) ? {} : { args: args as unknown[] }),
      };
      // Writing the record must never be able to change what the run sees.
      const write = (rest: Pick<WalkEntry, "outcome" | "result">): void => {
        try {
          o.write({ ...base, ...rest, ms: now() - startedAt });
        } catch {
          // A full disk loses a line of the walk, not the run.
        }
      };
      try {
        const result = await call(...args);
        write({ outcome: isNegative(result) ? "negative" : "ok", ...(method === "close" ? {} : { result: brief(result) }) });
        return result;
      } catch (e) {
        write({ outcome: "threw", result: e instanceof Error ? e.message : String(e) });
        throw e;
      }
    };

  const driver: BrowserDriver = {
    goto: record("goto", (path: string) => inner.goto(path)),
    clickButton: record("clickButton", (name: string) => inner.clickButton(name)),
    isButtonVisible: record("isButtonVisible", (name: string) => inner.isButtonVisible(name)),
    waitForButton: record("waitForButton", (name: string, timeoutMs: number) => inner.waitForButton(name, timeoutMs)),
    fillField: record("fillField", (label: string, value: string) => inner.fillField(label, value)),
    clickInSection: record("clickInSection", (section: string, button: string) => inner.clickInSection(section, button)),
    disabledInSection: record("disabledInSection", (section: string, button: string) =>
      inner.disabledInSection(section, button),
    ),
    selectOption: record("selectOption", (label: string, value: string) => inner.selectOption(label, value)),
    selectRadio: record("selectRadio", (label: string, opts?: { leading?: boolean }) => inner.selectRadio(label, opts)),
    optionsOf: record("optionsOf", (label: string) => inner.optionsOf(label)),
    selectLookup: record("selectLookup", (label: string, query: string) => inner.selectLookup(label, query)),
    clickCard: record("clickCard", (caption: string) => inner.clickCard(caption)),
    search: record("search", (label: string, query: string) => inner.search(label, query)),
    selectAllRows: record("selectAllRows", (name: string) => inner.selectAllRows(name)),
    waitForToast: record("waitForToast", (timeoutMs: number) => inner.waitForToast(timeoutMs)),
    visibleText: record("visibleText", () => inner.visibleText()),
    pathShows: record("pathShows", (status: string, timeoutMs: number) => inner.pathShows(status, timeoutMs)),
    uploadFile: record("uploadFile", (trigger: string, filePath: string) => inner.uploadFile(trigger, filePath)),
    screenshot: record("screenshot", (label: string) => inner.screenshot(label)),
    close: record("close", () => inner.close()),
  };
  if (inner.switchUser) {
    const switchUser = inner.switchUser.bind(inner);
    driver.switchUser = record("switchUser", (to: Parameters<NonNullable<BrowserDriver["switchUser"]>>[0]) => switchUser(to));
  }
  return driver;
}
