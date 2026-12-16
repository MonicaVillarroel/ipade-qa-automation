// The test's own fingerprints, read again during `test:prove` (2026-12-07).
//
// A proof read its manifest once at the start and recorded that fingerprint, while its replays and its publication
// read the file as it was then: an edit of test.json in between gave a proof that read "changed since proven" at
// once. The script folder is read again too: a replay stamps its own fingerprint, the time after it does not.
// kit/cli.ts asks `ownMoved` before replay 1, after each replay and immediately before the proof is recorded; a
// change refuses the proof the way a change of a file the test stands on does (`midRunChange`, kit/deps.ts).

import { manifestShaOf, readManifest, scriptShaOfDir } from "./manifest";

/** A test's own two fingerprints: its script folder's, and what its manifest makes a run do. */
export interface OwnPrint {
  script: string;
  manifest: string;
}

/** The two fingerprints of the test in `dir`, as it is on disk now. Throws when its test.json cannot be read. */
export const ownPrintOf = (dir: string): OwnPrint => ({ script: scriptShaOfDir(dir), manifest: manifestShaOf(readManifest(dir)) });

/** What of the test itself changed on disk since `before`, in words for a refusal; null when nothing did. */
export function ownMoved(before: OwnPrint, dir: string): string | null {
  let now: OwnPrint;
  try {
    now = ownPrintOf(dir);
  } catch (e) {
    return `its test.json or script cannot be read (${(e as Error).message.split("\n")[0]})`;
  }
  const parts = [...(now.script !== before.script ? ["its script or a file beside it"] : []), ...(now.manifest !== before.manifest ? ["what its test.json makes a run do"] : [])];
  return parts.length ? `${parts.join(" and ")} changed` : null;
}
