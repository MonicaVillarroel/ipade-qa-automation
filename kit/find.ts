// npm run org:find -- <words…> [--object <ApiName>] [--org <org>] [--rows <n>] [--json]
//
// "What does the org hold about X", answered from the current capture alone — no org call. The first thing a
// test task reads (CLAUDE.md rule 2); a live query is for what a capture does not hold. The answer is built in
// `@rlm/discovery` (find); this file only finds the capture and prints.
//
// Which capture: this checkout's `current` for the org when it has one (a worktree that ran `npm run discover`
// reads what it captured), else the main checkout's. The first line of the answer names it either way.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { engagementPaths } from "@rlm/contracts";
import { findInCapture, readCapture, readCaptureAutomation, renderFind } from "@rlm/discovery";
import { defaultOrg, ENGAGEMENT, ENGAGEMENT_PATH, ENGAGEMENT_ROOT, REPO_ROOT } from "./manifest";

const USAGE = "usage: npm run org:find -- <words…> [--object <ApiName>] [--org <org>] [--rows <n>] [--json]";

function main(): number {
  const args = process.argv.slice(2);
  const words: string[] = [];
  const opts: { object?: string; org?: string; rows?: number; json?: boolean } = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const value = () => {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value\n${USAGE}`);
      return v;
    };
    if (a === "--object") opts.object = value();
    else if (a === "--org") opts.org = value();
    else if (a === "--rows") opts.rows = Number(value());
    else if (a === "--json") opts.json = true;
    else if (a.startsWith("--")) throw new Error(`unknown flag ${a}\n${USAGE}`);
    else words.push(a);
  }
  if (!words.length && !opts.object) throw new Error(`name some words or an object\n${USAGE}`);

  const org = opts.org ?? defaultOrg();
  const here = engagementPaths(join(REPO_ROOT, "custom", ENGAGEMENT));
  const main = engagementPaths(ENGAGEMENT_ROOT);
  const paths = existsSync(here.currentLink(org)) ? here : main;
  if (!existsSync(paths.currentLink(org))) {
    console.log(
      `no capture of "${org}" yet — run: npm run discover -- ${ENGAGEMENT_PATH}/org/${org}.json   (read-only, about four minutes)`,
    );
    return 1;
  }
  const capture = readCapture(paths, org);
  const automation = readCaptureAutomation(paths, org, capture.captureId);
  const result = findInCapture(capture, automation, words, {
    now: new Date(),
    ...(opts.object ? { object: opts.object } : {}),
    ...(opts.rows !== undefined && Number.isFinite(opts.rows) ? { rowsPerAxis: opts.rows } : {}),
  });
  console.log(opts.json ? JSON.stringify(result, null, 2) : amber(renderFind(result), result.about.stale));
  return 0;
}

/**
 * The first line names the capture and its age (`headline` in @rlm/discovery); over seven days it and its warning are
 * painted amber on a terminal, as the dashboard's Discover line is (docs/REDESIGN.md §11.5a, B1.6). Plain text when
 * the output is not a terminal (a chat reads it), or with NO_COLOR; FORCE_COLOR paints anyway.
 */
function amber(text: string, stale: boolean): string {
  const paint = (process.stdout.isTTY || !!process.env["FORCE_COLOR"]) && !process.env["NO_COLOR"];
  if (!stale || !paint) return text;
  const lines = text.split("\n");
  return lines.map((l, i) => (i === 0 || l.startsWith("⚠ OLDER THAN") ? `\x1b[33m${l}\x1b[0m` : l)).join("\n");
}

try {
  process.exitCode = main();
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 2;
}
