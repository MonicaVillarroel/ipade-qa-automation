// ══════════════════════════════════════════════════════════
// ── Which org this PAGE belongs to — said on every call ─────
// ══════════════════════════════════════════════════════════
//
// The server holds one active org, and any tab can switch it. The tab that switches reloads; every other tab
// keeps showing the org it was loaded on. Before this file, such a tab's Run, Freeze or Delete went to the org
// the SERVER was on — another sandbox, under this page's labels.
//
// So this page learns its org once, at load, and names it on every API call (`X-RLM-Org`). The server compares
// (`refuseStaleOrg` in server.ts) and refuses a call from a page that belongs to another org — 409, nothing
// started or changed. The check lives on the server on purpose: a stale page is exactly the page that cannot
// be trusted to check itself. This file only supplies the claim and says what to do when it is refused.
//
// Loaded FIRST (index.html), so no script can call `fetch` before the wrapper is in place.

(function guardPageOrg() {
  const HEADER = "X-RLM-Org";
  const nativeFetch = window.fetch.bind(window);
  let pageOrg = null;

  // The org this page was loaded on. Asked with the native fetch and no claim — the one call that cannot carry
  // one — and only once: a later answer would be the server's org, not this page's.
  const learned = nativeFetch("/api/core/current-org")
    .then((r) => r.json())
    .then((j) => {
      pageOrg = (j && j.org && j.org.org) || null;
    })
    .catch(() => {
      /* no answer — calls go without a claim, and the acting ones are refused by the server (428) */
    });

  const isApi = (url) => {
    try {
      const u = new URL(url, window.location.href);
      // The first path segment, not a "/api/…" string literal: the architecture gate reads every such literal in
      // these scripts as an endpoint the page calls, and a bare prefix is not one.
      return u.origin === window.location.origin && u.pathname.split("/")[1] === "api" && u.pathname !== "/api/core/current-org";
    } catch {
      return false;
    }
  };

  let warned = false;
  function sayStale(body) {
    const msg =
      body && body.staleOrg
        ? `This page was opened on another sandbox — the tool is now on "${body.activeOrg}". Reload the page; nothing was changed.`
        : "This page does not say which sandbox it is for. Reload the page; nothing was changed.";
    if (typeof window.toast === "function") window.toast(msg);
    if (!warned) {
      warned = true;
      console.warn(msg);
    }
  }

  window.fetch = async function fetchForThisPage(input, init) {
    const url = typeof input === "string" ? input : input && input.url;
    if (!isApi(url)) return nativeFetch(input, init);
    await learned;
    const headers = new Headers((init && init.headers) || (typeof input !== "string" && input && input.headers) || undefined);
    if (pageOrg) headers.set(HEADER, pageOrg);
    const res = await nativeFetch(input, { ...(init || {}), headers });
    if (res.status === 409 || res.status === 428) {
      // Read a CLONE, so the caller still gets the body to show its own error.
      res
        .clone()
        .json()
        .then((body) => {
          if (res.status === 428 || (body && body.staleOrg)) sayStale(body);
        })
        .catch(() => {});
    }
    return res;
  };
  window.__pageOrg = () => pageOrg;
})();
