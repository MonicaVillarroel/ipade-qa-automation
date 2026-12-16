import { strict as assert } from "node:assert";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { catalogOf, contractGaps, type Door, type StepSource } from "./contract";
import { BASE_ORIGIN, baseSteps, baseStepSources, stepCatalog } from "./registry";
import { STANDARD_STEPS } from "./standard";
import { RESOLVED_FROM_THE_ORG, type FlowStep } from "./step";
import { UI_STEPS } from "./ui";

// The contract is declared by hand, so each rule below is shown FAILING on a planted sample before it is
// trusted on the real steps. A rule that has only ever been seen passing has not been written yet.

const complete = (over: Partial<FlowStep> = {}): FlowStep => ({
  id: "90",
  name: "A complete stub",
  tag: "standard",
  key: "stub.do",
  what: "Does a stub thing.",
  params: [],
  effects: [],
  run: async () => {},
  verify: async () => [],
  ...over,
});
const src = (step: FlowStep, door: Door = "API", origin = "a-test"): StepSource => ({ step, door, origin });

// ══ completeness ══

test("contract — a planted step lacking each field is named, field by field", () => {
  assert.deepEqual(contractGaps(complete()), [], "the complete stub is the control");
  for (const field of ["key", "what", "params", "effects"] as const) {
    const bare = complete();
    delete bare[field];
    const gaps = contractGaps(bare);
    assert.equal(gaps.length, 1, `${field}: ${gaps.join("; ")}`);
    assert.match(gaps[0]!, new RegExp(`no \`${field}\``));
  }
});

test("contract — a half-declared param, a bad key and a half-declared effect are gaps too", () => {
  assert.match(contractGaps(complete({ key: "Quote Create" })).join(), /not of the form/);
  assert.match(contractGaps(complete({ key: "quote" })).join(), /not of the form/);
  assert.deepEqual(contractGaps(complete({ key: "account-opportunity.create" })), []);

  const param = { name: "sites", type: "list", required: true, meaning: "the rows" };
  assert.match(contractGaps(complete({ params: [{ ...param, meaning: " " }] })).join(), /no `meaning`/);
  assert.match(contractGaps(complete({ params: [param, param] })).join(), /declared twice/);

  const effect = { op: "create" as const, object: "Quote", when: "always" };
  assert.match(contractGaps(complete({ effects: [{ ...effect, when: "" }] })).join(), /no `when`/);
  assert.match(
    contractGaps(complete({ effects: [{ ...effect, object: RESOLVED_FROM_THE_ORG }] })).join(),
    /does not say what decides it/,
  );
  assert.deepEqual(
    contractGaps(complete({ effects: [{ ...effect, object: RESOLVED_FROM_THE_ORG, decidedBy: "the create form" }] })),
    [],
  );
});

test("contract — every implementation the base ships declares the whole contract", () => {
  const catalog = stepCatalog();
  assert.deepEqual(catalog.problems, []);
  for (const door of ["API", "UI"] as const) {
    for (const step of baseSteps(door)) assert.deepEqual(contractGaps(step), [], `${door} step ${step.id}`);
  }
});

test("contract — the same check that passes the base FAILS when one base step loses a field", () => {
  const broken = baseStepSources().map((s, i) => (i === 3 ? { ...s, step: { ...s.step, effects: undefined } } : s));
  const problems = catalogOf(broken as StepSource[]).problems;
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /from base: no `effects`/);
});

// ══ the catalogue is generated ══

test("catalogue — eight logical steps, six of them with a UI door too", () => {
  const { steps } = stepCatalog();
  assert.equal(STANDARD_STEPS.length, 8);
  assert.equal(UI_STEPS.length, 6);
  assert.equal(steps.length, 8);
  assert.deepEqual(steps.map((s) => s.id), STANDARD_STEPS.map((s) => s.id), "in flow order");
  assert.equal(steps.filter((s) => s.doors.UI).length, 6);
  assert.ok(steps.every((s) => s.doors.API?.origin === BASE_ORIGIN));
});

test("catalogue — a step added to a door's list appears with no other edit", () => {
  const before = stepCatalog().steps.length;
  const added = stepCatalog([src(complete({ id: "91", key: "added.do" }), "API", "an-engagement")]);
  assert.equal(added.steps.length, before + 1);
  const row = added.steps.at(-1)!;
  assert.equal(row.key, "added.do");
  assert.equal(row.doors.API!.origin, "an-engagement");
  assert.deepEqual(added.problems, []);
});

test("catalogue — an incomplete engagement step is LISTED, with its gaps, never hidden", () => {
  const bare: FlowStep = { id: "92", name: "Written before the catalogue", tag: "custom", run: async () => {}, verify: async () => [] };
  const { steps, problems } = stepCatalog([src(bare, "API", "an-engagement")]);
  const row = steps.at(-1)!;
  assert.equal(row.key, "(no key) step 92");
  assert.equal(row.doors.API!.gaps.length, 4);
  assert.equal(problems.length, 4);
  assert.match(problems[0]!, /from an-engagement: no `key`/);
});

// ══ keys ══

test("keys — two different logical steps cannot share a key", () => {
  const { problems } = catalogOf([src(complete({ id: "1", key: "same.key" })), src(complete({ id: "2", key: "same.key" }))]);
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /"same\.key" already has a API implementation — two different steps cannot share a key/);
});

test("keys — one id cannot carry two keys", () => {
  const { problems } = catalogOf([src(complete({ id: "1", key: "first.key" })), src(complete({ id: "1", key: "second.key" }), "UI")]);
  assert.match(problems.join(), /id 1 already belongs to "first\.key", not "second\.key"/);
});

test("keys — the two doors of one step must agree on id and on what", () => {
  const api = complete({ id: "1" });
  assert.match(catalogOf([src(api), src(complete({ id: "2" }), "UI")]).problems.join(), /is id 1 on the other door and 2 here/);
  assert.match(
    catalogOf([src(api), src(complete({ id: "1", what: "Another sentence." }), "UI")]).problems.join(),
    /`what` differs between the doors/,
  );
  assert.deepEqual(catalogOf([src(api), src(complete({ id: "1" }), "UI")]).problems, [], "an agreeing pair is clean");
});

test("keys — the doors of a REAL step differ in params and in effects, and that is allowed", () => {
  const { steps, problems } = stepCatalog();
  assert.deepEqual(problems, []);
  const locations = steps.find((s) => s.key === "locations.upload")!;
  const api = locations.doors.API!;
  const ui = locations.doors.UI!;
  const names = (d: typeof api) => d.params.map((p) => p.name);
  assert.ok(names(ui).includes("sitesFile") && !names(api).includes("sitesFile"), "only the UI door reads a file");
  assert.deepEqual(locations.commonParams, ["sites", "sitesSource"]);
  assert.ok(ui.effects.some((e) => e.object === "ContentDocument"), "only the UI door uploads a file");
  assert.ok(!api.effects.some((e) => e.object === "ContentDocument"));
});

// ══ effects ══

test("effects — an update-only implementation is an update, never shown as a create", () => {
  const { steps } = catalogOf([src(complete({ effects: [{ op: "update", object: "Order", when: "always" }] }))]);
  assert.deepEqual(steps[0]!.doors.API!.effects.map((e) => e.op), ["update"]);
});

test("effects — a record whose object the org decides carries a reason and no object name", () => {
  const step1 = stepCatalog().steps.find((s) => s.key === "account-opportunity.create")!;
  for (const door of ["API", "UI"] as const) {
    const resolved = step1.doors[door]!.effects.filter((e) => e.object === RESOLVED_FROM_THE_ORG);
    assert.equal(resolved.length, 1, door);
    assert.ok(resolved[0]!.decidedBy);
  }
});

test("effects — EVERY base step that sets `createsFormPrerequisites` declares the create of a record the org decides", () => {
  let seen = 0;
  for (const door of ["API", "UI"] as const) {
    for (const step of baseSteps(door)) {
      if (!step.createsFormPrerequisites) continue;
      seen += 1;
      const resolved = (step.effects ?? []).filter((e) => e.op === "create" && e.object === RESOLVED_FROM_THE_ORG);
      assert.equal(resolved.length, 1, `${door} step ${step.id} creates form prerequisites but declares no such effect`);
    }
  }
  assert.ok(seen >= 4, `the walk saw the steps that set the flag (saw ${seen})`);
});

test("params — both Quote steps declare `quoteFields` and `fieldValues`, and neither declares the retired `quoteFormFields`", () => {
  for (const door of ["API", "UI"] as const) {
    const step = baseSteps(door).find((s) => s.id === "2")!;
    assert.ok(step.createsFormPrerequisites, `${door} Quote step`);
    const names = (step.params ?? []).map((p) => p.name);
    assert.ok(names.includes("quoteFields"), `${door}: quoteFields`);
    assert.ok(names.includes("fieldValues"), `${door}: fieldValues`);
    assert.ok(!names.includes("quoteFormFields"), `${door}: quoteFormFields is gone`);
  }
});

// ── `effects` is information, never a permission ──
//
// The write gate and the ledger decide and record what is written. If any code path began to READ a step's
// `effects`, a declaration typed by hand would be standing where a two-check gate stands. So the readers of
// `.effects` are listed, and the list is closed.
const STEPS_DIR = __dirname;
const ROOT = join(STEPS_DIR, "..", "..", "..", "..");
const READS_EFFECTS = /\.effects\b/;
const MAY_READ_EFFECTS = new Set([
  "base/rlm-runtime/src/steps/contract.ts", // builds the catalogue and names gaps
  "base/rlm-runtime/src/steps/ui/step1.ts", // composes its two parts' declarations
  "base/rlm-run/src/catalog.ts", // prints the catalogue
]);

function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "public") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sourceFiles(path, found);
    else if (/\.(ts|mjs)$/.test(name) && !/\.test\./.test(name)) found.push(path);
  }
  return found;
}

test("effects — nothing but the catalogue reads a step's effects; the write gate and the ledger never see them", () => {
  assert.ok(READS_EFFECTS.test("if (step.effects.some((e) => e.op === 'create')) allowWrite();"), "the matcher sees a read");
  assert.ok(!READS_EFFECTS.test('  effects: [{ op: "create", object: "Quote", when: "always" }],'), "and not a declaration");

  const files = [...sourceFiles(join(ROOT, "base")), ...sourceFiles(join(ROOT, "scripts"))];
  assert.ok(files.length > 100, `scanned ${files.length} files — the scan scope has not collapsed`);
  const readers = files
    .filter((f) => readFileSync(f, "utf8").split("\n").some((line) => !/^\s*(\/\/|\*|\/\*)/.test(line) && READS_EFFECTS.test(line)))
    .map((f) => relative(ROOT, f).split("\\").join("/"));
  for (const reader of readers) assert.ok(MAY_READ_EFFECTS.has(reader), `${reader} reads a step's effects`);

  for (const gate of ["write.ts", "cleanup.ts"]) {
    const text = readFileSync(join(STEPS_DIR, "..", gate), "utf8");
    assert.ok(text.length > 1000, `${gate} was read`);
    assert.ok(!/\beffects\b/.test(text), `${gate} does not mention effects at all`);
  }
});

// ══ the static lower bound: every scenario field a door's files read is declared by that door ══
//
// Three forms of read were measured in the step files and no other:
//   A  f.scenario["name"]
//   B  scenarioOf(f).name
//   C  const s = scenarioOf(f);  …  s.name        (anywhere in the function that declares `s`)
// ANY other use of the scenario — a computed name, a destructuring, a spread, the object passed whole,
// through `f.scenario`, through `scenarioOf(…)` or through an alias — fails this test instead of being
// skipped: a form the scan cannot name is a field it cannot require to be declared.
//
// The scan walks the SYNTAX TREE (the TypeScript parser), not the text. A scan of lines was tried first
// and could be walked around: prose in a string looked like code, and code on its own line inside a
// multi-line `${…}` looked like prose. The tree has neither problem — a string is a string node, and an
// expression is an expression wherever it sits.
//
// It is a lower bound PER DOOR, not per implementation: which of eight steps in one file reads which name
// is not decided by reading source. That precision comes from the runs, which record what each step read.

interface Scan {
  names: Set<string>;
  /** Uses of the scenario in a form this scan does not understand, as source text. */
  other: string[];
}

/** `x`, `(x)`, `x as T`, `x!`, `x satisfies T` — the node that is really being used. */
function outermost(node: ts.Node): ts.Node {
  let n = node;
  while (
    n.parent &&
    (ts.isParenthesizedExpression(n.parent) ||
      ts.isAsExpression(n.parent) ||
      ts.isNonNullExpression(n.parent) ||
      ts.isSatisfiesExpression(n.parent)) &&
    n.parent.expression === n
  ) {
    n = n.parent;
  }
  return n;
}

/** The expression inside any `( )`, `as`, `!`, `satisfies` — what is really being named. */
function unwrap(node: ts.Expression): ts.Expression {
  let n = node;
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n)) {
    n = n.expression;
  }
  return n;
}

/**
 * Is this node THE SCENARIO of something — `x.scenario` or `x["scenario"]`, whatever `x` is and however it
 * is wrapped?
 *
 * Recognised by the NAME, never by the spelling of the receiver: `f.scenario`, `(f).scenario`,
 * `f["scenario"]` and `(f as FlowContext)!.scenario` are one thing, and a scan that knew only the first
 * spelling could be walked around by writing any of the others.
 */
const isScenarioAccess = (n: ts.Node): n is ts.PropertyAccessExpression | ts.ElementAccessExpression =>
  (ts.isPropertyAccessExpression(n) && n.name.text === "scenario") ||
  (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === "scenario");

function scanReads(text: string): Scan {
  const file = ts.createSourceFile("scan.ts", text, ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  const other: string[] = [];
  const refuse = (n: ts.Node): void => {
    other.push(n.getText(file).replace(/\s+/g, " ").slice(0, 120));
  };

  /** `<whole scenario>.name` → the name. Anything else done with the whole scenario is refused. */
  const useOfWhole = (whole: ts.Node, allowIndex: boolean): void => {
    const used = outermost(whole);
    const parent = used.parent;
    if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === used) {
      names.add(parent.name.text);
      return;
    }
    if (
      allowIndex &&
      parent &&
      ts.isElementAccessExpression(parent) &&
      parent.expression === used &&
      ts.isStringLiteralLike(parent.argumentExpression)
    ) {
      names.add(parent.argumentExpression.text);
      return;
    }
    refuse(parent ?? used);
  };

  const functionOf = (n: ts.Node): ts.Node => {
    let p = n.parent;
    while (p && !ts.isFunctionLike(p)) p = p.parent;
    return p ?? file;
  };

  /** Every use of `alias` inside the function that declared it. */
  const followAlias = (decl: ts.VariableDeclaration, alias: string): void => {
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && n.text === alias && n !== decl.name) {
        const p = n.parent;
        // `x.s`, `{ s: 1 }`, a parameter or a declaration NAMED s elsewhere is not this alias being read…
        const isNameOnly =
          (ts.isPropertyAccessExpression(p) && p.name === n) ||
          (ts.isPropertyAssignment(p) && p.name === n) ||
          (ts.isBindingElement(p) && p.propertyName === n);
        // …but it is not followed into another binding either: a second `s` in the same function is
        // refused rather than guessed at.
        if (!isNameOnly) useOfWhole(n, false);
      }
      ts.forEachChild(n, visit);
    };
    visit(functionOf(decl));
  };

  // ── ONE NAME, in every file ──
  //
  // The accessor is `scenarioOf` wherever it is used. An import or export that gives it another name — or
  // gives another thing its name — is refused, in whatever syntax the name is written (`a as b`, a quoted
  // name). Following a rename instead was tried and is a chase with no end: the alias can be exported
  // again, and the next file is scanned knowing nothing of the one before. With one name there is nothing
  // to follow across files — every file is scanned for the same word.
  const specifierName = (n: ts.ModuleExportName): string => n.text;
  const renamesAccessor = (n: ts.ImportSpecifier | ts.ExportSpecifier): boolean => {
    const outer = specifierName(n.propertyName ?? n.name);
    const local = specifierName(n.name);
    return (outer === "scenarioOf" || local === "scenarioOf") && outer !== local;
  };

  const visit = (n: ts.Node): void => {
    if ((ts.isImportSpecifier(n) || ts.isExportSpecifier(n)) && renamesAccessor(n)) {
      refuse(n);
    } else if (isScenarioAccess(n)) {
      // The one place the whole scenario is handed over, typed: the accessor's own definition.
      const used = outermost(n);
      const inAccessor =
        ts.isArrowFunction(used.parent) &&
        ts.isVariableDeclaration(used.parent.parent) &&
        ts.isIdentifier(used.parent.parent.name) &&
        used.parent.parent.name.text === "scenarioOf";
      if (!inAccessor) useOfWhole(n, true);
    } else if (ts.isElementAccessExpression(n) && !ts.isStringLiteralLike(n.argumentExpression)) {
      // `f[key]` could BE the scenario under a name this scan cannot read. On the step context, refused.
      const receiver = unwrap(n.expression);
      if (ts.isIdentifier(receiver) && receiver.text === "f") refuse(n);
    } else if (ts.isBindingElement(n)) {
      // `const { scenario } = f` and `({ scenario }: FlowContext) => …` take it without an access.
      const taken = n.propertyName ?? n.name;
      if ((ts.isIdentifier(taken) || ts.isStringLiteralLike(taken)) && taken.text === "scenario") refuse(n.parent);
    } else if (ts.isStringLiteralLike(n) && n.text === "scenario") {
      // The name as a STRING anywhere but an element access (`Reflect.get(f, "scenario")`, a key list) is a
      // way to reach the scenario that leaves no access to follow.
      const p = n.parent;
      if (!(ts.isElementAccessExpression(p) && p.argumentExpression === n)) refuse(p);
    } else if (ts.isIdentifier(n) && n.text === "scenarioOf") {
      // EVERY mention of the accessor is accounted for: its declaration, an import or export of it, or a
      // call. Anything else — `const get = scenarioOf`, passing it on — is a second way in, and refused.
      const p = n.parent;
      const declared =
        (ts.isVariableDeclaration(p) && p.name === n) || ts.isImportSpecifier(p) || ts.isExportSpecifier(p);
      if (!declared) {
        const callee = outermost(n);
        const call = callee.parent;
        if (call && ts.isCallExpression(call) && call.expression === callee) {
          const used = outermost(call);
          const up = used.parent;
          if (up && ts.isVariableDeclaration(up) && up.initializer === used && ts.isIdentifier(up.name)) {
            followAlias(up, up.name.text);
          } else {
            useOfWhole(call, false);
          }
        } else {
          refuse(p);
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return { names, other };
}

/** A method body, so a planted sample is real code in a real function. */
const inMethod = (...body: string[]): string => ["async function run(f: FlowContext) {", ...body, "}"].join("\n");

test("static bound — the scan sees each of the three forms", () => {
  const seen = scanReads(
    inMethod(
      '  const a = (f.scenario["alpha"] as string | undefined) ?? "x";',
      "  const b = scenarioOf(f).beta;",
      "  const s = scenarioOf(f);",
      "  use(s.gamma, s.delta!, (s as Typed).epsilon);",
      '  // f.scenario["inAComment"] and s.inAComment',
      '  log(`location(s) on the Quote\'s tab — set scenario.caption`, "row(s)", text.replace(/\\s+/g, " "));',
    ),
  );
  assert.deepEqual([...seen.names].sort(), ["alpha", "beta", "delta", "epsilon", "gamma"]);
  assert.deepEqual(seen.other, [], "comments, strings and a regex are not code");
});

test("static bound — the accessor's own definition is the one place the whole scenario may be handed over", () => {
  const def = "export const scenarioOf = (f: FlowContext): StandardScenario => f.scenario as StandardScenario;";
  assert.deepEqual(scanReads(def).other, []);
  assert.equal(scanReads("export const other = (f: FlowContext) => f.scenario as Anything;").other.length, 1);
});

test("static bound — every OTHER form is refused: directly, through the accessor, and through an alias", () => {
  const refused = (label: string, ...body: string[]): void => {
    const scan = scanReads(inMethod(...body));
    assert.equal(scan.other.length, 1, `${label}: ${JSON.stringify(scan.other)}`);
  };
  refused("f.scenario, computed", "  const v = f.scenario[name];");
  refused("f.scenario, destructured", "  const { alpha } = f.scenario;");
  refused("f.scenario, passed whole", "  helper(f.scenario);");
  refused("f.scenario, spread", "  const copy = { ...f.scenario };");
  refused("f.scenario, template name", "  const v = f.scenario[`alpha`  + suffix];");

  refused("accessor, computed", "  const v = scenarioOf(f)[name];");
  refused("accessor, destructured", "  const { beta } = scenarioOf(f);");
  refused("accessor, passed whole", "  helper(scenarioOf(f));");

  const alias = "  const s = scenarioOf(f);";
  refused("alias, computed", alias, "  const v = s[name];");
  refused("alias, literal index", alias, '  const v = s["alpha"];');
  refused("alias, destructured", alias, "  const { alpha } = s;");
  refused("alias, passed whole", alias, "  helper(s);");
  refused("alias, spread", alias, "  const copy = { ...s };");
  refused("alias, re-aliased", alias, "  const t = s;");
});

test("static bound — an unsupported read is refused wherever it sits, including a multi-line template interpolation", () => {
  const alias = "  const s = scenarioOf(f);";
  const one = (...body: string[]): string[] => scanReads(inMethod(alias, ...body)).other;

  assert.equal(one("  log(`rows: ${", "    s[name]", "  }`);").length, 1, "computed, on its own line inside ${…}");
  assert.equal(one("  log(`rows: ${", "    helper(s)", "  } and more`);").length, 1, "passed whole, inside ${…}");
  assert.equal(one("  log(`a ${", "    list.map((x) => `inner ${", "      s[x]", "    }`)", "  }`);").length, 1, "nested templates");
  assert.equal(one("  log(`a ${cond ? helper(", "    s", "  ) : 1}`);").length, 1, "the alias alone on a line");
  assert.deepEqual(one("  log(`rows: ${", "    s.alpha", "  }`);"), [], "the control: the understood form, same place");
  assert.deepEqual([...scanReads(inMethod(alias, "  log(`rows: ${", "    s.alpha", "  }`);")).names], ["alpha"]);
});

test("static bound — the scenario and its accessor are recognised by NAME, however the access is spelled", () => {
  // The control for each: the supported read is COUNTED under the other spelling…
  const counted = (label: string, line: string, name: string): void => {
    const scan = scanReads(inMethod(line));
    assert.deepEqual([...scan.names], [name], label);
    assert.deepEqual(scan.other, [], label);
  };
  counted("receiver in parentheses", '  const v = (f).scenario["alpha"];', "alpha");
  counted("receiver cast", '  const v = (f as FlowContext).scenario["alpha"];', "alpha");
  counted("scenario by element access", '  const v = f["scenario"]["alpha"];', "alpha");
  counted("scenario by element access, then a name", '  const v = f["scenario"].alpha;', "alpha");
  counted("accessor in parentheses", "  const v = (scenarioOf)(f).alpha;", "alpha");
  counted("another receiver altogether", '  const v = ctx.scenario["alpha"];', "alpha");

  // …and the unsupported one is REFUSED under it, never dropped.
  const refused = (label: string, ...body: string[]): void => {
    const scan = scanReads(inMethod(...body));
    assert.ok(scan.other.length >= 1, `${label}: nothing refused`);
    assert.deepEqual([...scan.names], [], `${label}: and nothing counted by mistake`);
  };
  refused("parenthesised receiver, computed", "  const v = (f).scenario[name];");
  refused("element access, computed", '  const v = f["scenario"][name];');
  refused("element access, passed whole", '  helper(f["scenario"]);');
  refused("parenthesised accessor, computed", "  const v = (scenarioOf)(f)[name];");
  refused("the accessor under another name", "  const get = scenarioOf;", "  const v = get(f).missing;");
  refused("the accessor passed on", "  const v = read(scenarioOf, f);");
  refused("the scenario destructured off the context", "  const { scenario } = f;", "  const v = scenario.missing;");
  refused("the scenario destructured under another name", "  const { scenario: sc } = f;", "  const v = sc.missing;");
  refused("the context indexed by a computed key", "  const v = f[key];");
  refused("the scenario held in a variable", "  const sc = f.scenario;", "  const v = sc.missing;");
  refused("the scenario reached by reflection", '  const v = Reflect.get(f, "scenario").missing;');
  refused("the accessor called indirectly", "  const v = scenarioOf.call(null, f).missing;");
  refused("the context under another name, computed", "  const g = f;", "  const v = g.scenario[name];");
  assert.ok(scanReads("const run = ({ scenario }: FlowContext) => scenario.missing;").other.length >= 1, "destructured in a parameter");
});

test("static bound — the accessor has ONE name in every file: any rename, on import or export, is refused", () => {
  const withImport = (imp: string, ...body: string[]): Scan => scanReads([imp, inMethod(...body)].join("\n"));
  const refusedOnce = (label: string, text: string): void => {
    assert.equal(scanReads(text).other.length, 1, `${label}: ${JSON.stringify(scanReads(text).other)}`);
  };

  // The positive controls: the plain import, the plain exports, and a read under them.
  const plain = withImport('import { scenarioOf } from "./standard";', "  const v = scenarioOf(f).alpha;");
  assert.deepEqual([...plain.names], ["alpha"]);
  assert.deepEqual(plain.other, []);
  assert.deepEqual(scanReads('export { scenarioOf } from "./standard";').other, []);
  assert.deepEqual(scanReads("export { scenarioOf };").other, []);
  assert.deepEqual(scanReads('export * from "./standard";').other, []);

  // Every rename, in every syntax.
  refusedOnce("renamed import", 'import { scenarioOf as readScenario } from "./standard";');
  refusedOnce("renamed re-export", 'export { scenarioOf as readScenario } from "./standard";');
  refusedOnce("renamed export", "export { scenarioOf as readScenario };");
  refusedOnce("quoted re-export", 'export { "scenarioOf" as readScenario } from "./standard";');
  refusedOnce("quoted import", 'import { "scenarioOf" as readScenario } from "./standard";');
  refusedOnce("another thing given the accessor's name, import", 'import { other as scenarioOf } from "./elsewhere";');
  refusedOnce("another thing given the accessor's name, export", 'export { other as scenarioOf } from "./elsewhere";');
  refusedOnce("default export", "export default scenarioOf;");

  // The chain the review walked: an alias imported, exported plainly, consumed in a next file. With one
  // name it cannot start — the first file is refused at its import, whatever it does afterwards.
  const bridge = scanReads(['import { scenarioOf as readScenario } from "./standard";', "export { readScenario };"].join("\n"));
  assert.ok(bridge.other.length >= 1, "the bridging file is refused");
  // …and a bridge that keeps the name is no bridge: the consuming file is scanned for the same word.
  const consumer = withImport('import { scenarioOf } from "./bridge";', "  const v = scenarioOf(f).alpha;", "  const w = scenarioOf(f)[name];");
  assert.deepEqual([...consumer.names], ["alpha"]);
  assert.equal(consumer.other.length, 1, "the unsupported read in the consuming file is refused");

  // A file that uses the alias after the refused import still cannot be read as clean.
  const used = withImport('import { scenarioOf as readScenario } from "./standard";', "  const v = readScenario(f).missing;");
  assert.ok(used.other.length >= 1);
  assert.deepEqual([...used.names], [], "and the read under the alias is not counted as if it were understood");

  // A namespace import reaches the accessor as a property — refused at the use.
  assert.ok(withImport('import * as std from "./standard";', "  const v = std.scenarioOf(f).missing;").other.length >= 1);
});

test("static bound — several aliases are followed at once, and an alias is followed only inside its own function", () => {
  const two = scanReads(inMethod("  const s = scenarioOf(f);", "  const t = scenarioOf(f);", "  use(s.alpha, t.beta);", "  helper(t);"));
  assert.deepEqual([...two.names].sort(), ["alpha", "beta"]);
  assert.equal(two.other.length, 1, "the second alias passed whole is refused");

  const elsewhere = scanReads(
    [inMethod("  const s = scenarioOf(f);", "  use(s.alpha);"), "function verify(list: Row[]) {", "  return list.map((s) => keep(s));", "}"].join("\n"),
  );
  assert.deepEqual(elsewhere.other, [], "an `s` of another function is not the alias");
  assert.deepEqual([...elsewhere.names], ["alpha"]);
});

function doorFiles(door: Door): string[] {
  const ui = join(STEPS_DIR, "ui");
  const isSource = (n: string) => n.endsWith(".ts") && !n.includes(".test.");
  return door === "UI"
    ? readdirSync(ui).filter(isSource).map((n) => join(ui, n))
    : readdirSync(STEPS_DIR)
        .filter(isSource)
        // `contract.ts` is the observer itself: it handles the scenario WHOLE because wrapping it is its
        // job. It is no step's read, and the scan would (rightly) refuse it as one.
        .filter((n) => n !== "contract.ts")
        .map((n) => join(STEPS_DIR, n));
}

for (const door of ["API", "UI"] as const) {
  test(`static bound — every scenario field the ${door} step files read is declared by a ${door} implementation`, () => {
    const declared = new Set(baseSteps(door).flatMap((s) => (s.params ?? []).map((p) => p.name)));
    const read = new Set<string>();
    const other: string[] = [];
    const files = doorFiles(door);
    for (const file of files) {
      const scan = scanReads(readFileSync(file, "utf8"));
      for (const n of scan.names) read.add(n);
      other.push(...scan.other.map((l) => `${relative(STEPS_DIR, file)}: ${l}`));
    }
    assert.deepEqual(other, [], "a read in a form the scan does not understand");
    assert.ok(read.size >= (door === "UI" ? 40 : 5), `${door}: the scan found ${read.size} names in ${files.length} files — it has not gone blind`);
    const undeclared = [...read].filter((n) => !declared.has(n)).sort();
    assert.deepEqual(undeclared, [], `read in the ${door} files and declared by no ${door} implementation`);
  });
}

test("static bound — the same comparison FAILS when a declaration is taken away", () => {
  const declared = new Set(baseSteps("API").flatMap((s) => (s.params ?? []).map((p) => p.name)));
  declared.delete("sitesSource");
  const read = scanReads(readFileSync(join(STEPS_DIR, "standard.ts"), "utf8")).names;
  assert.deepEqual([...read].filter((n) => !declared.has(n)), ["sitesSource"]);
});
