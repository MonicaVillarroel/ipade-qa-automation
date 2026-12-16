// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: the integration log object and its fields (`Example_Integration_Log__c`, `Example_Status__c`, `Example_Message__c`, `Example_Type__c`).
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// Activating an order and reading what the org's fulfilment (Dynamic Revenue Orchestrator: FulfillmentPlan,
// FulfillmentStep) did with it. Walked by hand as the connected admin. See order.md.
//
// Activation CAN REACH OUTSIDE THE ORG. Example (invented): an org might run a flow on activation that submits the
// order to an orchestration plan with a step '<Send to provisioning system>', an Apex callout that writes a row into
// a custom log object. Read what activation starts in your org before the first press; the action returns the log
// rows (when your org has such a log) so the report can say what went out.

import type { Run } from "@kit";
import { screenMessages } from "./quote-lines";
import { openOrder } from "./order";
import { pressAt, shotOf } from "./marks";
import type { Locator } from "playwright";

export interface PlanStep {
  Name: string;
  State: string;
  StepType: string | null;
  ExecutionMessage: string | null;
}
export interface Activated {
  order: { Status: string; ActivatedDate: string | null; OrchestrationSbmsStatus: string | null; FulfillmentPlanId: string | null; ContractId: string | null; Contract: { Status: string } | null };
  steps: PlanStep[];
  /** The callout's rows in the org's integration log for this order (status and the first words of the message). */
  log: Array<{ Id: string; Name: string; status: string | null; message: string }>;
  messages: string[];
}

/**
 * Order page → the path's "Mark Status as Complete" (Draft → Activated). Waits for the status, then for the
 * fulfilment plan to come to rest (every step Completed, or one failed, or `settleMs` passed). Ledgers the plan and
 * the callout's log rows, which the order's deletion does not take with it.
 */
export async function activateOrder(run: Run, o: { orderId: string; settleMs?: number }): Promise<Activated> {
  const page = run.page;
  const read = async () =>
    (await run.soql<Activated["order"]>(`SELECT Status, ActivatedDate, OrchestrationSbmsStatus, FulfillmentPlanId, ContractId, Contract.Status FROM Order WHERE Id = '${o.orderId}'`))[0]!;
  const stepsOf = (planId: string) => run.soql<PlanStep>(`SELECT Name, State, StepType, ExecutionMessage FROM FulfillmentStep WHERE FulfillmentPlanId = '${planId}' ORDER BY Name`);
  await openOrder(run, o.orderId);
  const path = page.locator(".slds-path:visible").first();
  await shotOf(run, "the draft order, before activation", { at: path.getByRole("button", { name: "Mark Status as Complete" }), label: "next: Mark Status as Complete", kind: "expect" });
  let order = await read();
  let steps: PlanStep[] = [];
  const messages: string[] = [];
  const log: Activated["log"] = [];
  try {
    await run.click(path.getByRole("button", { name: "Mark Status as Complete" }), "Mark Status as Complete (Draft → Activated)");
    await page.waitForTimeout(2_500);
    messages.push(...(await screenMessages(run)));
    const until = Date.now() + (o.settleMs ?? 90_000);
    while (Date.now() < until) {
      order = await read();
      if (order.FulfillmentPlanId) {
        steps = await stepsOf(order.FulfillmentPlanId);
        const rest = steps.length > 0 && (steps.every((s) => s.State === "Completed") || steps.some((s) => /Fail/i.test(s.State)));
        if (order.Status === "Activated" && rest) break;
      } else if (messages.some((m) => /error|couldn|can.t|required/i.test(m)) && order.Status !== "Activated") break;
      await page.waitForTimeout(2_500);
    }
  } finally {
    order = await read();
    if (order.FulfillmentPlanId) await run.created("FulfillmentPlan", order.FulfillmentPlanId);
    // PLACEHOLDER: `Example_Integration_Log__c`, its fields and '<Your log type>' are invented names for an org's own
    // integration log whose message holds the order's Id. Put your org's log, if it has one; with none, delete this
    // block (and `log`). A log written by a plan step comes after the step: give it a moment.
    for (let i = 0; i < 4 && !log.length; i++) {
      const rows = await run.soql<{ Id: string; Name: string; Example_Status__c: string | null; Example_Message__c: string | null }>(
        "SELECT Id, Name, Example_Status__c, Example_Message__c FROM Example_Integration_Log__c WHERE Example_Type__c = '<Your log type>' AND CreatedDate = TODAY ORDER BY CreatedDate DESC LIMIT 20",
      );
      for (const r of rows.filter((x) => (x.Example_Message__c ?? "").includes(o.orderId))) log.push({ Id: r.Id, Name: r.Name, status: r.Example_Status__c, message: (r.Example_Message__c ?? "").slice(0, 400) });
      if (!log.length && order.Status === "Activated") await page.waitForTimeout(3_000);
      else break;
    }
    // The log rows are not taken by the order's deletion: they are ledgered.
    for (const l of log) await run.created("Example_Integration_Log__c", l.Id, { Name: l.Name });
  }
  await run.settled();
  await shotOf(run, `the order after Mark Status as Complete: ${order.Status}`, { at: path, label: `the order's status: ${order.Status}`, kind: "pass", place: "below" });
  return { order, steps, log, messages: [...new Set(messages)] };
}

/** Order page → Decomposition Details tab: the fulfilment plan's state as the page words it ("In Progress"). */
export async function decompositionTab(run: Run, orderId: string): Promise<string> {
  const page = run.page;
  await openOrder(run, orderId);
  await run.click(page.getByRole("tab", { name: "Decomposition Details", exact: true }).last(), "Decomposition Details tab");
  const panel = page.locator('[role="tabpanel"]:visible').last();
  await panel.getByText("Fulfillment Plan", { exact: false }).first().waitFor({ timeout: 45_000 }).catch(() => {});
  await run.settled();
  return (await panel.innerText()).replace(/\s+/g, " ").slice(0, 400);
}

export interface AssetRow {
  Id: string;
  Name: string;
  Product2: { ProductCode: string } | null;
  CurrentQuantity: number | null;
}

/** The assets of a customer and of its child accounts, as the org holds them. */
export const assetsOf = (run: Run, accountId: string, keepAs?: string) => {
  const q = `SELECT Id, Name, Product2.ProductCode, CurrentQuantity FROM Asset WHERE AccountId = '${accountId}' OR Account.ParentId = '${accountId}' ORDER BY Name`;
  return keepAs ? run.snap<AssetRow>(keepAs, q) : run.soql<AssetRow>(q);
};

/** Account page → Assets tab; returns the tab's first heading ("Managed Assets (0)"). */
export async function accountAssetsTab(run: Run, accountId: string): Promise<string> {
  const page = run.page;
  await run.goto(run.recordPath("Account", accountId));
  await run.settled();
  await run.click(page.getByRole("tab", { name: "Assets", exact: true }).last(), "Assets tab");
  const heading = page.locator('[role="tabpanel"]:visible').last().getByText(/Managed Assets \(\d+\)/).first();
  await heading.waitFor({ timeout: 45_000 });
  await run.settled();
  return (await heading.innerText()).trim();
}

/**
 * Fulfilment plan page → the named step's menu (the round arrow on its card) → Complete. This is how a failed step
 * is passed by hand: the plan then goes on with its next steps. The card's buttons sit under the plan's canvas and
 * do not take a locator click: the arrow is pressed by its place on screen, a second time when the first press only
 * selects the card. Waits until every step of the plan is Completed.
 */
export async function completeStepByHand(run: Run, o: { planId: string; stepName: string }): Promise<{ steps: PlanStep[]; pressed: boolean }> {
  const page = run.page;
  const stepsOf = () => run.soql<PlanStep>(`SELECT Name, State, StepType, ExecutionMessage FROM FulfillmentStep WHERE FulfillmentPlanId = '${o.planId}' ORDER BY Name`);
  await run.goto(run.recordPath("FulfillmentPlan", o.planId));
  const title = page.getByText(o.stepName, { exact: true }).first();
  await title.waitFor({ timeout: 60_000 });
  await run.settled();
  await shotOf(run, `Orchestration plan: the step "${o.stepName}" before it is completed by hand`, { at: title, label: `the step "${o.stepName}" as the plan shows it`, kind: "expect" });
  const box = await title.boundingBox();
  const arrows = page.locator('button[title="Show menu"], button:has-text("Show menu")');
  let arrow: Locator | null = null;
  for (let i = 0; i < (await arrows.count()); i++) {
    const b = await arrows.nth(i).boundingBox();
    if (b && box && Math.abs(b.y - box.y) < 25 && b.x > box.x && b.x < box.x + 330) { arrow = arrows.nth(i); break; }
  }
  if (!arrow) throw new Error(`the plan page shows no menu arrow on the card of step "${o.stepName}"`);
  const complete = page.getByRole("menuitem", { name: "Complete", exact: true }).last();
  for (let press = 0; press < 3 && !(await complete.isVisible().catch(() => false)); press++) {
    await pressAt(run, arrow!, `the menu of the step "${o.stepName}"`);
    await page.waitForTimeout(1_500);
  }
  if (!(await complete.isVisible().catch(() => false))) throw new Error(`the menu of step "${o.stepName}" does not offer Complete`);
  await shotOf(run, `the menu of the step "${o.stepName}": Retry, Complete`, { at: complete, label: "next: Complete", kind: "expect" });
  await run.click(complete, `Complete (the step "${o.stepName}", by hand)`);
  const until = Date.now() + 90_000;
  let steps = await stepsOf();
  while (Date.now() < until && !steps.every((s) => s.State === "Completed")) {
    await page.waitForTimeout(2_500);
    steps = await stepsOf();
  }
  await run.goto(run.recordPath("FulfillmentPlan", o.planId));
  await title.waitFor({ timeout: 60_000 });
  await run.settled();
  await shotOf(run, `Orchestration plan after Complete: ${steps.map((s) => `${s.Name} ${s.State}`).join(", ")}`, { at: title, label: `the step "${o.stepName}" after Complete`, kind: "pass" });
  return { steps, pressed: true };
}
