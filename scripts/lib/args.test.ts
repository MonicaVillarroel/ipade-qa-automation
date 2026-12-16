// Every case here is a real defect this parser replaced. They are written as the argv a person typed,
// because that is how each one arrived: not as a bug report, but as a command that ran and did
// something other than what it said.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { type ArgSpec, parseArgs, required } from "./args";

class Refused extends Error {}

/** A spec whose refusal throws instead of exiting, so a test can assert on the message. */
const spec = (over: Partial<ArgSpec> = {}): ArgSpec => ({
  usage: "npm run thing -- <org.json> [--scenario name] [--dry-run]",
  value: ["scenario", "products", "epsilon", "label"],
  boolean: ["dry-run", "keep", "replace"],
  positional: "the org config path",
  onRefuse: (m) => {
    throw new Refused(m);
  },
  ...over,
});

const parse = (argv: string[], over: Partial<ArgSpec> = {}) => parseArgs(argv, spec(over));
/** Run `use` against the parsed args (default: just parse) and return the refusal it produced. */
const refusal = (argv: string[], over: Partial<ArgSpec> = {}, use?: (a: ReturnType<typeof parse>) => unknown): string => {
  try {
    const a = parse(argv, over);
    use?.(a);
  } catch (e) {
    if (e instanceof Refused) return e.message;
    throw e;
  }
  throw new Error(`expected a refusal for: ${argv.join(" ")}`);
};

// ══ The four defects, each as the command that produced it ══

test("an UNKNOWN flag is refused — `--dryrun` must never pass for `--dry-run`", () => {
  // The worst instance: `write:verify -- <org> --dryrun` created an Account in a client-facing org,
  // because the flag whose entire purpose is to write nothing was simply not recognised.
  const said = refusal(["org.json", "--dryrun"]);
  assert.match(said, /unknown flag --dryrun/);
  assert.match(said, /did you mean --dry-run\?/, "a near miss is named, since that is what a typo is");
  assert.match(said, /accepts: --scenario --products --epsilon --label --dry-run --keep --replace/);
});

test("an unknown flag that resembles NOTHING is still refused, without a guess", () => {
  const said = refusal(["org.json", "--wildly-different"]);
  assert.match(said, /unknown flag --wildly-different/);
  assert.doesNotMatch(said, /did you mean/, "a suggestion nobody asked for is worse than none");
});

test("a flag VALUE is never read as the positional argument", () => {
  // `compare -- --reference ref.json main.json` took `ref.json` as BOTH the config and the reference,
  // compared the reference org's capture against itself, and printed a clean verdict.
  const a = parse(["--scenario", "quote-only", "org.json"]);
  assert.equal(a.positional, "org.json");
  assert.equal(a.str("scenario"), "quote-only");
});

test("a value flag with no value is refused, not fed the next flag", () => {
  // `freeze --label --replace` wrote a baseline named `--replace`, with `replace` still true.
  assert.match(refusal(["org.json", "--label", "--replace"]), /--label needs a value.*another flag \(--replace\)/s);
  assert.match(refusal(["org.json", "--label"]), /--label needs a value and got none/);
});

test("a numeric flag is validated, never coerced", () => {
  // `--epsilon abc` became NaN and travelled into the comparison AND into report.json's epsilon field.
  // Validated where it is READ, because the constraint (whole? floor?) is known there and not in the
  // spec — so the refusal is asserted the same way a script triggers it, by reading the value.
  assert.match(refusal(["org.json", "--epsilon", "abc"], {}, (a) => a.num("epsilon")), /--epsilon must be a number/);
  assert.equal(parse(["org.json", "--epsilon", "0.01"]).num("epsilon"), 0.01);

  const int = (a: ReturnType<typeof parse>) => a.num("products", { int: true, min: 1 });
  assert.match(refusal(["org.json", "--products", "2.5"], {}, int), /--products must be a whole number of at least 1/);
  assert.match(refusal(["org.json", "--products", "0"], {}, int), /at least 1/);
  assert.equal(int(parse(["org.json", "--products", "25"])), 25);
});

// ══ The ordinary paths still work, or the parser is just a wall ══

test("flags and the positional are read whatever the order", () => {
  for (const argv of [
    ["org.json", "--scenario", "q", "--keep"],
    ["--keep", "org.json", "--scenario", "q"],
    ["--scenario", "q", "--keep", "org.json"],
  ]) {
    const a = parse(argv);
    assert.equal(a.positional, "org.json", argv.join(" "));
    assert.equal(a.str("scenario"), "q");
    assert.equal(a.has("keep"), true);
  }
});

test("absent is undefined, present-and-false is not a thing", () => {
  const a = parse(["org.json"]);
  assert.equal(a.positional, "org.json");
  assert.equal(a.str("scenario"), undefined);
  assert.equal(a.num("epsilon"), undefined);
  assert.equal(a.list("products"), undefined);
  assert.equal(a.has("keep"), false);
});

test("a list splits on commas and drops the gaps a person leaves", () => {
  assert.deepEqual(parse(["org.json", "--products", "A, B ,,C"]).list("products"), ["A", "B", "C"]);
});

// ══ The refusals that keep a wrong run from looking like a narrow one ══

test("two positionals are refused: it is a different run, not a smaller one", () => {
  assert.match(refusal(["a.json", "b.json"]), /two positional arguments given/);
});

test("a script that takes no positional refuses a stray one", () => {
  // Otherwise a path typed at a flags-only command is ignored, and the command runs against something
  // other than what was typed — which is the whole class this parser exists to close.
  const noPositional: ArgSpec = {
    usage: "npm run tree -- [--check]",
    boolean: ["check"],
    value: [],
    onRefuse: (m) => {
      throw new Refused(m);
    },
  };
  let said = "";
  try {
    parseArgs(["--check", "stray.json"], noPositional);
  } catch (e) {
    said = (e as Error).message;
  }
  assert.match(said, /takes no positional argument/);
});

test("the same flag twice is refused rather than last-one-wins", () => {
  assert.match(refusal(["org.json", "--scenario", "a", "--scenario", "b"]), /given more than once/);
});

test("required() refuses a missing positional and names what is missing", () => {
  const s = spec();
  assert.throws(() => required(parse([]), s), (e: Error) => e instanceof Refused && /the org config path/.test(e.message));
  assert.equal(required(parse(["org.json"]), s), "org.json");
});

test("a value that LOOKS like a path is still a value", () => {
  // The inverse of the positional trap: `--label` may legitimately take something path-shaped, and the
  // parser must not start second-guessing which token the operator meant.
  const a = parse(["--label", "pre-r264", "org.json"]);
  assert.equal(a.str("label"), "pre-r264");
  assert.equal(a.positional, "org.json");
});
