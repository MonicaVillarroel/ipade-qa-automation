// ══════════════════════════════════════════════════════════
// ── The Run-as check, asked ONCE per page and kept until something changes it ──
// ══════════════════════════════════════════════════════════
//
// Asking the org about every identity switches into each QA role (Login As) and reads its rights, so the page
// asks once — at load, which every sandbox switch is — and the header's dot and the Run-as list share that answer.
// This file holds the rules for that shared answer and nothing else, with NO load-time side effects, so the shipped
// source is what `public.test.ts` executes:
//
//   - only the NEWEST check may change the page. A check started before a Log in / Rebind can answer after the check
//     started by it; its answer is returned marked `current: false`, and callers drop it;
//   - an error is never kept. A non-2xx answer, or a body without the shape the list renders, empties the cache, so
//     the next open asks again instead of showing the failure forever;
//   - 409 is its own case: the server refused a page that belongs to another sandbox (`app-org-guard.js`). Nothing in
//     it is applied, and the message says to reload;
//   - the time of the last SUCCESSFUL check is kept, because the answer now lives until someone re-checks.
//
// The UI only. A run never reads this: the server proves the identity it runs as, every time (`openAs`).

(function personaVerifyModule() {
  /**
   * @param {(url: string) => Promise<Response>} fetchFn — the page's fetch (through the org guard)
   * @param {() => number} [now]
   */
  window.createPersonaVerifier = function createPersonaVerifier(fetchFn, now) {
    const clock = now || (() => Date.now());
    let generation = 0;
    let inflight = null; // { gen, promise } — the newest check while it runs
    let last = null; // { data, at } — the newest SUCCESSFUL answer

    async function ask(gen) {
      let res;
      try {
        res = await fetchFn("/api/core/personas?verify=1");
      } catch (e) {
        return { ok: false, gen, message: `the dashboard did not answer (${(e && e.message) || e})` };
      }
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      if (res.status === 409) {
        return { ok: false, gen, stale: true, message: (body && body.error) || "this page belongs to another sandbox — reload it" };
      }
      if (!res.ok) return { ok: false, gen, message: (body && body.error) || `the check failed (HTTP ${res.status})` };
      if (!body || !Array.isArray(body.options) || !Array.isArray(body.status)) {
        return { ok: false, gen, message: "the check answered in a shape this page cannot show" };
      }
      // The server made no check because test sessions are at work on the org (a Login As would disturb them).
      // An answer that is not a check is not kept: the next opening asks again.
      // The personas still come with it (`roles`), so the list can show them, disabled, with the reason in one line.
      if (body.skipped) return { ok: false, gen, skipped: true, message: body.skipped, roles: body.options };
      return { ok: true, gen, data: body, at: clock() };
    }

    /**
     * The shared answer. `force` starts a new check (a Log in, a Rebind, the list's re-check); otherwise the running
     * check is joined, or the kept answer returned. Every result says whether it is still `current`.
     */
    function get(force) {
      if (!force && inflight) return inflight.promise;
      if (!force && last) return Promise.resolve({ ok: true, current: true, data: last.data, at: last.at });
      const gen = ++generation;
      const promise = ask(gen).then((r) => {
        const current = gen === generation;
        if (current) {
          inflight = null;
          last = r.ok ? { data: r.data, at: r.at } : null;
        }
        return { ...r, current };
      });
      inflight = { gen, promise };
      return promise;
    }

    return {
      get,
      /** When the kept answer was checked, or null when there is none. */
      lastAt: () => (last ? last.at : null),
    };
  };
})();
