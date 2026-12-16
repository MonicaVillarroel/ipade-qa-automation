// ══════════════════════════════════════════════════════════
// ── ExternalClientAppAuth — client-credentials flow ───────
// ══════════════════════════════════════════════════════════
//
// The headless/CI strategy: no interactive login on the box, we own the token
// lifecycle (HARVEST #22). Client id and secret come from ENV VARS whose NAMES the
// OrgProfile declares — a secret never sits in an org config, and error messages name
// the missing VARIABLE, never echo a value.
//
// VERIFIED against a live org 2026-07-28: the client-credentials grant works — token, REST
// and `/services/oauth2/userinfo` all succeed, running as the configured Run As user.
//
// LIMIT, measured not assumed: this token CANNOT mint a frontdoor session.
// `POST /services/oauth2/singleaccess` answers `403 Invalid_Scope` even when the External
// Client App itself has the `web` scope enabled — a client-credentials grant carries no
// browser scope at all. Minting a browser session needs a USER-authorized token
// (authorization-code + refresh). That second grant is deliberately NOT implemented here yet;
// it belongs with `rlm-ui-test`, which is the only consumer that needs it. Until it exists,
// parallel UI workers are not possible and `PlaneCaps.ui` stays 1 (see ARCHITECTURE — Connect).

import type { ExternalClientAppConfig } from "@rlm/contracts";
import type { AuthStrategy, OrgCredentials } from "./types";
import { READ_DEADLINE_MS } from "./connection";

/** Conservative token lifetime; a 401 invalidates earlier anyway. */
const TOKEN_TTL_MS = 25 * 60_000;

export class ExternalClientAppAuth implements AuthStrategy {
  readonly kind = "external-client-app" as const;
  private cached: { creds: OrgCredentials; expires: number } | null = null;

  constructor(
    private readonly config: ExternalClientAppConfig,
    /** Injected for tests; defaults to real env + fetch. */
    private readonly env: Record<string, string | undefined> = process.env,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async resolve(): Promise<OrgCredentials> {
    if (this.cached && this.cached.expires > Date.now()) return this.cached.creds;

    const clientId = this.env[this.config.clientIdEnv];
    const clientSecret = this.env[this.config.clientSecretEnv];
    if (!clientId) throw new Error(`env var ${this.config.clientIdEnv} is not set (ECA client id)`);
    if (!clientSecret) {
      throw new Error(`env var ${this.config.clientSecretEnv} is not set (ECA client secret)`);
    }

    const res = await this.fetchFn(`${this.config.loginUrl}/services/oauth2/token`, {
      method: "POST",
      // A token request that never answers would hang every caller waiting for credentials; it is a read
      // in effect (it creates nothing a retry could duplicate), so it takes the read deadline.
      signal: AbortSignal.timeout(READ_DEADLINE_MS),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
      }).toString(),
    });

    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || typeof body["access_token"] !== "string") {
      // OAuth error bodies ({error, error_description}) carry no secret — safe to surface.
      throw new Error(
        `ECA token request failed (${res.status}): ` +
          `${body["error"] ?? "unknown"} ${body["error_description"] ?? ""}`.trim(),
      );
    }
    const creds: OrgCredentials = {
      accessToken: body["access_token"] as string,
      instanceUrl: String(body["instance_url"] ?? ""),
    };
    if (!creds.instanceUrl) throw new Error("ECA token response carried no instance_url");
    this.cached = { creds, expires: Date.now() + TOKEN_TTL_MS };
    return creds;
  }

  invalidate(): void {
    this.cached = null;
  }
}
