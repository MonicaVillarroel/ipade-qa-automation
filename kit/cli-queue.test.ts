// The runner's `--wait`, as a person starts it, with no org (2026-12-04, after the independent review of B2): a
// confirmation that can never run is refused before it joins the queue, so it never waits at its head. The slots and
// the queue go to folders of this test's own; the refusal comes before any slot, script or org call.
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { spawnScript } from "./library";
import { findTests, REPO_ROOT } from "./manifest";

async function cli(args: string[], env: Record<string, string>): Promise<{ code: number | null; out: string }> {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    const child = spawnScript(join(REPO_ROOT, "kit", "cli.ts"), args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout!.on("data", (b: Buffer) => (out += b.toString()));
    child.stderr!.on("data", (b: Buffer) => (out += b.toString()));
    const code = await new Promise<number | null>((r) => child.on("close", r));
    return { code, out };
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

test("confirm --wait — a test that is not proven is refused before it joins the queue (exit 2; nothing queued, no slot)", { timeout: 60_000 }, async () => {
  const draft = findTests().find((t) => t.manifest.status === "draft");
  assert.ok(draft, "no draft test to try it on");
  const slots = mkdtempSync(join(tmpdir(), "cli-queue-slots-"));
  const queue = mkdtempSync(join(tmpdir(), "cli-queue-q-"));
  try {
    const r = await cli(["confirm", draft.manifest.id, "--wait"], { QA_KIT_SLOTS_DIR: slots, QA_KIT_QUEUE_DIR: queue });
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /not confirmed, nothing was run or queued: .* is not proven/);
    assert.doesNotMatch(r.out, /queued on/);
    for (const d of [slots, queue]) for (const org of existsSync(d) ? readdirSync(d) : []) assert.deepEqual(readdirSync(join(d, org)).filter((f) => !f.startsWith(".")), [], `${d}/${org}`);
  } finally {
    rmSync(slots, { recursive: true, force: true });
    rmSync(queue, { recursive: true, force: true });
  }
});

test("prove and confirm NEGATIVE — --door and --end are refused before anything starts (a sample keeps its own door and end)", { timeout: 60_000 }, async () => {
  const withInputs = findTests().find((t) => t.manifest.inputs);
  if (!withInputs) return void assert.ok(true, "no test declares inputs here");
  const slots = mkdtempSync(join(tmpdir(), "cli-doors-slots-"));
  const queue = mkdtempSync(join(tmpdir(), "cli-doors-q-"));
  try {
    const env = { QA_KIT_SLOTS_DIR: slots, QA_KIT_QUEUE_DIR: queue };
    const prove = await cli(["prove", withInputs.manifest.id, "--end", "quote"], env);
    assert.equal(prove.code, 2, prove.out);
    assert.match(prove.out, /--end is refused: a sample is proven and confirmed on its own door/);
    // A confirmation takes only the flags of its proof's context: --door is not one of them (the usage, nothing run).
    const confirm = await cli(["confirm", withInputs.manifest.id, "--door", "api"], env);
    assert.notEqual(confirm.code, 0, confirm.out);
    assert.match(confirm.out, /^usage:/);
    for (const d of [slots, queue]) for (const org of existsSync(d) ? readdirSync(d) : []) assert.deepEqual(readdirSync(join(d, org)).filter((f) => !f.startsWith(".")), [], `${d}/${org}`);
  } finally {
    rmSync(slots, { recursive: true, force: true });
    rmSync(queue, { recursive: true, force: true });
  }
});
