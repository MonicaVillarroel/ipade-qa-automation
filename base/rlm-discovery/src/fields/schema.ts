// ══════════════════════════════════════════════════════════
// ── Schema — one describe per object, for the whole run ────
// ══════════════════════════════════════════════════════════
//
// Parent objects are traversed by many axes (`Product2` appears in a dozen dot-paths), so a
// describe-per-use would multiply calls by an order of magnitude for identical answers. This
// caches per run, which is the correct lifetime: a capture is a snapshot, and re-describing
// mid-capture would let the schema shift underneath the rows already read.
//
// Absence is a RESULT here, not an error — same discipline as the probe. A caller asking about
// an object the org does not have gets "ABSENT" and decides what that means; only a non-absence
// failure throws, because that is ours.

import type { Log } from "@rlm/contracts";
import { type FieldDescribe, type OrgConnection, pace, type PaceOptions } from "@rlm/infra";

/** Error text that means the org does not expose the object — an answer, not a failure. */
const ORG_LACKS_IT = /NOT_FOUND|INVALID_TYPE|does not exist|404/i;

export interface SchemaOptions {
  log?: Log;
  paceOptions?: PaceOptions;
}

export class Schema {
  private readonly cache = new Map<string, FieldDescribe[] | "ABSENT">();

  constructor(
    private readonly conn: OrgConnection,
    private readonly opts: SchemaOptions = {},
  ) {}

  /** Describe one object, cached. Returns "ABSENT" when the org does not expose it. */
  async of(object: string): Promise<FieldDescribe[] | "ABSENT"> {
    const hit = this.cache.get(object);
    if (hit) return hit;

    let result: FieldDescribe[] | "ABSENT";
    try {
      result = await this.conn.describe(object);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Absence and a broken call are different answers. Filing the second as ABSENT is how a
      // transport problem becomes a recorded fact about the org.
      if (!ORG_LACKS_IT.test(message)) throw err;
      this.opts.log?.debug("describe: org does not expose it", { object });
      result = "ABSENT";
    }

    this.cache.set(object, result);
    await pace("read", this.opts.paceOptions);
    return result;
  }

  /** Objects described so far — the call count a run actually spent. */
  get described(): string[] {
    return [...this.cache.keys()];
  }
}
