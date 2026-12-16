// Open the org in the PERSON'S OWN browser, signed in, with no login page.
//
// This is not how a test signs in — a test's browser has one way in, the cookie (SPEC §3a). This is the
// dashboard's "Open Salesforce" button: a person wants to look at the org the tool is working on, as the
// connection the tool already holds. The Salesforce CLI does that itself: `sf org open` asks the org for a
// single-use front-door address and hands it to the browser. The token never passes through this server, a
// page or a log, which is the point: an address carrying a session id once leaked here from a redirect path
// (SPEC §6). Nothing is printed or returned but "opened" or the CLI's own error with any address removed.

import { execFile } from "node:child_process";

/** Pages of the org only: a Lightning path or a record id. Never an outside address. */
const IN_ORG_PATH = /^\/(lightning|[a-zA-Z0-9]{15,18})[\/\w.?=&%-]*$/;

export const isInOrgPath = (path: string): boolean => IN_ORG_PATH.test(path);

export function openOrgInBrowser(alias: string, path?: string): Promise<{ ok: boolean; message: string }> {
  const args = ["org", "open", "--target-org", alias, "--browser", "chrome", ...(path ? ["--path", path] : []), "--json"];
  return new Promise((resolve) => {
    execFile("sf", args, { timeout: 60_000 }, (err, stdout) => {
      if (!err) return resolve({ ok: true, message: "opened" });
      let message = err.message.split("\n")[0] ?? "sf org open failed";
      try {
        message = (JSON.parse(stdout) as { message?: string }).message ?? message;
      } catch {
        // not JSON: keep the first line of the error
      }
      resolve({ ok: false, message: message.replace(/https?:\/\/\S+/g, "<address>") });
    });
  });
}
