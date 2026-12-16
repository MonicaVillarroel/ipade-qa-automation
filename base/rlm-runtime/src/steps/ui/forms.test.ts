import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { BrowserDriver } from "@rlm/contracts";
import type { TransactionContext } from "../../context";
import type { FlowContext } from "../step";
import { chooseRecordTypeIfAsked } from "./forms";

// ══════════════════════════════════════════════════════════
// ── The record-type chooser answers with the RESOLVED type ──
// ══════════════════════════════════════════════════════════
//
// The defect these pin: the chooser used to click Next on whatever was pre-selected, so a scenario naming a
// non-default type got that type on the API door and the default on the UI door. Every negative case below
// asserts on a token only the refusal can produce — the resolved NAME inside the error.

/** A chooser screen offering `radios`, pre-selecting the first; records what was clicked. */
function chooser(radios: string[]) {
  const clicked: string[] = [];
  let checked = radios[0];
  const browser = {
    isButtonVisible: async (name: string) => name === "Next",
    clickButton: async (name: string) => {
      clicked.push(name);
      return true;
    },
    // Like the real driver: the accessible name is "<type> <description>", and `leading` demands ONE radio
    // whose name begins with the label as a whole phrase.
    selectRadio: async (label: string, opts: { leading?: boolean } = {}) => {
      const hits = radios.filter((r) =>
        opts.leading ? r === label || r.startsWith(`${label} `) : `${r} ${r} description`.includes(label),
      );
      if (hits.length === 0 || (opts.leading && hits.length !== 1)) return false;
      checked = hits[0];
      return true;
    },
    visibleText: async () => `New Opportunity Select a record type ${radios.join(" ")} Cancel Next`,
    screenshot: async () => null,
  };
  return { browser: browser as unknown as BrowserDriver, clicked, checked: () => checked };
}

function flow(recordTypes: TransactionContext["recordTypes"]): FlowContext {
  return {
    ctx: {
      stageName: "Open",
      closeDate: "2026-10-25",
      pricebookId: "01s",
      ...(recordTypes ? { recordTypes } : {}),
      resolvedFrom: { "Opportunity.RecordTypeId": 'named "Enterprise"' },
    },
    scenario: {},
    produced: {},
  } as unknown as FlowContext;
}

// Measured order on a real chooser: the name that CONTAINS the wanted one comes first in the DOM.
const OFFERED = ["Channel", "Regional Enterprise", "Enterprise", "Renewal"];

test("chooser — picks the resolved type, not the pre-selected default, then clicks Next", async () => {
  const c = chooser(OFFERED);
  const f = flow({ Opportunity: { id: "012DS", name: "Enterprise", offered: OFFERED } });
  assert.equal(await chooseRecordTypeIfAsked(f, c.browser, "Opportunity", "Save", 1000), true);
  assert.equal(c.checked(), "Enterprise");
  assert.deepEqual(c.clicked, ["Next"]);
});

test("chooser — refuses BY NAME when the screen does not offer the resolved type, and never clicks Next", async () => {
  const c = chooser(["Channel", "Regional Enterprise", "Renewal"]);
  const f = flow({ Opportunity: { id: "012DS", name: "Enterprise", offered: OFFERED } });
  await assert.rejects(
    () => chooseRecordTypeIfAsked(f, c.browser, "Opportunity", "Save", 1000),
    /does not offer "Enterprise"/,
  );
  assert.deepEqual(c.clicked, [], "a refused chooser must not be answered with the pre-selection");
});

test("chooser — a type that merely CONTAINS the wanted name is not chosen (the measured trap)", async () => {
  const c = chooser(OFFERED);
  const f = flow({ Opportunity: { id: "012DS", name: "Enterprise", offered: OFFERED } });
  await chooseRecordTypeIfAsked(f, c.browser, "Opportunity", "Save", 1000);
  assert.notEqual(c.checked(), "Regional Enterprise", "a substring match takes the first radio in the DOM");
  assert.equal(c.checked(), "Enterprise");
});

test("chooser — refuses when another offered type BEGINS with the wanted name", async () => {
  const offered = ["Enterprise", "Enterprise Renewal"];
  const c = chooser(offered);
  const f = flow({ Opportunity: { id: "012DS", name: "Enterprise", offered } });
  await assert.rejects(
    () => chooseRecordTypeIfAsked(f, c.browser, "Opportunity", "Save", 1000),
    /another offered record type begins with "Enterprise" \("Enterprise Renewal"\)/,
  );
  assert.deepEqual(c.clicked, []);
});

test("chooser — refuses when describe resolved no type for the object but the page asks for one", async () => {
  const c = chooser(OFFERED);
  await assert.rejects(
    () => chooseRecordTypeIfAsked(flow(undefined), c.browser, "Opportunity", "Save", 1000),
    /describe offered no record type for Opportunity/,
  );
  assert.deepEqual(c.clicked, []);
});

test("chooser — absent chooser: the form's Save decides, nothing is clicked", async () => {
  const browser = {
    isButtonVisible: async (name: string) => name === "Save",
    clickButton: async () => assert.fail("nothing may be clicked"),
  } as unknown as BrowserDriver;
  const f = flow({ Opportunity: { id: "012DS", name: "Enterprise", offered: OFFERED } });
  assert.equal(await chooseRecordTypeIfAsked(f, browser, "Opportunity", "Save", 1000), false);
});
