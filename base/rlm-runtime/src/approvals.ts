// ══════════════════════════════════════════════════════════
// ── Approvals — standard platform, so Zone A ────────────────
// ══════════════════════════════════════════════════════════
//
// Submitting is usually a client's own button (an Apex service, a flow), so it lives in an engagement.
// ACTING on the resulting work item is pure platform: `ProcessInstanceWorkitem` and
// `POST /process/approvals/` are standard and documented, and every client with an approval process
// needs exactly this.
//
// ── The finding that makes single-user testing possible ──
//
// Measured on a real approval: the work item was assigned to **another user** and the API approval
// still succeeded, because a System Administrator may act on someone else's item. Without that, a
// one-user test run could submit and then be stuck — the approval half of the flow would be
// untestable without borrowing a second login.
//
// Named capabilities rather than a generic `post()`: a general POST on a session that can already
// write is a hole, and "approve this work item" is a reviewable thing to grant.

import type { WriteSession } from "./write";

export interface ApprovalWorkItem {
  id: string;
  processInstanceId: string;
  /** Who it is waiting on. Kept for the report — a run that approved someone else's item should say so. */
  actorId: string;
  status: string;
}

/**
 * Work items currently waiting on a record.
 *
 * `ProcessInstanceWorkitem` is the *pending* step; `ProcessInstanceStep` is history. Querying the
 * wrong one gives a completed step for an approval that never happened — the two look alike enough
 * that the mistake is silent.
 */
export async function pendingWorkItems(
  session: WriteSession,
  targetObjectId: string,
): Promise<ApprovalWorkItem[]> {
  const rows = await session.queryRows<{
    Id: string;
    ProcessInstanceId: string;
    ActorId: string;
    ProcessInstance: { Status?: string; TargetObjectId?: string } | null;
  }>(
    "SELECT Id, ProcessInstanceId, ActorId, ProcessInstance.Status, ProcessInstance.TargetObjectId " +
      `FROM ProcessInstanceWorkitem WHERE ProcessInstance.TargetObjectId = '${targetObjectId.replace(/'/g, "\\'")}'`,
  );
  return rows.map((r) => ({
    id: r.Id,
    processInstanceId: r.ProcessInstanceId,
    actorId: r.ActorId,
    status: r.ProcessInstance?.Status ?? "",
  }));
}

/** The approval process on a record, latest first — how a run tells Pending from Approved. */
export async function approvalProcesses(
  session: WriteSession,
  targetObjectId: string,
): Promise<Array<{ id: string; status: string; definitionName: string }>> {
  const rows = await session.queryRows<{
    Id: string;
    Status: string;
    ProcessDefinition: { DeveloperName?: string; Name?: string } | null;
  }>(
    "SELECT Id, Status, ProcessDefinition.DeveloperName, ProcessDefinition.Name " +
      `FROM ProcessInstance WHERE TargetObjectId = '${targetObjectId.replace(/'/g, "\\'")}' ` +
      "ORDER BY CreatedDate DESC",
  );
  return rows.map((r) => ({
    id: r.Id,
    status: r.Status,
    definitionName: r.ProcessDefinition?.DeveloperName ?? r.ProcessDefinition?.Name ?? "",
  }));
}

export type ApprovalAction = "Approve" | "Reject";

export interface ApprovalOutcome {
  success: boolean;
  instanceStatus: string;
  /** The org's own message when it refuses — the reason belongs in the report, not in a log. */
  error?: string;
}

/**
 * Act on one work item through the standard `POST /process/approvals/`.
 *
 * Creates nothing, so no ledger line: it advances a process over a record the ledger already tracks.
 * A refusal comes back as `success: false` rather than an exception in some shapes, so the caller gets
 * a verdict object instead of relying on a throw — the same reason `PlaceSalesTransaction` needs its
 * `isSuccess` checked.
 */
export async function actOnWorkItem(
  session: WriteSession,
  workItemId: string,
  action: ApprovalAction,
  comments: string,
): Promise<ApprovalOutcome> {
  try {
    const res = (await session.post(
      "/process/approvals/",
      { requests: [{ actionType: action, contextId: workItemId, comments }] },
      { purpose: `${action} approval work item ${workItemId}` },
    )) as Array<{ success?: boolean; instanceStatus?: string; errors?: unknown }> | null;
    const first = Array.isArray(res) ? res[0] : undefined;
    return {
      success: first?.success === true,
      instanceStatus: first?.instanceStatus ?? "",
      ...(first?.success === true ? {} : { error: JSON.stringify(first?.errors ?? first ?? null) }),
    };
  } catch (e) {
    return { success: false, instanceStatus: "", error: (e as Error).message };
  }
}
