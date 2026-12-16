// What `npm run test:new` writes: a manifest, a script that already opens a recorded run, and the notes file.
// Moved out of kit/cli.ts on 2026-12-07 so that a unit test can read it (kit/cli.ts runs a command when it is loaded).

import type { Door, TestKind, TestManifest } from "./manifest";

/**
 * The door a new test starts with: a story or a scenario is about what a person does on screen (`ui`), so its walk
 * and its script may write from the first act; an org, catalog or pricing check starts read-only (`read`). Until
 * 2026-12-07 every kind started as `read` and the session set the door by hand before its walk.
 */
export const scaffoldDoor = (kind: TestKind): Door => (kind === "story" || kind === "scenario" ? "ui" : "read");

/** The three files of a new test. The script is the same for both doors: a query and a check need neither a page nor a write. */
export function scaffoldFiles(kind: TestKind, id: string, title: string, org: string): { manifest: TestManifest; script: string; notes: string } {
  const manifest: TestManifest = {
    id,
    kind,
    title,
    source: "TODO: where the expected values come from (story file, baseline, rule)",
    orgs: [org],
    door: scaffoldDoor(kind),
    writes: [],
    covers: ["TODO"],
    status: "draft",
  };
  const script = `// ${title}\n// How to write a test: kit/README.md. The shape to copy: kit/examples/. What already exists: tests/INDEX.md.\nimport { test } from "@kit";\n\ntest(__dirname, async (run) => {\n  await run.step("TODO: first step", async () => {\n    const rows = await run.snap("TODO name", "SELECT Id FROM Organization");\n    run.check("TODO: what must be true", { expected: 1, actual: rows.length, source: "TODO: where this expectation comes from" });\n  });\n});\n`;
  const notes = scaffoldNotes(kind, id);
  return { manifest, script, notes };
}

/** The six questions a scenario list answers (CLAUDE.md rule 3), in the order the notes ask them. */
export const SCENARIO_QUESTIONS = ["Straight path", "Refusal", "Edges", "Failure on the way", "Control", "Regression"] as const;

/**
 * The notes a new test starts with. A story or a scenario gets the scenario list with the six questions of rule 3
 * already asked, so that a list which stops at the straight path shows its own gaps; the other kinds keep the short form.
 */
export function scaffoldNotes(kind: TestKind, id: string): string {
  const learned = "What was learned writing this test: page quirks, dead ends, open questions.\n";
  if (kind !== "story" && kind !== "scenario") return `# ${id}\n\n${learned}`;
  const rows = SCENARIO_QUESTIONS.map((q) => `| ${q} | TODO: the scenario, or "does not apply, because …" | TODO: the expectation and whose it is |`).join("\n");
  return [
    `# ${id}`,
    "",
    "## Scenarios",
    "",
    "Every question is answered by at least one scenario or by one line saying why it does not apply (CLAUDE.md rule 3;",
    "where to look for each: kit/PLAYBOOK.md, section 3).",
    "",
    "| Question | Scenario | Expected, and whose expectation |",
    "|---|---|---|",
    rows,
    "",
    "Variants (each one is walked): TODO: currency, type of customer, record type, branch.",
    "",
    "Out of the task: TODO.",
    "",
    "## Cases from review",
    "",
    "A case a reviewer found missing: who, when, the case, the version that covers it.",
    "",
    "| Who, when | The case | Covered by version |",
    "|---|---|---|",
    "",
    "## Versions",
    "",
    "| Version | What changed, by whose decision | Proof runs | Video |",
    "|---|---|---|---|",
    "",
    "## Notes",
    "",
    learned,
  ].join("\n");
}
