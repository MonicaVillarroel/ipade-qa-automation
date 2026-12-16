// ══════════════════════════════════════════════════════════
// ── The base's default NamingPolicy ────────────────────────
// ══════════════════════════════════════════════════════════
//
// `NamingPolicy` has been a port since the ports were written; nothing implemented it,
// because nothing created a record. This is the base default — the shape from
// DATA-LAYOUT §5, with a NEUTRAL prefix.
//
// The prefix is deliberately not a personal or client convention. A client's prefix
// ("Test_API_<initials>") is a Zone B fact and belongs in `custom/{client}/policy/`,
// stated in ENGAGEMENT.md. What the base owns is the SHAPE, and one part of it is not
// optional: `runShort`. A second-resolution timestamp collides the moment two runs start
// in the same second, and run isolation depends on names being unique across CONCURRENT
// runs, not merely within one (ARCHITECTURE — Run isolation).
//
// Why the name matters at all, given that cleanup deletes by Id: the Id is what to
// delete, the name is what a human READS in the org and in a cleanup summary. A stranger
// looking at this org must be able to tell at a glance that a record is test data and
// which run made it — that is what stops someone deleting it manually, or worse, treating
// it as real.

import type { NamingPolicy, TestDataNameInput } from "@rlm/contracts";

/**
 * `MMDD_HHMMSS` — local time.
 *
 * The seconds were added deliberately, and not for uniqueness: `runShort` already guarantees
 * that. They are for a human reading a list view, where several records of one run appear in the
 * same minute and minute resolution leaves their order unknowable. The previous engine had
 * seconds for the same reason.
 */
function stamp(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const d = `${p(now.getMonth() + 1)}${p(now.getDate())}`;
  const t = `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `${d}_${t}`;
}

/** Uppercase, separator-safe: a kind or scenario may not introduce a part boundary of its own. */
const token = (s: string) =>
  s.trim().toUpperCase().replace(/[^A-Z0-9-]+/g, "-").replace(/^-+|-+$/g, "");

/**
 * Build a NamingPolicy around a prefix. An engagement that only differs by prefix calls
 * this instead of restating the format — two implementations of one format is how the
 * cleanup prefix and the create prefix drift apart.
 *
 * The shape (DATA-LAYOUT §5):
 *
 *     {prefix}_{A|U}_{scenario}_{MMDD_HHMMSS}_{runShort}[_{index}]
 *      Zone B   base    base        base        base      base
 *
 * The record KIND was a part until 2026-07-29 and came out: it is redundant everywhere a name is
 * read, because the object type is always adjacent, and it read twice on a scenario that already
 * named it (`…_CREATE-QUOTE_QUOTE_…`). `kind` is still an input, for error context only.
 *
 * The method RENDERS as a single letter (`A`/`U`, 2026-08-18) while the INPUT stays `"API" | "UI"`:
 * downstream systems these records flow into (billing and provisioning integrations) cap name
 * lengths, so every part pays for its characters — but a caller passing a bare letter would be
 * ambiguous, so the long form is still the only accepted input and anything else still throws.
 *
 * `_` separates the parts, so no part may contain one — hence `token()` folds anything else to
 * `-`. Without that a scenario named `commercial_quote` would silently add a part and every
 * reader counting from the right would be off by one.
 */
export function namingPolicy(testDataPrefix: string): NamingPolicy {
  const prefix = testDataPrefix.trim();
  if (!prefix) throw new Error("NamingPolicy needs a non-empty testDataPrefix");
  return {
    testDataPrefix: prefix,
    testDataName(input: TestDataNameInput): string {
      const { kind, method, scenario, index, now, runShort } = input;
      // runShort is required rather than defaulted: a silent "" would produce names that
      // look correct and collide under exactly the conditions this field exists for.
      if (!runShort.trim()) {
        throw new Error(
          `testDataName("${kind}") called without runShort — concurrent runs would collide. ` +
            "Pass the run's short id (DATA-LAYOUT §5).",
        );
      }
      if (method !== "API" && method !== "UI") {
        // Not defaulted to "API". A record named for the wrong executor is a false statement in a
        // client-facing org, and the caller always knows which one it is.
        throw new Error(`testDataName("${kind}") needs method "API" or "UI", got "${method}"`);
      }
      // Rendered short, accepted long — see the factory doc. `A`/`U` still satisfies the rule the
      // long form existed for: a UI record never claims to be an API one.
      const parts = [prefix, method === "API" ? "A" : "U"];
      if (scenario && token(scenario)) parts.push(token(scenario));
      parts.push(stamp(now), runShort.trim());
      // 1-based and zero-padded to two, so a bulk run's rows sort the way they read.
      if (index != null) parts.push(String(index).padStart(2, "0"));
      return parts.join("_");
    },
  };
}

/**
 * The name a run WILL give, before it exists: the policy's own output with its two run-time parts — the
 * stamp and the run's short id — shown as placeholders.
 *
 * Derived by asking the policy for a real name and marking those parts, never by restating the format: the
 * dashboard once rebuilt the name its own way (the scenario's full name where the run uses its code) and
 * showed a name no record ever carried. A policy whose names hold neither part comes back as an example
 * name, which is still the policy's own answer.
 */
export function testDataNameFormat(naming: NamingPolicy, input: Omit<TestDataNameInput, "now" | "runShort" | "index">): string {
  const now = new Date();
  const RUN = "RUNSHORTPLACEHOLDER";
  return naming
    .testDataName({ ...input, now, runShort: RUN })
    .replace(stamp(now), "<MMDD_HHMMSS>")
    .replace(RUN, "<run>");
}

/**
 * The base default. Engagements override the prefix; the format stays here.
 *
 * `T_QA` rather than the longer `RLM_QA` it was until 2026-08-18: the whole name has a length budget
 * imposed from outside this platform, and a neutral default has no business spending six characters
 * of it. `T` still says test data, which is the part's only job.
 */
export const defaultNamingPolicy: NamingPolicy = namingPolicy("T_QA");
