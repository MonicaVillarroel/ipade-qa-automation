// Where a connection is opened for work, the org-use rule is asked FIRST and UNCONDITIONALLY. The behaviour is
// tested where a connection can be stood in for (rlm-infra's rules, runDiscovery, doctor). The start of a test
// run opens a real sign-in and cannot be stood in for, so its door is held by its shape, proven on planted samples.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

/**
 * Why `body` does not ask the rule first and unconditionally, or null. `call` is the rule's call; `before` are
 * the things that must come after it. The call must be a statement of its own at the body's first level.
 */
export function doorProblem(body, call, before) {
  const lines = body.split("\n");
  const at = lines.findIndex((l) => l.includes(call));
  if (at < 0) return "the rule is not asked";
  const indent = (l) => l.length - l.trimStart().length;
  const base = Math.min(...lines.filter((l) => l.trim() && !l.trim().startsWith("//")).map(indent));
  if (indent(lines[at]) !== base || !/^\s*await /.test(lines[at])) return "the rule is asked inside a condition or is not awaited";
  for (const b of before) {
    const where = lines.findIndex((l) => l.includes(b) && !l.trim().startsWith("//"));
    if (where >= 0 && where < at) return `"${b}" comes before the rule`;
  }
  return null;
}

/** The body of the function that starts at `head`, up to the next line that closes it at the head's own indent. */
function bodyOf(text, head) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.includes(head));
  assert.ok(start >= 0, `not found: ${head}`);
  const close = " ".repeat(lines[start].length - lines[start].trimStart().length) + "}";
  const end = lines.findIndex((l, i) => i > start && l === close);
  return lines.slice(start + 1, end).join("\n");
}

test("the check is proven on planted samples: a conditional call, a late call and a missing call are each caught", () => {
  const call = "assertOrgUsable(this.conn, this.profile)";
  const good = '    this.conn = x;\n    await assertOrgUsable(this.conn, this.profile);\n    const headroom = await assertApiHeadroom(this.conn);\n    if (this.manifest.door !== "read") await this.write();';
  assert.equal(doorProblem(good, call, ["assertApiHeadroom(", 'door !== "read"']), null);
  assert.match(doorProblem(good.replace("    await assertOrgUsable", '    if (this.manifest.door !== "read") await assertOrgUsable'), call, []), /not awaited|condition/);
  assert.match(doorProblem('    if (w) {\n      await assertOrgUsable(this.conn, this.profile);\n    }\n    await x();', call, []), /condition/);
  assert.match(doorProblem('    const headroom = await assertApiHeadroom(this.conn);\n    await assertOrgUsable(this.conn, this.profile);', call, ["assertApiHeadroom("]), /comes before/);
  assert.match(doorProblem("    await assertApiHeadroom(this.conn);", call, []), /not asked/);
});

test("the start of a test run asks the rule for every door, before the headroom check and before the write gate", () => {
  const body = bodyOf(read("kit/run.ts"), "  async open(): Promise<void> {");
  assert.equal(doorProblem(body, "assertOrgUsable(this.conn, this.profile)", ["assertApiHeadroom(", 'door !== "read"', "this.write()"]), null);
});

test("a discovery run asks the rule before its first read, whoever called it", () => {
  const body = bodyOf(read("base/rlm-run/src/discover.ts"), "export async function runDiscovery(");
  assert.equal(doorProblem(body, "assertOrgUsable(conn, profile)", ["assertApiHeadroom(", "acquire(", "sobjectNames("]), null);
});

test("doctor runs nothing connected against an org the rule refuses", () => {
  const text = read("scripts/doctor.mjs");
  const refused = text.indexOf("signIn.refusal");
  const gates = text.indexOf('"keys:verify"');
  assert.ok(refused > 0 && gates > refused, "the refusal is decided before the connected gates");
  assert.match(text, /checkSignIn\(/);
});
