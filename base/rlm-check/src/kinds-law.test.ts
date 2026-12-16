// ══════════════════════════════════════════════════════════
// ── No ambient transport in a check kind — shown FAILING ───
// ══════════════════════════════════════════════════════════
//
// The import allow-list (`check:kinds-import-allow-list`, tested in `scripts/check-kinds-law.test.mjs`)
// closes every route that needs an `import`. This closes the routes that need none: a global (`fetch`), and
// the ways around an import rule (`require`, a dynamic `import()`, `process`, `globalThis`).
//
// The limit, stated: this reads the syntax tree. It stops a mistake and a shortcut in code that is reviewed;
// code written to evade a syntax check can. It is not a sandbox.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const HERE = __dirname;

const FORBIDDEN_NAMES = new Set([
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
  "globalThis",
  "global",
  "process",
  "require",
  "eval",
  "Function",
]);

/** Every forbidden thing a kind's source does, as `what @ line`. Empty = clean. */
function ambientTransportsIn(fileName: string, text: string): string[] {
  const file = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const at = (node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      found.push(`dynamic import() @ ${at(node)}`);
    }
    if (ts.isIdentifier(node) && FORBIDDEN_NAMES.has(node.text)) {
      // `x.fetch` and `{ fetch: 1 }` name a PROPERTY, not the global; a declaration of that name is still
      // refused — shadowing a transport's name inside a kind has no honest use.
      const parent = node.parent;
      const isPropertyName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isPropertySignature(parent) && parent.name === node);
      if (!isPropertyName) found.push(`${node.text} @ ${at(node)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const PLANTED: Record<string, { text: string; expects: string }> = {
  "planted-fetch.ts": { text: `export const a = () => fetch("https://example.invalid");\n`, expects: "fetch @ 1" },
  "planted-dynamic-import.ts": { text: `export const b = async () => (await import("node:https")).request;\n`, expects: "dynamic import() @ 1" },
  "planted-require.ts": { text: `const https = require("node:https");\nexport const c = https;\n`, expects: "require @ 1" },
  "planted-global-this.ts": { text: `export const d = (globalThis as any)["fe" + "tch"];\n`, expects: "globalThis @ 1" },
  "planted-process.ts": { text: `export const e = process.env;\n`, expects: "process @ 1" },
  "planted-function.ts": { text: `export const f = new Function("return fetch")();\n`, expects: "Function @ 1" },
};

test("check kinds — every planted ambient transport is found, by name and line", () => {
  for (const [name, sample] of Object.entries(PLANTED)) {
    const found = ambientTransportsIn(name, sample.text);
    assert.ok(found.includes(sample.expects), `${name}: expected "${sample.expects}", found ${JSON.stringify(found)}`);
  }
});

test("check kinds — honest code is not flagged (a property named like a global is not the global)", () => {
  const honest = `
    import type { OrgReader } from "@rlm/contracts";
    import { soqlEscape } from "../soql-text";
    export async function run(reader: OrgReader, name: string) {
      const rows = await reader.query<{ process: string; fetch: number }>("SELECT x FROM Y WHERE n = '" + soqlEscape(name) + "'");
      return { process: rows[0]?.process, count: rows.length };
    }`;
  assert.deepEqual(ambientTransportsIn("honest.ts", honest), []);
});

test("check kinds — the real kinds are clean", () => {
  const dir = join(HERE, "kinds");
  const files = readdirSync(dir, { recursive: true, encoding: "utf-8" }).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  // INERT, said out loud: with no kind written yet this loop checks nothing, and a tick would mean nothing.
  if (files.length === 0) console.log("  kinds-law: INERT — base/rlm-check/src/kinds/ holds no kind yet; nothing was scanned");
  for (const f of files) {
    assert.deepEqual(ambientTransportsIn(f, readFileSync(join(dir, f), "utf-8")), [], `${f} reaches an ambient transport`);
  }
});

test("soql-text — the one bridge hands over exactly one name", () => {
  const text = readFileSync(join(HERE, "soql-text.ts"), "utf-8");
  const file = ts.createSourceFile("soql-text.ts", text, ts.ScriptTarget.Latest, true);
  const exported: string[] = [];
  for (const s of file.statements) {
    assert.ok(ts.isExportDeclaration(s), `soql-text.ts holds a statement that is not a re-export: ${s.getText(file).slice(0, 60)}`);
    assert.ok(s.exportClause && ts.isNamedExports(s.exportClause), "soql-text.ts re-exports with a star — every name of the source would cross");
    for (const e of s.exportClause.elements) exported.push(e.name.text);
  }
  assert.deepEqual(exported, ["soqlEscape"]);
});
