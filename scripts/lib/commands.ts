// ══════════════════════════════════════════════════════════
// ── A CLI's flags, read through the doors' ONE normalizer ──
// ══════════════════════════════════════════════════════════
//
// The flags are parsed by `args.ts` (types, unknown flags); what they MEAN is decided by `normalizeRunCommand`
// / `normalizeBulkCommand` in `rlm-run` — the same functions the HTTP routes call. So `--products 3 --pbe x`
// is refused here for the same reason, in the same words, as the same body POSTed to the server.

import {
  normalizeBulkCommand,
  normalizeRunCommand,
  type BulkCommand,
  type CommandResult,
  type RunCommand,
} from "@rlm/run";

function orExit<T>(result: CommandResult<T>): T {
  if (result.ok) return result.command;
  console.error(`\n  ${result.errors.join("\n  ")}\n  Nothing was started.\n`);
  process.exit(2);
}

/** The single-run flags every run script shares, as the canonical request. Only flags given are set. */
export interface RunFlags {
  persona?: string | undefined;
  scenario?: string | undefined;
  steps?: string[] | undefined;
  skip?: string[] | undefined;
  /** `--products N` — N products by role. */
  products?: number | undefined;
  keep: boolean;
  dryRun: boolean;
  /** UI door: `--headed`. */
  headed?: boolean | undefined;
  /** UI door: values a UI step reads by name (`--stage`, `--forecast`). */
  uiOptions?: Record<string, unknown> | undefined;
}

export function runCommandFromFlags(flags: RunFlags, door: "API" | "UI"): RunCommand {
  return orExit(
    normalizeRunCommand(
      {
        ...(flags.persona !== undefined ? { persona: flags.persona } : {}),
        ...(flags.scenario !== undefined ? { scenario: flags.scenario } : {}),
        ...(flags.steps !== undefined ? { steps: flags.steps } : {}),
        ...(flags.skip !== undefined ? { skip: flags.skip } : {}),
        ...(flags.products !== undefined ? { productCount: flags.products } : {}),
        // `--keep` is the CLI's spelling of `cleanup: false`; no flag is the same as the body omitting it.
        ...(flags.keep ? { cleanup: false } : {}),
        ...(flags.dryRun ? { dryRun: true } : {}),
        ...(door === "UI" && flags.headed ? { watch: true } : {}),
        ...(door === "UI" && flags.uiOptions && Object.keys(flags.uiOptions).length ? { uiOptions: flags.uiOptions } : {}),
      },
      door,
    ),
  );
}

/** The sweep's flags as the canonical sweep request. */
export interface BulkFlags {
  persona?: string | undefined;
  scenario?: string | undefined;
  products?: number | undefined;
  pbeIds?: string[] | undefined;
  groups?: Record<string, string> | undefined;
  kind?: string | undefined;
  batch?: number | undefined;
  addresses?: string | undefined;
  /** `--book` — the price book to sweep in, which the browser's handed-over line carries. */
  pricebookId?: string | undefined;
  keep: boolean;
}

export function bulkCommandFromFlags(flags: BulkFlags): BulkCommand {
  return orExit(
    normalizeBulkCommand({
      ...(flags.persona !== undefined ? { persona: flags.persona } : {}),
      ...(flags.scenario !== undefined ? { scenario: flags.scenario } : {}),
      ...(flags.products !== undefined ? { products: flags.products } : {}),
      ...(flags.pbeIds?.length ? { pbeIds: flags.pbeIds } : {}),
      ...(flags.groups && Object.keys(flags.groups).length ? { groups: flags.groups } : {}),
      ...(flags.kind !== undefined ? { kind: flags.kind } : {}),
      ...(flags.batch !== undefined ? { batch: flags.batch } : {}),
      ...(flags.addresses !== undefined ? { addresses: flags.addresses } : {}),
      ...(flags.pricebookId !== undefined ? { pricebookId: flags.pricebookId } : {}),
      ...(flags.keep ? { cleanup: false } : {}),
    }),
  );
}
