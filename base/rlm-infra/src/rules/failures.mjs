// ══════════════════════════════════════════════════════════════════════
// ── The only sentences a sign-in or connection failure is reported in ─
// ══════════════════════════════════════════════════════════════════════
//
// What the Salesforce CLI, the HTTP driver or the org says when something fails can hold a credential: an
// `Authorization: Bearer …` header in a dumped request, an `accessToken` line of a JSON answer, a session id in
// a URL. So that text is READ, to decide which kind of failure it is, and never repeated: the caller gets one of
// the fixed sentences below. This is the one list; `org:whoami`, `doctor`, `setup:state`, the engine's own CLI
// sign-in (`SfCliAuth`) and the org-use gate all report through it. Plain JavaScript, no import.

/** The only sentences a failure is ever reported in. The CLI's own words are never printed. */
export const FAILURES = {
  "cli-missing": "the Salesforce CLI is not installed. Install it: bash setup.sh --install-only   (Windows: setup.cmd --install-only)",
  "not-signed-in": "nobody is signed in under this alias on this machine. Sign in: npm run org:login -- <alias> --instance-url <the org's login address>",
  expired: "the sign-in under this alias has expired or was revoked. Sign in again: npm run org:login -- <alias> --instance-url <the org's login address>",
  network: "the Salesforce CLI could not reach Salesforce: the network, a VPN or a proxy. Nothing is wrong with the sign-in itself as far as can be told",
  address: "the login address was not accepted: it must be the sandbox's own address (https://<name>.sandbox.my.salesforce.com) or https://test.salesforce.com",
  "timed-out": "the sign-in was not finished in time: the browser window was closed or left open. Run the same command again",
  other: "the Salesforce CLI failed; run it yourself in a terminal to see why (its message is not shown here, because it can hold a credential)",
};

/**
 * Which of the fixed failures a CLI result is. The result's text is read to decide and for nothing else.
 * `r` is what `spawnCli` returns: `{ status, stdout, stderr, error, notFound, signal }`.
 */
export function failureOf(r) {
  if (r?.notFound || r?.error?.code === "ENOENT") return "cli-missing";
  if (r?.error?.code === "ETIMEDOUT" || r?.signal === "SIGTERM") return "timed-out";
  const text = `${r?.stdout ?? ""}\n${r?.stderr ?? ""}\n${r?.error?.message ?? ""}`;
  if (/NoOrgFound|NamedOrgNotFound|No authorization information|No org configuration found|not authenticated|AuthInfoCreationError/i.test(text)) return "not-signed-in";
  if (/expired|invalid_grant|RefreshTokenAuthError|INVALID_SESSION_ID|Bad_OAuth_Token|revoked/i.test(text)) return "expired";
  if (/DomainNotFound|invalid.{0,20}(instance|login).{0,10}url|not a valid.{0,20}url|ERR_INVALID_URL/i.test(text)) return "address";
  if (/timed? ?out|AuthTimeout|DeviceLoginTimeout/i.test(text)) return "timed-out";
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ETIMEDOUT|network|socket hang up|certificate|proxy|getaddrinfo/i.test(text)) return "network";
  return "other";
}

/** The category of anything that was thrown or returned: an Error, a spawn result, a string. */
export function failureCategory(e) {
  if (e && typeof e === "object" && typeof e.failure === "string" && e.failure in FAILURES) return e.failure;
  if (typeof e === "string") return failureOf({ stderr: e });
  if (e instanceof Error) return failureOf({ stderr: `${e.message}\n${e.stderr ?? ""}\n${e.stdout ?? ""}`, error: e, notFound: e.name === "SfSpawnUnavailableError" });
  return failureOf(e ?? {});
}

/** The fixed sentence for anything that was thrown or returned. */
export function failureSentence(e) {
  return FAILURES[failureCategory(e)];
}

/** What is said when the kind of failure could not be told and the CLI was not what failed. */
export const UNSAID = "the question failed, and why is not shown here because the error's own text can hold a credential; run  npm run org:whoami -- <alias>  to see the sign-in";

/** The fixed sentence for a failed request to the org (not a CLI call): the CLI's sentences where they fit, else `UNSAID`. */
export function requestFailureSentence(e) {
  const c = failureCategory(e);
  return c === "other" || c === "cli-missing" ? UNSAID : FAILURES[c];
}
