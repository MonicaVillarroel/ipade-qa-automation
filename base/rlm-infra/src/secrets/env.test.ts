import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadEnvFile, parseEnv } from "./env";

const envFile = (body: string) => {
  const p = join(mkdtempSync(join(tmpdir(), "rlm-env-")), ".env");
  writeFileSync(p, body);
  return p;
};

test("parseEnv — comments, blanks, export prefix, quotes", () => {
  assert.deepEqual(
    parseEnv(
      [
        "# a comment",
        "",
        "PLAIN=abc",
        "export EXPORTED=def",
        'DQ="with spaces"',
        "SQ='literal'",
        "  SPACED = padded  ",
      ].join("\n"),
    ),
    [
      ["PLAIN", "abc"],
      ["EXPORTED", "def"],
      ["DQ", "with spaces"],
      ["SQ", "literal"],
      ["SPACED", "padded"],
    ],
  );
});

test("parseEnv — a '#' inside a secret survives; a spaced '#' starts a comment", () => {
  // Consumer secrets legitimately contain '#'; truncating one silently would be the worst
  // possible failure — a token that is almost right.
  assert.deepEqual(parseEnv("S=abc#def"), [["S", "abc#def"]]);
  assert.deepEqual(parseEnv("S=abc  # trailing note"), [["S", "abc"]]);
});

test("parseEnv — ignores malformed lines instead of guessing", () => {
  assert.deepEqual(parseEnv(["NOEQUALS", "=novalue", "1BAD=x", "OK=y"].join("\n")), [["OK", "y"]]);
});

test("loadEnvFile — sets values and reports only KEY NAMES", () => {
  const env: NodeJS.ProcessEnv = {};
  const r = loadEnvFile(envFile("A=one\nB=two\n"), env);
  assert.deepEqual(r.applied, ["A", "B"]);
  assert.equal(env["A"], "one");
  // the result must not carry values anywhere — a loader that echoes them leaks them
  assert.equal(JSON.stringify(r).includes("one"), false);
});

test("loadEnvFile — the real environment WINS over the file", () => {
  const env: NodeJS.ProcessEnv = { A: "from-ci" };
  const r = loadEnvFile(envFile("A=from-file\nB=two\n"), env);
  assert.equal(env["A"], "from-ci");
  assert.deepEqual(r.skipped, ["A"]);
  assert.deepEqual(r.applied, ["B"]);
});

test("loadEnvFile — a blank value means 'not configured', not an empty string", () => {
  const env: NodeJS.ProcessEnv = {};
  loadEnvFile(envFile("A=\n"), env);
  assert.equal(env["A"], undefined);
});

test("loadEnvFile — a missing file is silent and normal", () => {
  assert.deepEqual(loadEnvFile("/nope/definitely/missing/.env", {}), {
    file: null,
    applied: [],
    skipped: [],
  });
});
