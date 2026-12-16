// ══════════════════════════════════════════════════════════
// ── serve — the UI and everything already built, in a browser ──
// ══════════════════════════════════════════════════════════
//
//   npm run serve -- custom/<client>/org/<org>.json [--port 4331] [--host 0.0.0.0]
//
// Binds to LOOPBACK unless --host says otherwise. This serves a client's catalog, prices and org
// identity; publishing that to the network is a decision someone should make on purpose.

import { listLibrary } from "../kit/library";
import { findTests, REPO_ROOT } from "../kit/manifest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FlowScenario } from "@rlm/run";
import { loadEnvFile } from "@rlm/infra";
import { engagementPaths } from "@rlm/contracts";
import { readCapture } from "@rlm/discovery";
import { createAppServer } from "@rlm/app";
import { DashboardQueue, ENGAGEMENT_STATE, testLibraryPort } from "./lib/dashboard-tests";
import type { PlanRules } from "../kit/plan";
import { existsSync } from "node:fs";

/**
 * The engagement's plan rules (`<engagement>/expect/price-book.ts` exporting `planRules`), read by path as the ports
 * are: which products a form offers as sellable. Absent → none, and the choices say "sellable = active".
 */
function loadPlanRules(engagementRoot: string): PlanRules | null {
  const file = join(engagementRoot, "expect", "price-book.ts");
  if (!existsSync(file)) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return (require(file) as { planRules?: PlanRules }).planRules ?? null;
  } catch (e) {
    console.log(`  (plan rules not loaded: ${(e as Error).message})`);
    return null;
  }
}
import { loadEngagementPorts, loadScenarioModule } from "./lib/engagement";
import { startLogging } from "./lib/logging";
import { parseArgs, required } from "./lib/args";

loadEnvFile();

// Before any argument is parsed: a refusal and a bad config are exactly the failures worth a
// line on disk, and this installs the crash handlers too.
startLogging("serve");

// `--port abc` reached `server.listen` as NaN and surfaced as "options.port should be >= 0 and <",
// a message that never mentions the flag. `launch.mjs` validated the same flag correctly and its
// sibling did not; the parser makes that impossible to have twice.
const SPEC = {
  usage: "npm run serve -- custom/<client>/org/<org>.json [--port 4331] [--host 127.0.0.1] [--allow-remote]",
  value: ["port", "host"],
  boolean: ["allow-remote"],
  positional: "the org config path",
} as const;
const args = parseArgs(process.argv.slice(2), SPEC);
const configPath = required(args, SPEC);
const flag = (n: string) => args.str(n);

function toolVersion(): string {
  try {
    return (JSON.parse(readFileSync("package.json", "utf-8")) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/**
 * Load the engagement's composition root through the CONFIG PATH, never by name — a base script
 * that imports one client works for exactly that client. ARCHITECTURE says rlm-app receives
 * `ports` from whoever invokes it; this is that invoker, and until it did, the NamingPolicy adapter
 * existed and was unused while the UI composed its own weaker name.
 *
 * The loading itself lives in `lib/engagement.ts` — this script, `e2e-quote` and `e2e-ui` each had
 * their own identical copy, and `discover` needed a fourth.
 */
const loadPorts = (engagementRoot: string) =>
  loadEngagementPorts(engagementRoot, (m) => console.log(`  (${m})`));

/**
 * The engagement's flow scenarios, loaded the same way its ports are — through the CONFIG PATH.
 *
 * Without these `/api/core/run` would still work and would run something DIFFERENT from the CLI
 * running the same scenario name: the base's standard steps, with no client custom step and no
 * client quote fields. A browser run that silently omits steps 4, 6 and 8 while reporting the
 * scenario's name is the kind of quiet divergence this project treats as a defect.
 *
 * Which is why a BROKEN module stops startup rather than serving defaults: this used to swallow every
 * import error, a syntax error included, and serve the base steps under a log line nobody reads on a
 * server. An absent module is still a real state — no scenarios, base steps — and is passed as none.
 */
async function loadScenarios(engagementRoot: string): Promise<readonly FlowScenario[] | undefined> {
  const { scenarios, source } = await loadScenarioModule(engagementRoot);
  return source === "loaded" ? scenarios : undefined;
}

// A non-loopback bind serves a client's catalog and prices, and lets anyone who can reach the port start a
// write run against the client's org — this server has no authentication. It used to print a warning and
// carry on; now it refuses unless the operator says, in so many words, that they know.
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);
if (flag("host") && !LOOPBACK.has(flag("host")!) && !args.has("allow-remote")) {
  console.error(
    `\n✗ refused — --host ${flag("host")} would expose this server to the network, and it has NO authentication:` +
      "\n  anyone who can reach the port could read the catalog and start a write run against the org." +
      "\n  Bind to loopback (the default), or pass --allow-remote if you accept that.\n",
  );
  process.exit(2);
}

async function main() {
  const engagementRoot = dirname(dirname(configPath!));
  const [ports, scenarios] = await Promise.all([
    loadPorts(engagementRoot),
    loadScenarios(engagementRoot),
  ]);
  // The org's queue, owned by this dashboard (docs/REDESIGN.md §11.3, step B3): runs started from the page wait in the
  // queue's files and are started with their ticket. Entries a previous dashboard of this checkout handed over at its
  // exit are adopted now, at their place; entries still waiting at this one's exit are handed over the same way.
  const queue = new DashboardQueue({ checkout: REPO_ROOT, stateDir: ENGAGEMENT_STATE });
  if (queue.claimCheckout()) {
    const adopted = queue.adopt();
    if (adopted.length) console.log(`  adopted ${adopted.length} waiting run(s) a previous dashboard of this checkout handed over`);
  } else console.log("  another dashboard of this checkout is running: this one adopts no waiting runs and hands none over");
  process.on("exit", () => {
    try {
      queue.handOver();
    } catch {
      /* a queue that cannot be written: its entries are cleared by the next reader */
    }
  });
  const paths = engagementPaths(engagementRoot);
  const captures = new Map<string, { at: number; c: ReturnType<typeof readCapture> | null }>();
  const app = createAppServer({
    engagementRoot,
    orgConfigPath: configPath!,
    publicDir: join("base", "rlm-app", "src", "public"),
    toolVersion: toolVersion(),
    ...(ports ? { ports } : {}),
    ...(scenarios ? { scenarios } : {}),
    // The test library lives outside the engine modules, so it is handed in here.
    tests: testLibraryPort({
      queue,
      list: () => listLibrary(),
      // The capture a form's choices come from, read again at most once a minute (a Discover makes a new one).
      capture: (org) => {
        const hit = captures.get(org);
        if (hit && Date.now() - hit.at < 60_000) return hit.c;
        let c: ReturnType<typeof readCapture> | null = null;
        try {
          c = readCapture(paths, org);
        } catch {
          c = null;
        }
        captures.set(org, { at: Date.now(), c });
        return c;
      },
      rules: loadPlanRules(engagementRoot),
      stateDir: ENGAGEMENT_STATE,
      examples: () => findTests().filter((t) => t.example).map((t) => t.manifest.id),
    }),
    ...(flag("port") ? { port: Number(flag("port")) } : {}),
    ...(flag("host") ? { host: flag("host")! } : {}),
  });

  const { host, port } = await app.listen();
  console.log(`rlm-app → http://${host}:${port}`);
  console.log(`  engagement ${engagementRoot} · org config ${configPath}`);
  console.log(
    `  scenarios  ${scenarios?.length ? scenarios.map((s) => s.name).join(" · ") : "none loaded — runs use the base steps only"}`,
  );
  if (host !== "127.0.0.1" && host !== "localhost") {
    console.log(`  ⚠ bound to ${host} — a client's catalog is now reachable from the network.`);
  }
  console.log("  endpoints with no module behind them answer 501 and say which module is missing.");

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      console.log("\nshutting down");
      void app.close().then(() => process.exit(0));
    });
  }
}

main().catch((e) => {
  console.error("serve failed:", (e as Error).message);
  process.exit(1);
});
