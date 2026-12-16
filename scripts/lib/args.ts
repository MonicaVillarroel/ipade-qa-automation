// ══════════════════════════════════════════════════════════
// ── One argv reader for every entry point ─────────────────
// ══════════════════════════════════════════════════════════
//
// Ten scripts hand-rolled this, and the four ways it went wrong were all the same shape: argv was read
// by asking whether a string happened to be present, never by DECLARING what the script accepts.
//
//   · an unknown flag was ignored rather than refused, so `write:verify -- <org> --dryrun` created an
//     Account in a client-facing org — the flag whose whole purpose is to write nothing failed OPEN.
//     `discover --probeonly` took a full capture and advanced `current`; `tree --chek` rewrote the file
//     it was asked to check.
//   · a flag VALUE placed before the positional path was taken AS the path. `compare -- --reference
//     ref.json main.json` compared the reference org's capture against itself and printed a clean
//     verdict for a comparison nobody asked for.
//   · a flag given no value swallowed the next flag as its value. `freeze --label --replace` wrote a
//     baseline named `--replace`, and `cleanup --run` (no id) silently degraded to report-only while
//     telling the operator about a default they had not chosen.
//   · a numeric flag was coerced, so `--epsilon abc` became NaN and travelled into the comparison and
//     into `report.json`.
//
// None of those threw. Every one of them ran something the operator did not ask for, which is why this
// module refuses rather than guesses: an argument the script cannot name is an argument it cannot honour.
//
// ── Why a declaration and not cleverness ──
//
// The parser needs to know which flags take a VALUE before it can tell a value from a positional, and
// there is no way to infer that from argv alone — `--scenario quote-only` and `--keep quote-only` are
// the same shape. `org-add.ts` worked this out first and carried a local `VALUE_FLAGS` set with a
// comment explaining exactly this; `launch.mjs` and `measure-ui-sessions.ts` each solved one half
// locally. This is that answer, once, where the other nine can reach it.
//
// ── What it deliberately does NOT do ──
//
// No aliases, no `-x` short forms, no `--flag=value`, no type coercion beyond number. Each would be a
// second spelling of something, and a second spelling is a second thing to keep in step with the usage
// string. The usage string is the contract, and `unknown flag` prints it.

export interface ArgSpec {
  /** For the refusal's first line: `npm run <script> -- …`. */
  usage: string;
  /** Flags that take the NEXT token as their value. */
  value?: readonly string[];
  /** Flags that stand alone. */
  boolean?: readonly string[];
  /**
   * What the positional argument is, for the refusal text. Omit when the script takes none — one is
   * then an error, because a script that ignores a stray path is a script that ran against something
   * other than what was typed.
   */
  positional?: string;
  /** Injected by tests; production omits it and the process exits. */
  onRefuse?: (message: string) => never;
}

export interface Args {
  /** The single positional argument, when the spec allows one. */
  positional: string | undefined;
  /** Was this boolean or value flag given at all? */
  has(flag: string): boolean;
  /** The value of a value-flag, or undefined when it was not given. */
  str(flag: string): string | undefined;
  /**
   * A value-flag as a number, refused rather than coerced.
   *
   * Validated HERE rather than at parse time: whether a flag must be whole, and what its floor is, is
   * known at the call site and not in the spec — one `--products` is a count and another could be a
   * ratio. Every script reads every flag it declares, so the refusal still reaches the operator before
   * any work starts.
   *
   * `opts.int` requires a whole number, `opts.min` a floor. A bad value is a refusal and never a
   * fallback: falling back means running a different sweep than the one typed, which is the defect
   * `--products abc` used to produce silently.
   */
  num(flag: string, opts?: { int?: boolean; min?: number }): number | undefined;
  /** A value-flag split on commas, empty entries dropped. */
  list(flag: string): string[] | undefined;
}

/** Levenshtein distance, capped — only used to suggest a flag the operator probably meant. */
function near(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 3) return 99;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j]! + 1,
        cur[j - 1]! + 1,
        prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[n]!;
}

/**
 * Read `argv` against `spec`, refusing anything the spec does not name.
 *
 * Refusals exit **2** — "you pointed me at the wrong thing" — which is the code the entry points
 * already use for a bad argument, as distinct from 1 for "I ran and refuse to proceed".
 */
export function parseArgs(argv: readonly string[], spec: ArgSpec): Args {
  const valueFlags = new Set(spec.value ?? []);
  const boolFlags = new Set(spec.boolean ?? []);
  const known = [...valueFlags, ...boolFlags];

  const refuse = (message: string): never => {
    if (spec.onRefuse) return spec.onRefuse(message);
    console.error(`\n  ${message}\n\n  usage: ${spec.usage}\n`);
    process.exit(2);
  };

  const given = new Map<string, string | true>();
  let positional: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;

    if (!tok.startsWith("--")) {
      if (!spec.positional) {
        return refuse(`this command takes no positional argument, and got: ${JSON.stringify(tok)}`);
      }
      if (positional !== undefined) {
        // Two paths is never a narrowing — it is a different run than one of them describes.
        return refuse(
          `two positional arguments given (${JSON.stringify(positional)} and ${JSON.stringify(tok)}), ` +
            `but this command takes one: ${spec.positional}`,
        );
      }
      positional = tok;
      continue;
    }

    const name = tok.slice(2);
    if (!known.includes(name)) {
      const suggestion = known
        .map((k) => [k, near(k, name)] as const)
        .filter(([, d]) => d <= 2)
        .sort((a, b) => a[1] - b[1])[0]?.[0];
      return refuse(
        `unknown flag ${tok}${suggestion ? ` — did you mean --${suggestion}?` : ""}\n` +
          `  This command accepts: ${known.map((k) => `--${k}`).join(" ") || "(no flags)"}\n` +
          "  Refusing rather than ignoring it: a flag that is silently dropped runs something else.",
      );
    }

    if (given.has(name)) {
      return refuse(`${tok} given more than once — which one was meant is not for this script to guess`);
    }

    if (boolFlags.has(name)) {
      given.set(name, true);
      continue;
    }

    const raw = argv[i + 1];
    if (raw === undefined || raw.startsWith("--")) {
      return refuse(
        `${tok} needs a value${raw === undefined ? " and got none" : `, and the next token is another flag (${raw})`}`,
      );
    }
    given.set(name, raw);
    i++; // the value is consumed here, which is what keeps it from being read as the positional
  }

  const strOf = (flag: string): string | undefined => {
    const v = given.get(flag);
    return typeof v === "string" ? v : undefined;
  };

  return {
    positional,
    has: (flag) => given.has(flag),
    str: strOf,
    list(flag) {
      const v = strOf(flag);
      if (v === undefined) return undefined;
      return v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    },
    num(flag, opts = {}) {
      const v = strOf(flag);
      if (v === undefined) return undefined;
      const n = Number(v);
      if (!Number.isFinite(n) || (opts.int && !Number.isInteger(n)) || (opts.min !== undefined && n < opts.min)) {
        return refuse(
          `--${flag} must be ${opts.int ? "a whole number" : "a number"}` +
            `${opts.min !== undefined ? ` of at least ${opts.min}` : ""}, and got: ${JSON.stringify(v)}`,
        );
      }
      return n;
    },
  };
}

/**
 * The positional argument, refused when absent.
 *
 * Separate from `parseArgs` because "this script needs an org config" is not a parsing rule: several
 * entry points are legitimately callable without one, and the refusal text differs per script.
 */
export function required(args: Args, spec: ArgSpec): string {
  if (args.positional !== undefined) return args.positional;
  if (spec.onRefuse) return spec.onRefuse(`missing ${spec.positional ?? "argument"}`) as never;
  console.error(`\n  missing ${spec.positional ?? "argument"}\n\n  usage: ${spec.usage}\n`);
  process.exit(2);
}
