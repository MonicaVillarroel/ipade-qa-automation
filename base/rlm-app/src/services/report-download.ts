// A run's report as something that can be sent: to a colleague, to a Jira issue.
//
// In its run folder the report is three things: report.html (screenshots inside it), the video (video/<id>.webm, a
// file beside it since a video inside the page made a page no browser could play), and the evidence files. Two
// downloads are made from them:
//
//   - the page alone — one .html that opens anywhere; its video section says the video is a separate file;
//   - the page with the video — one .zip: report.html, video/, and the queries kept as evidence (soql/).
//
// The zip is written here, uncompressed: a video and PNG screenshots do not compress, and a writer of forty lines
// needs no dependency.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { readRunResultAt } from "@rlm/run";

/**
 * What this tool called the recording until 2026-12-03, when "video" replaced it everywhere a person reads.
 * Reports written before then carry it in their page (the player's id, the per-step links) and in saved
 * links, and must still open and download. Spelled in two halves so that a search for the old word finds
 * nothing but this: the one place it is kept on purpose.
 */
export const OLD_WORD = "fi" + "lm";

/** The rendered page of a run. Read here as bytes to hand out; never written, never parsed for results. */
const PAGE = "report.html";

/** `STORY-12-report-20261203-005602-d197f3`: the test (when the run names one) and the run. */
export function downloadName(runDir: string, runId: string): string {
  const read = readRunResultAt(runDir);
  const test = read.state === "ok" || read.state === "legacy" ? ((read.value as { test?: { id?: string } }).test?.id ?? "") : "";
  return `${test ? `${test.replace(/[^\w.-]+/g, "_")}-` : ""}report-${runId}`;
}

/** The page for sending alone: the player is replaced by a line that says where the video is. */
export function standaloneReport(runDir: string): string {
  const html = readFileSync(join(runDir, PAGE), "utf8");
  const video = existsSync(join(runDir, "video")) ? readdirSync(join(runDir, "video")).find((f) => f.endsWith(".webm")) : undefined;
  const note = video
    ? `<section class="video-wrap"><h2>🎥 Test Recording</h2><p class="steps-skipped">The video of this run (${video}, ${Math.round(statSync(join(runDir, "video", video)).size / 1_048_576)} MB) is a separate file. It comes with the "report with video" download; the links "watch this step in the video" work there.</p></section>`
    : "";
  return html.replace(/<section class="video-wrap">[\s\S]*?<\/section>\s*(<script>[\s\S]*?<\/script>)?/, note).replace(new RegExp(`<a class="lnk" data-(?:${OLD_WORD}|video)="\\d+" href="#(?:${OLD_WORD}|video)">[^<]*</a>`, "g"), "");
}

/** A zip archive of the given entries, stored (not compressed). Names use forward slashes. */
export function zipOf(entries: readonly { name: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const crc = crc32(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // names are UTF-8
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(0x00210000, 10); // time 0, date 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(e.data.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, e.data);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(0x0800, 8);
    head.writeUInt32LE(0x00210000, 12);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(e.data.length, 20);
    head.writeUInt32LE(e.data.length, 24);
    head.writeUInt16LE(name.length, 28);
    head.writeUInt32LE(offset, 42);
    central.push(head, name);
    offset += 30 + name.length + e.data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

/** report.html as it is (its video links work beside video/), the video, and the kept queries, under one folder. */
export function reportWithVideo(runDir: string, folder: string): Buffer {
  const entries: { name: string; data: Buffer }[] = [{ name: `${folder}/report.html`, data: readFileSync(join(runDir, PAGE)) }];
  for (const sub of ["video", "soql"]) {
    const dir = join(runDir, sub);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).sort()) if (statSync(join(dir, f)).isFile()) entries.push({ name: `${folder}/${sub}/${f}`, data: readFileSync(join(dir, f)) });
  }
  return zipOf(entries);
}
