// Ports — interfaces Zone B implements; the composition root is where they meet.
//
// `browser` is the one port a MODULE implements rather than an engagement: `rlm-ui-test` supplies it,
// because two tier-3 modules may not import each other. Same mechanism, different implementer.
export * from "./browser";
export * from "./org-profile";
export * from "./persona";
export * from "./policies";
