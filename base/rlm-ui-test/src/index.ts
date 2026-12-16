// Public surface of rlm-ui-test — the Playwright implementation of the `BrowserDriver` port.
//
// This module exports a FACTORY, not a class. `rlm-run` may not import it (both are tier 3), so the
// only legitimate consumer is the composition root, which hands the factory to a run as the port type.
// Exporting the driver class as well would offer a second, illegal-shaped way in.
export { openLightningSession } from "./drivers/lightning";
// The one way both UI doors obtain a PROVEN session: token from the auth strategy, cookie in memory, the
// driver's landing check, one re-issue on refusal. Exported beside the factory so the rule is not
// re-implemented at each door — which is exactly how the two once drifted.
export {
  openAuthenticatedSession,
  type AuthenticatedSession,
  type OpenAuthenticatedOptions,
  type SessionProvenance,
} from "./session/open";
export { lightningSessionOpener } from "./session/lightning-opener";
// The same session for a test written as a script: Playwright's own page, signed in by the same cookie.
export { openPageSession, type PageSession, type PageSessionOptions } from "./session/page-session";
// Login As, for an org whose personas are reached that way: the composition root hands `loginAsMinter()` to the
// connection factory (the API's persona session); the UI door switches its own browser (`switchUser`).
export { loginAsMinter, switchIntoUser, type SwitchTarget } from "./session/login-as";
