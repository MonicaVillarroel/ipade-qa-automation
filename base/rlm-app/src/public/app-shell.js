// RLM QA — shell chrome (2b.1). Header/nav, sandbox switcher, Daily API
// bar, visible restart stub. The shell only toggles section VISIBILITY (display) so a run in flight inside a
// section survives navigation away and back (no DOM teardown).

const $s = (id) => document.getElementById(id);

// ── section nav (display toggle only — keeps a run in flight alive) ──
// Three tabs (REDESIGN 10.7): Products & Baselines went on 2026-12-04, into Catalog & Scenarios → Reference.
const SECTIONS = ["tests", "catalog", "history"];

// The section the tool lands on, in ONE place.
//
// It used to be spelled out twice — a `hidden` class in the markup and a `s !== "products"` test in
// checkOnboardStatus — and the two could disagree, which is exactly what happened: the markup was
// changed to open on the tests and that forEach kept forcing Products visible, while leaving the nav
// highlight alone. The header said one thing and the panel showed another.
//
// Anything that changes the landing section must go through switchSection, because that is the only
// function that sets the panel AND the nav together.
const DEFAULT_SECTION = "tests";

// ── Where you were, across a reload ──
//
// The logic lives in `app-place.js`, which has no side effects at load and can therefore be executed by a
// gate — this file cannot, because it initialises the app at load. These three lines are the local
// vocabulary: the valid section list and the default belong HERE, so `app-place.js` stays ignorant of the
// UI shape.
const rememberPlace = (section, subtab) => window.placeRemember(SECTIONS, section, subtab);
const landingSection = () => window.placeLanding(SECTIONS, DEFAULT_SECTION);

/**
 * Escape for an HTML attribute or a text node.
 *
 * `app-tests.js` has the full `esc` and this file loads before it, so rather than reorder the scripts
 * for one call the five characters that matter live here too. Bounded duplication: a third copy means
 * the load order is the thing to change.
 */
function escAttr(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function switchSection(section) {
  if (window.__onboarding) return; // welcome-connect owns the screen until reload
  SECTIONS.forEach((s) =>
    $s(`section-${s}`).classList.toggle("hidden", s !== section),
  );
  document
    .querySelectorAll(".section-nav")
    .forEach((b) =>
      b.classList.toggle("active", b.dataset.section === section),
    );

  // ── Fire the revealed section's loader here, the one function that reveals a section ──
  //
  // Measured 2026-08-05: a loader that ran only from a sub-tab CLICK left a section's first open on its
  // "Open to load…" placeholder. Loaders are idempotent and cached, so a switch costs nothing when the data is
  // in hand. Remembered here for the same reason.
  rememberPlace(section);
  // The one History has no sub-tab row (its Recycle Bin opens from the card's icon), so its loader is fired here.
  if (section === "history" && typeof window.onHistorySection === "function") window.onHistorySection();
  // Catalog & Scenarios has no sub-tab row either.
  if (section === "catalog" && typeof window.onCatalogSection === "function") window.onCatalogSection();
}
window.switchSection = switchSection;

// ── The one History: the list, or its Recycle Bin ──
function switchHistPanel(panel) {
  ["runs", "recycle"].forEach((p) => $s(`hist-${p}`).classList.toggle("hidden", p !== panel));
  if (panel === "runs" && typeof window.renderHistory === "function") window.renderHistory("all");
  if (panel === "recycle" && typeof window.renderTrash === "function") window.renderTrash("all");
}
window.switchHistPanel = switchHistPanel;

// ── sandbox switcher ────────────────────────────────────
let sandboxPanelOpen = false;
function toggleSandboxPanel() {
  sandboxPanelOpen = !sandboxPanelOpen;
  $s("sandboxPanel").style.display = sandboxPanelOpen ? "block" : "none";
  // One header panel at a time: opening this one closes Run as.
  if (sandboxPanelOpen && personaPanelOpen) togglePersonaPanel();
  if (sandboxPanelOpen) loadSandboxList();
}

// ── The two header panels close on Escape and on a click outside them ──
function closeHeaderPanels(except) {
  if (sandboxPanelOpen && except !== "sandbox") toggleSandboxPanel();
  if (personaPanelOpen && except !== "persona") togglePersonaPanel();
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeHeaderPanels();
});
document.addEventListener("click", (e) => {
  const inSandbox = e.target.closest && e.target.closest("#sandboxSwitcher");
  const inPersona = e.target.closest && e.target.closest("#personaSwitcher");
  // A click that re-rendered its own panel (Switch, Use) can leave the DOM before this runs: still inside.
  if (!e.target.isConnected) return;
  closeHeaderPanels(inSandbox ? "sandbox" : inPersona ? "persona" : undefined);
});
window.toggleSandboxPanel = toggleSandboxPanel;

async function loadActiveSandbox() {
  try {
    const a = await (await fetch("/api/sandboxes/active")).json();
    // Badge shows the org's DISPLAY NAME (label), not the raw alias.
    $s("sandboxBadgeLabel").textContent = a.label || a.alias || "?";
    // The test forms' "Ready to run on <org>" is DERIVED from this badge, so it has to follow it.
    // Two reasons it is here and not only in the tab hooks: the badge loads asynchronously, so a
    // form rendered before it has nothing to copy; and the hooks fire on a SWITCH, so the org name
    // on the tab the app OPENS ON would never be filled — leaving the markup placeholder, which is
    // the literal words "the connected org". A placeholder that reads as a fact is the defect this
    // UI has already shipped once. It also fixes switching org while sitting on a test tab.
    if (window.updateStatusOrg) window.updateStatusOrg();
    // What KIND of org this is, read from the org itself — never the word "Sandbox" by
    // default. An em dash when unknown: an unanswered question, not a claim.
    const kindEl = $s("sandboxKind");
    if (kindEl) kindEl.textContent = a.kind || "—";
    // User badge shows the connected USERNAME (fallback to alias if unresolved).
    $s("usernameDisplay").textContent = a.username || a.alias || "—";
    window.__activeInstanceUrl = a.instanceUrl || null;
    window.__activeAlias = a.alias || null;
    window.__activeMethod = a.method || null;
    // 2b.2b — honest auth check for the active org: surface Reauth if the token
    // expired (onboarded-but-unauthed), or "cannot reach org" if environmental.
    checkActiveAuth(a);
  } catch {
    $s("sandboxBadgeLabel").textContent = "?";
  }
}

// ── Reauth affordance (2b.2b) ───────────────────────────
// Reads the HONEST /status probe for the active org and shows the right recovery
// in the header: Reauth for a dead token, "cannot reach org" for a network blip.
async function checkActiveAuth(active) {
  const wrap = $s("authAffordance");
  if (!wrap) return;
  // No configured active org → onboarding owns the screen; nothing to show.
  if (!active || !active.alias || !active.method) {
    wrap.classList.add("hidden");
    return;
  }
  try {
    const s = await (
      await fetch(`/api/sandboxes/${encodeURIComponent(active.alias)}/status`)
    ).json();
    const dot = $s("userDot");
    if (s.authed) {
      wrap.classList.add("hidden");
      if (dot) dot.classList.remove("disconnected");
      return;
    }
    if (dot) dot.classList.add("disconnected");
    if (s.reachable === false) {
      // Environmental — reauth would NOT help. Offer a re-check, not Reauth.
      // ESCAPED. `s.reason` is the server's redacted exception text, and a `"` in an sf CLI or fetch
      // error ended the attribute and turned the remainder into markup. This file loads BEFORE the one
      // that defines `esc`, so it carries its own — small and local rather than a load-order change.
      wrap.innerHTML =
        '<span class="auth-warn" title="' +
        escAttr(s.reason || "environmental") +
        '">&#9888; Cannot reach org</span>' +
        '<button class="btn-reauth" title="Re-check" onclick="loadActiveSandbox()">&#x21bb;</button>';
    } else {
      // Token dead — Reauth fixes it. Label by path.
      const label =
        active.method === "cli" ? "Re-login via SF CLI" : "Re-authorize";
      wrap.innerHTML =
        '<button class="btn btn-outline btn-sm btn-reauth-action" onclick="reauthActive()">&#x1F511; ' +
        label +
        "</button>";
    }
    wrap.classList.remove("hidden");
  } catch {
    /* status unreachable — leave chrome as-is */
  }
}

/**
 * Sign one identity in through `POST /api/core/personas/login` — `sf org login web`, then the org's own
 * answer about whose token it stored (a wrong user is logged straight back out by the server). `id` is a
 * persona id, or "default" for the org's own alias. Resolves `{ ok, message }`; never throws.
 */
async function loginIdentity(id) {
  let outcome = { ok: false, message: "the login stream ended without an answer" };
  try {
    // `ssePost` lives in app-tests.js, which loads after this file — available by the time anyone clicks.
    await ssePost("/api/core/personas/login", { id }, (ev) => {
      if (ev.type === "log") toast(ev.message);
      if (ev.type === "done") outcome = { ok: true, message: ev.message };
      if (ev.type === "error") outcome = { ok: false, message: ev.message };
    });
  } catch (e) {
    outcome = { ok: false, message: String(e.message || e) };
  }
  return outcome;
}
window.loginIdentity = loginIdentity;

// Reauth the active org. An SF CLI org signs in through the same login route the `Run as` list uses —
// the harvested `/connect` it called answered 501, so this button could only ever fail. An External
// Client App org keeps its own path.
async function reauthActive() {
  const alias = window.__activeAlias;
  if (!alias) return;
  const wrap = $s("authAffordance");
  if (window.__activeMethod !== "eca") {
    if (wrap) wrap.innerHTML = '<span class="auth-warn">&#8987; Waiting for sign-in in the browser…</span>';
    const r = await loginIdentity("default");
    toast(r.ok ? `Reconnected. ${r.message}` : `Login failed: ${r.message}`);
    loadActiveSandbox();
    // Your own sign-in changed: every Login-As role is re-checked from it, not read from the page-load answer.
    if (window.refreshPersonaStatus) window.refreshPersonaStatus(true);
    return;
  }
  try {
    const conn = await (
      await fetch(`/api/sandboxes/${encodeURIComponent(alias)}/connect`, {
        method: "POST",
      })
    ).json();
    if (conn.error) throw new Error(conn.error);
    if (conn.method === "eca" && conn.authUrl) {
      window.open(conn.authUrl, "_blank");
      toast("Complete login in the opened tab…");
    } else {
      toast("Browser opened — complete the SF CLI login…");
    }
    if (wrap)
      wrap.innerHTML = '<span class="auth-warn">&#8987; Reconnecting…</span>';
    // Poll the honest /status until authed (reuse the 2b.2a helper).
    const ok = await pollAuth(alias);
    if (!ok) {
      toast("Login not completed (timed out). Try again.");
      loadActiveSandbox();
      return;
    }
    toast("Reconnected.");
    // Refresh the header — username reappears, affordance clears. No reload needed.
    loadActiveSandbox();
  } catch (e) {
    toast("Reauth failed: " + (e.message || e));
    loadActiveSandbox();
  }
}
window.reauthActive = reauthActive;
window.loadActiveSandbox = loadActiveSandbox;

async function loadSandboxList() {
  const el = $s("sandboxList");
  el.textContent = "Loading…";
  try {
    const list = await (await fetch("/api/sandboxes")).json();
    if (!list.length) {
      el.innerHTML =
        '<div class="sandbox-row"><div class="sandbox-row-info muted">No sandboxes configured.</div></div>';
      return;
    }
    el.innerHTML = list
      .map((s) => {
        // Show HOW each org is connected: SF CLI (Strategy 1) vs External Client
        // App (Strategy 0) — derived from the `method` flag (no secret exposed).
        const method = s.method === "eca" ? "External Client App" : "SF CLI";
        // A broken config has no profile to activate: it is shown so nobody adds it twice, never as a Switch.
        const right = s.active
          ? '<span class="pass">● active</span>'
          : s.broken
            ? '<span class="muted">cannot be used</span>'
            : `<button class="btn btn-outline btn-sm" onclick="switchSandbox('${s.alias}')">Switch</button>`;
        return (
          `<div class="sandbox-row${s.active ? " active" : ""}">` +
          `<div class="sandbox-row-info">` +
          `<div class="sandbox-row-name">${s.label || s.alias}</div>` +
          `<div class="sandbox-row-url">${s.alias} · via ${method}</div>` +
          `</div>` +
          `<div class="sandbox-row-actions">${right}</div>` +
          `</div>`
        );
      })
      .join("");
  } catch (e) {
    el.textContent = "Failed to load sandboxes.";
  }
}
window.loadSandboxList = loadSandboxList;

async function switchSandbox(alias) {
  try {
    const r = await fetch("/api/sandboxes/active", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alias }),
    });
    if (!r.ok) {
      toast("Switch failed: " + ((await r.json()).error || r.status));
      return;
    }
    // Reload → the whole page re-inits for the new org. An un-onboarded org
    // (no data/{org}/) renders the CPQ onboard-state via profile-status (no crash).
    window.location.reload();
  } catch (e) {
    toast("Switch failed: " + e);
  }
}
window.switchSandbox = switchSandbox;

// ── Run as — the persona the next run acts as ─────────────
//
// ONE selector for every form (the header, beside the org), so the API and UI doors cannot run as two
// different users from one screen. Every run request carries the choice as `persona` — see
// `personaField()` — and the server proves it against the org before anything is created; this list is
// a convenience, never the check. The choice is remembered per org in this browser only: which role a
// person is testing is their own working state, not something another viewer should inherit.
let personaState = null;
let personaPanelOpen = false;
const personaKey = () => `rlm.persona.${window.__activeAlias || "org"}`;
function readPersonaChoice() {
  try {
    return localStorage.getItem(personaKey());
  } catch {
    return null;
  }
}
function writePersonaChoice(id) {
  try {
    localStorage.setItem(personaKey(), id);
  } catch {
    /* private window or blocked storage — the choice simply lasts until reload */
  }
}

/** The chosen persona id, or null when this engagement declares none (the server then uses the org's user). */
function activePersona() {
  if (!personaState || !personaState.declared) return null;
  const stored = readPersonaChoice();
  const selectable = personaState.options.filter((o) => o.bound).map((o) => o.id);
  return stored && selectable.includes(stored) ? stored : personaState.default;
}
window.activePersona = activePersona;

/** Spread into every run request body: `{ persona }` when there is a choice to send, `{}` otherwise. */
function personaField() {
  const id = activePersona();
  return id ? { persona: id } : {};
}
window.personaField = personaField;

/** The chosen persona's label — what the header and the forms' "Ready to run" line print. */
function activePersonaLabel() {
  const id = activePersona();
  const o = id && personaState ? personaState.options.find((x) => x.id === id) : null;
  if (!o) return null;
  return o.id === "default" ? o.username || o.label : o.label;
}
window.activePersonaLabel = activePersonaLabel;

async function loadPersonas() {
  const wrap = $s("personaSwitcher");
  if (!wrap) return;
  try {
    personaState = await (await fetch("/api/core/personas")).json();
  } catch {
    personaState = null;
  }
  if (!personaState || !personaState.declared) {
    wrap.style.display = "none";
    return;
  }
  wrap.style.display = "";
  // ONE identity control: the header's username badge described the org alias, which is now the
  // "Org user" row of this list. Its reload button stays; the name and the dot go.
  for (const id of ["usernameDisplay", "userDot"]) {
    const el = $s(id);
    if (el) el.style.display = "none";
  }
  renderPersonaBadge();
  // The badge's dot is the org's answer, so it is asked for — in the background, after the badge has
  // already rendered: a token resolve per identity must not hold up the header.
  // NOT at load any more (2026-12-03). The check switches into each QA role with Login As, and every such switch
  // from the operator's session throws his other open sessions out for a moment (the org answers them 401): each
  // load or refresh of this page was breaking the test runs in progress. The check is made when the Run-as list
  // is opened or re-checked by hand, and the server refuses it while sessions are at work.
}

let personaStatus = [];
// ── ONE verification per page, shared by the header's dot and the Run-as list ──
//
// Asked at page load — which every sandbox switch is — and reused by the list; asked again only after a Log in, a
// Connect, a re-auth or the list's re-check. The rules (newest check only, errors never kept, 409 = another sandbox,
// the time of the last good answer) live in `app-persona-verify.js`, where they are tested.
const personaVerifier = window.createPersonaVerifier((url) => window.fetch(url));
function personaVerified(force) {
  return personaVerifier.get(force === true);
}
async function refreshPersonaStatus(force) {
  const r = await personaVerified(force === true);
  if (!r.current) return; // a newer check owns the header
  personaStatus = r.ok ? r.data.status || [] : [];
  renderPersonaDot();
}

function renderPersonaDot() {
  const dot = $s("personaDot");
  if (!dot) return;
  const st = personaStatus.find((x) => x.id === activePersona());
  // NOT READY is its own state: the token is fine, but a run would refuse this user — rights unfit or unread.
  const state = !st ? "unknown" : !st.ok || st.ready === false ? "unauth" : st.username ? "active" : "auth";
  dot.className = `sandbox-dot ${state}`;
  dot.title = !st
    ? "not checked yet"
    : !st.ok
      ? st.login
        ? `not logged in on this machine — ${st.login}`
        : st.reason
      : st.ready === false
        ? `not ready — ${st.notReady}`
        : st.username
          ? `verified by the org as ${st.username}${st.checks ? ` · ${st.checks}` : ""}`
          : "connected, identity not verifiable";
}

function renderPersonaBadge() {
  $s("personaBadgeLabel").textContent = activePersonaLabel() || "—";
  renderPersonaDot();
  const cleanup = personaState.options.find((o) => o.id === personaState.cleanup);
  $s("personaCleanupHint").textContent = cleanup
    ? `Cleanup always runs as ${cleanup.id === "default" ? cleanup.username || cleanup.label : cleanup.label}.`
    : "";
  if (window.updateStatusOrg) window.updateStatusOrg();
}

function togglePersonaPanel() {
  personaPanelOpen = !personaPanelOpen;
  $s("personaPanel").style.display = personaPanelOpen ? "block" : "none";
  if (personaPanelOpen && sandboxPanelOpen) toggleSandboxPanel();
  if (personaPanelOpen) loadPersonaList();
}
window.togglePersonaPanel = togglePersonaPanel;

// The list asks the ORG about every bound identity (`?verify=1`) — the same proof a run makes — so an
// alias nobody has logged in reads as such here rather than as a refusal after Run was pressed.
async function loadPersonaList(force) {
  const el = $s("personaList");
  el.textContent = "Checking each identity with the org…";
  try {
    const r = await personaVerified(force === true);
    // An older check answering late: the newest one renders the list, never this one.
    if (!r.current) return personaPanelOpen ? loadPersonaList(false) : undefined;
    // A message that ends a sentence of its own is not given a second full stop ("ended.. Open").
    const said = String(r.message || "").replace(/[.\s]+$/, "");
    if (!r.ok && r.skipped && Array.isArray(r.roles)) {
      // Tests are at work on the org: the roles are still listed, none selectable, the reason once above them.
      el.innerHTML =
        `<div class="sandbox-row-meta">${escAttr(said)}.</div>` +
        r.roles
          .map(
            (o) =>
              `<div class="sandbox-row sandbox-row-disabled" aria-disabled="true" style="opacity:0.55"><div class="sandbox-row-info">` +
              `<div class="sandbox-row-name">${escAttr(o.id === "default" ? `${o.label} (your own user on this org)` : o.label)}` +
              `${o.id === activePersona() ? " · selected" : ""}</div></div>` +
              `<div class="sandbox-row-actions"><span class="muted">not checked now</span></div></div>`,
          )
          .join("");
      return;
    }
    if (!r.ok) {
      el.textContent = r.stale
        ? `${said} — nothing from this check was applied.`
        : `Could not check the identities: ${said}. Open the list again to retry.`;
      return;
    }
    const p = r.data;
    personaState = p;
    personaStatus = p.status || [];
    const chosen = activePersona();
    const statusOf = (id) => (p.status || []).find((x) => x.id === id);
    // Whose users these are: the person's own local file, or the shared config everyone starts from.
    const src = $s("personaIdentitySource");
    if (src) {
      const viaLoginAs = (p.options || []).some((o) => o.via === "login-as");
      src.textContent = viaLoginAs
        ? "QA roles here are the team's shared users, reached with Salesforce's Login As from YOUR own sign-in — only the Org user row is yours to connect."
        : p.identity && p.identity.source === "local"
          ? `Your own users on this org — from ${p.identity.file} (on this machine only).`
          : "Shared config — Connect binds YOUR user to each role, saved on this machine only.";
    }
    el.innerHTML = p.options
      .map((o) => {
        const st = statusOf(o.id);
        const name = o.id === "default" ? `${o.label} (your own user on this org)` : o.label;
        // The org user is ALSO who the tool reads as — pickers, catalog, limits — whatever runs as whom.
        // Said here because this row replaced the header badge that used to carry that login.
        const readsAs = o.id === "default" ? " · the tool reads catalog and pickers as this user" : "";
        const viaLoginAs = o.via === "login-as";
        const meta = !o.bound
          ? "not connected on this machine — Connect signs in as your user for this role"
          : !st
            ? viaLoginAs
              ? `${o.username || ""} · reached with Login As from your own user`
              : ""
            : !st.ok
              ? st.login
                ? // `Log in` beside it is the fix; the terminal command stays in the row's tooltip.
                  "✗ not logged in on this machine"
                : `✗ ${st.reason}`
              : st.ready === false
                ? // The token is fine; a run would refuse this user anyway. Said with the run's own words.
                  `✗ not ready — ${st.notReady}`
                : st.username
                  ? // Exactly what was established — "assignments match" is never shown as "rights proven".
                    `✓ ${st.username} · ${viaLoginAs ? "Login As from your own user · " : ""}verified by the org${st.checks ? ` · ${st.checks}` : ""}`
                  : `${o.username || ""} · not verified — ${st.unverified || "no expected username"}`;
        // A refused identity gets `Log in` beside its choice: signing in is the fix the row just named. Never for a
        // Login-As role — it has no sign-in of its own; the fix is the person's own (the Org user row) or the org's rights.
        const loginBtn =
          o.bound && st && !st.ok && !viaLoginAs
            ? `<button class="btn btn-outline btn-sm" onclick="loginPersonaRow('${escAttr(o.id)}')">Log in</button>`
            : "";
        // Connect binds the person's own user: offered for a role not bound here, and as Rebind for one that is
        // bound but not usable — or whose identity is not verified, which is what a shared, unowned binding looks like.
        const rebindable = !viaLoginAs && (!o.bound || (st && (!st.ok || st.ready === false || !st.username)));
        const connectBtn = rebindable
          ? `<button class="btn btn-outline btn-sm" onclick="connectPersonaRow('${escAttr(o.id)}', ${o.bound ? "true" : "false"})">${o.bound ? "Rebind…" : "Connect…"}</button>`
          : "";
        // Use only what a run would accept: a not-ready identity is shown, never selectable.
        const usable = o.bound && (!st || (st.ok && st.ready !== false));
        const right =
          connectBtn +
          loginBtn +
          (!usable
            ? ""
            : o.id === chosen
              ? '<span class="pass">● selected</span>'
              : `<button class="btn btn-outline btn-sm" onclick="selectPersona('${escAttr(o.id)}')">Use</button>`);
        return (
          `<div class="sandbox-row${o.id === chosen ? " active" : ""}">` +
          `<div class="sandbox-row-info">` +
          `<div class="sandbox-row-name">${escAttr(name)}${o.id === p.default ? " · default" : ""}</div>` +
          `<div class="sandbox-row-meta" id="personaMeta-${escAttr(o.id)}"${st && st.login ? ` title="${escAttr(st.login)}"` : ""}>${escAttr(meta + readsAs)}</div>` +
          `</div>` +
          `<div class="sandbox-row-actions">${right}</div>` +
          `</div>`
        );
      })
      .join("") +
      // The answer above may be minutes old — from page load. Re-checking switches into each role again.
      `<div class="sandbox-row-meta" style="text-align:right;padding-top:4px">` +
      `checked ${escAttr(new Date(r.at).toLocaleTimeString())} · ` +
      `<a href="#" onclick="loadPersonaList(true);return false;">↻ re-check with the org</a></div>`;
    renderPersonaBadge();
  } catch {
    el.textContent = "Failed to load personas.";
  }
}

async function loginPersonaRow(id) {
  const o = personaState && personaState.options.find((x) => x.id === id);
  const who = o && o.username ? o.username : id;
  // The one thing the server cannot check before the browser opens: which user that browser is already
  // signed in as. Asked here, because the answer decides whose token the CLI will store.
  if (
    !confirm(
      `Sign in as ${who}?\n\nA browser window opens on the Salesforce login. If that browser is already ` +
        `signed in to this org as another user, sign out there first — otherwise the token would be theirs ` +
        `(the tool checks, and undoes such a login). A first login may ask for a new password.`,
    )
  )
    return;
  const meta = $s(`personaMeta-${id}`);
  if (meta) meta.textContent = "⏳ waiting for sign-in in the browser…";
  const r = await loginIdentity(id);
  toast(r.ok ? r.message : `Login failed: ${r.message}`);
  await refreshPersonaStatus(true);
  if (personaPanelOpen) loadPersonaList();
}
window.loginPersonaRow = loginPersonaRow;
// `refreshPersonaStatus` needs no export: a top-level function in a classic script is already on window, and
// re-pointing it at an arrow that calls it made the arrow call itself (architecture contract, gate 5).

/**
 * Bind the person's OWN user to a role (or, for "default", their own user on this org) through
 * `POST /api/core/personas/connect`: sign in, the org says whose token it is, and the binding is saved to the
 * person's local identity file — never the shared config. The alias is the only thing asked.
 */
async function connectPersonaRow(id, rebind, proposed) {
  const o = personaState && personaState.options.find((x) => x.id === id);
  // Rebind proposes the identity's own alias (replacing its sign-in); Connect a fresh one. The server checks
  // either way, before any browser opens, that the alias is not another identity's or another project's.
  const own = id === "default" ? window.__activeAlias : o && o.alias;
  const suggested = proposed || (rebind ? own : o && o.connectAlias) || `${id}`;
  const alias = prompt(
    `${rebind ? "Rebind" : "Connect"} ${o ? o.label : id} — sign in as YOUR Salesforce user for this ${id === "default" ? "org" : "role"}.\n\n` +
      `CLI alias to store the token under (letters, digits, . _ - @ +). It must not be another identity's alias:`,
    suggested,
  );
  if (!alias) return;
  if (
    !confirm(
      `A browser window opens on the Salesforce login for "${alias}". If that browser is already signed in to this ` +
        `org as another user, sign out there first — the token would be theirs (the tool checks the org and undoes ` +
        `a wrong one). Your username is recorded as the org answers it, on this machine only.`,
    )
  )
    return;
  const meta = $s(`personaMeta-${id}`);
  if (meta) meta.textContent = "⏳ waiting for sign-in in the browser…";
  let outcome = { ok: false, message: "the connect stream ended without an answer" };
  try {
    await ssePost("/api/core/personas/connect", { id, alias, rebind: rebind === true && alias === own }, (ev) => {
      if (ev.type === "log") toast(ev.message);
      if (ev.type === "done") outcome = { ok: true, message: ev.message };
      if (ev.type === "error") outcome = { ok: false, message: ev.message, aliasTaken: ev.aliasTaken === true };
    });
  } catch (e) {
    outcome = { ok: false, message: String(e.message || e) };
  }
  toast(outcome.ok ? outcome.message : `Connect failed: ${outcome.message}`);
  // A taken alias changed nothing; offer the free one the server named, once.
  const free = outcome.aliasTaken && /e\.g\. "([^"]+)"/.exec(outcome.message);
  if (free && !proposed) return connectPersonaRow(id, rebind, free[1]);
  await refreshPersonaStatus(true);
  if (personaPanelOpen) loadPersonaList();
}
window.connectPersonaRow = connectPersonaRow;

function selectPersona(id) {
  writePersonaChoice(id);
  renderPersonaBadge();
  // A choice made is the panel's job done — the badge now says who, so the list closes.
  personaPanelOpen = false;
  $s("personaPanel").style.display = "none";
}
window.selectPersona = selectPersona;

// ── Add sandbox — `org:add` from the browser ─────────────
// `POST /api/sandboxes` streams: sign in → the org is measured → the config is written. It never grants
// writing; the done message says so and names the file to commit.
async function addSandbox() {
  const alias = ($s("addOrgAlias").value || "").trim();
  const loginUrl = ($s("addOrgUrl").value || "").trim();
  const status = $s("addOrgStatus");
  const btn = $s("addOrgBtn");
  if (!alias) {
    status.textContent = "An alias is required — it names this org's login in the sf CLI.";
    return;
  }
  if (
    !confirm(
      `Add a sandbox as "${alias}"?\n\nA browser window opens on ${loginUrl}. Sign in to the org to add — ` +
        `if that browser is already signed in to it as someone else, sign out there first. The tool then ` +
        `asks the org what it is and writes its config. Writes stay OFF until you add writesAllowed by hand.`,
    )
  )
    return;
  btn.disabled = true;
  status.textContent = "⏳ waiting for sign-in in the browser…";
  let outcome = null;
  try {
    await ssePost("/api/sandboxes", { alias, loginUrl }, (ev) => {
      if (ev.type === "log") status.textContent = ev.message;
      if (ev.type === "done") outcome = { ok: true, message: ev.message };
      if (ev.type === "error") outcome = { ok: false, message: ev.message };
    });
  } catch (e) {
    outcome = { ok: false, message: String(e.message || e) };
  }
  btn.disabled = false;
  outcome = outcome || { ok: false, message: "the stream ended without an answer" };
  status.textContent = outcome.ok ? `✓ ${outcome.message}` : `✗ ${outcome.message}`;
  if (outcome.ok) {
    $s("addOrgAlias").value = "";
    loadSandboxList();
  }
}
window.addSandbox = addSandbox;

// Opens the org signed in as the tool's own connection: the server asks the Salesforce CLI for a single-use
// front-door address and hands it to Chrome. No login page, and no token in this page. `path` opens a record.
async function openCurrentSandbox(path) {
  try {
    const r = await fetch("/api/org/open", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(typeof path === "string" ? { path } : {}) });
    const out = await r.json().catch(() => ({}));
    if (r.ok) return toast("Salesforce is opening in Chrome, signed in");
    toast(`Could not open the org signed in: ${out.error || r.status}. Opening the login page instead.`);
  } catch (e) {
    toast(`Could not reach the tool's server: ${e.message}`);
  }
  const url = window.__activeInstanceUrl;
  if (url) window.open(url, "_blank");
}
window.openCurrentSandbox = openCurrentSandbox;

// ── Daily API bar ───────────────────────────────────────
async function refreshLimits() {
  try {
    const l = await (await fetch("/api/limits")).json();
    if (l.error) return;
    $s("limDailyUsed").textContent = (l.dailyUsed ?? 0).toLocaleString();
    $s("limDailyMax").textContent = (l.dailyMax ?? 0).toLocaleString();
    $s("limRemaining").textContent = (l.remaining ?? 0).toLocaleString();
    $s("limRemainingPct").textContent = l.remainingPct ?? "--";
    $s("limSessionCalls").textContent = l.sessionCalls ?? 0;
    $s("limDailyBar").style.width =
      (l.dailyMax ? Math.min(100, (l.dailyUsed / l.dailyMax) * 100) : 0) + "%";
    $s("limStorageUsed").textContent =
      l.storageUsed != null ? l.storageUsed : "--";
    $s("limStorageMax").textContent =
      l.storageMax != null ? l.storageMax : "--";
  } catch {
    /* limits are best-effort */
  }
}

// ══ restart — ask, WAIT for the tool to come back, then reload ══
//
// It was a stub that posted and toasted whatever came back. Now the route really exits and the
// launcher starts a fresh process, so this has one more job: the page must not keep talking to a
// server that is gone. Reloading immediately is the tempting version and it is wrong — the fresh
// process needs a moment to bind, and a reload that lands in that window shows a browser error page
// for a tool that is fine two seconds later.
//
// So: poll a route that is cheap and always present until it answers, THEN reload.
async function restartServer() {
  const btn = document.getElementById("btnRestart");
  const label = btn ? btn.textContent : "";
  const busy = (t) => {
    if (!btn) return;
    btn.disabled = true;
    btn.textContent = t;
  };
  const done = () => {
    if (!btn) return;
    btn.disabled = false;
    btn.textContent = label;
  };

  let r;
  try {
    const resp = await fetch("/api/restart", { method: "POST" });
    r = await resp.json();
  } catch {
    toast("Restart endpoint unreachable.");
    return;
  }
  // A refusal is the normal case for this button — a run in flight, or no supervisor. Say why and
  // change nothing; the message from the server is the whole explanation.
  if (!r.restarting) {
    toast(r.message || "Restart refused.");
    return;
  }

  busy("⏳ Restarting…");
  toast(r.message || "Restarting…");

  // ~20s of patience. `npm run` plus a TypeScript loader is seconds on a warm cache and longer on a
  // cold one; giving up early would leave the page pointing at a tool that came back fine.
  for (let i = 0; i < 80; i++) {
    await new Promise((ok) => setTimeout(ok, 250));
    try {
      // `cache: "no-store"` matters: a cached 200 would make a dead server look alive and the page
      // would reload into nothing.
      const ping = await fetch("/api/operations", { cache: "no-store" });
      if (ping.ok) {
        location.reload();
        return;
      }
    } catch {
      /* still down — that is the expected answer for most of this loop */
    }
  }
  done();
  toast("The tool did not come back in 20s — check the launcher window.");
}
window.restartServer = restartServer;

// ── tiny toast (visible, non-blocking; no alert dialogs) ──
function toast(msg) {
  let t = $s("__toast");
  if (!t) {
    t = document.createElement("div");
    t.id = "__toast";
    t.style.cssText =
      "position:fixed;bottom:20px;left:50%;transform:translateX(-50%);background:#1d1d1f;color:#fff;padding:10px 18px;border-radius:10px;font-size:13px;z-index:9999;box-shadow:0 4px 16px rgba(0,0,0,.2)";
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.style.display = "block";
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => (t.style.display = "none"), 5000);
}
window.toast = toast;

// ── welcome-connect (first-run detection) ───────────────
// A fresh clone has no configured active org (phantom activeSandbox="qa2" with an
// empty list). Show welcome-connect instead of a broken CPQ onboard for a phantom.
async function checkOnboardStatus() {
  try {
    const st = await (await fetch("/api/onboard-status")).json();
    const needsOnboard = !st.hasSandboxes || !st.activeConfigured;
    window.__onboarding = needsOnboard;
    $s("section-welcome").classList.toggle("hidden", !needsOnboard);
    if (needsOnboard) {
      // welcome-connect owns the screen: every section hidden, and the nav is left as it is —
      // switchSection refuses to act while onboarding, which is the same rule stated once.
      SECTIONS.forEach((s) => $s(`section-${s}`).classList.add("hidden"));
    } else {
      // Delegate rather than re-implement. This is what keeps the panel and the nav highlight from
      // disagreeing, and it means the landing section is decided by DEFAULT_SECTION alone.
      // Where you were, else the default — `landingSection()` validates the remembered name against the
      // sections that exist today, because one that no longer does would hide every panel.
      switchSection(landingSection());
    }
    return needsOnboard;
  } catch {
    window.__onboarding = false;
    return false;
  }
}

// ── add-org form: REMOVED ───────────────────────────────
//
// `openAddOrg` / `closeAddOrg` / `onMethodChange` / `submitAddOrg` are gone with the overlay they drove.
// All of them ended at `POST /api/sandboxes`, which answers 501 by design — an org is an engagement
// input in git (org/{org}.json) carrying the write-gate permission and its stated reason, not runtime
// state a page can create. BOTH methods hit that refusal, so neither branch could ever succeed.
//
// The ECA branch also collected a Client Secret before posting, and that is the part worth naming: a
// credential must not leave a form that cannot succeed. `501 before the body is parsed` protects the
// SERVER, not the secret — by then it has left the browser and can sit in a proxy log, in DevTools
// history, or in autofill. `npm run org:add` is the supported path; it reads the org and never asks
// for a secret, because org configs carry env var NAMES only.
//
// `pollAuth` below is NOT part of this and stays: the sandbox connect flow still uses it.

// Poll /status every 3s for up to 2 min; resolves true once authed.
async function pollAuth(alias) {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000));
    try {
      const s = await (
        await fetch(`/api/sandboxes/${encodeURIComponent(alias)}/status`)
      ).json();
      if (s.authed) return true;
    } catch {
      /* keep polling */
    }
  }
  return false;
}

// ── init ────────────────────────────────────────────────
// Personas after the sandbox: the remembered choice is keyed by the active alias, which the sandbox sets.
loadActiveSandbox().then(loadPersonas);
refreshLimits();
setInterval(refreshLimits, 60000);
checkOnboardStatus();

// ── Discover, on the catalog line of Catalog & Scenarios (2026-12-04; it sat in the header until the owner moved it) ──
//
// One press reads the catalog from the org again (read-only, about a minute and a half) and makes it the current
// capture. It does not touch a saved baseline. The button says how old the capture is, and turns amber when it is
// a week old or older: the product lists of the run forms are drawn from it. After a successful read the tab's
// product list reloads by itself (`window.onCatalogDiscovered`), so nobody has to reload the page.
const DISCOVER_STALE_DAYS = 7;

async function paintDiscoverAge() {
  const btn = document.getElementById("btnDiscover");
  if (!btn || btn.disabled) return;
  try {
    const st = await (await fetch("/api/core/profile-status")).json();
    if (!st.exists || !st.capturedAt) {
      btn.innerHTML = "&#128269; Discover";
      btn.classList.add("stale");
      btn.title = "No catalog has been read from this org yet. Press to read it (read-only, about a minute and a half).";
      return;
    }
    const at = new Date(st.capturedAt);
    const days = Math.floor((Date.now() - at.getTime()) / 86400000);
    const day = at.toLocaleString("en-US", { month: "short", day: "numeric" });
    btn.innerHTML = `&#128269; Discover <span class="discover-age">${day}</span>`;
    btn.classList.toggle("stale", days >= DISCOVER_STALE_DAYS);
    btn.title =
      `The catalog was read from the org on ${at.toLocaleString("en-US")} (${days === 0 ? "today" : days + " day(s) ago"}). ` +
      `Press to read it again: read-only, about a minute and a half. It does not change a saved baseline.`;
  } catch {
    /* the server is between restarts: keep what the button says */
  }
}

/**
 * The SCOPE guard, moved here from the removed Products & Baselines tab (it guarded that tab's discover).
 * `.env` can pin discovery to a few product codes; re-discovering with a scope active rebuilds the catalog from
 * that scope alone, and every baseline frozen from the previous capture then reports the rest as missing. A
 * failed check does not block the read it guards: discovery reports its own errors.
 */
async function discoverScopeAgreed() {
  try {
    const r = await fetch("/api/core/discover-scope");
    if (!r.ok) return true;
    const sc = await r.json();
    if (!sc.scoped) return true;
    const what = [sc.productCodes?.length ? `${sc.productCodes.length} product code(s)` : "", sc.family ? `family "${sc.family}"` : ""]
      .filter(Boolean)
      .join(" + ");
    return window.confirm(
      `Discovery is SCOPED by .env to ${what}.\n\n` +
        `Re-discovering now would rebuild the catalog from that scope only — you currently have ` +
        `${sc.productsOnDisk ?? "?"} products on disk, and a baseline frozen from them would report the rest as missing.\n\nContinue anyway?`,
    );
  } catch {
    return true;
  }
}

async function discoverCatalog() {
  const btn = document.getElementById("btnDiscover");
  if (!btn || btn.disabled) return;
  if (!(await discoverScopeAgreed())) return;
  btn.disabled = true;
  btn.classList.remove("stale");
  btn.innerHTML = "&#128269; Reading the org…";
  let read = false;
  try {
    const resp = await fetch("/api/core/discover", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const r = await resp.json().catch(() => ({}));
    if (resp.status === 409) toast(`Discovery is already running: ${r.error || "another capture holds the org"}.`);
    else if (!resp.ok) toast(`Discovery failed: ${r.error || "HTTP " + resp.status}`);
    else {
      read = true;
      toast(`Catalog read: ${r.rows} rows on ${r.axes} axes in ${Math.round((r.durationMs || 0) / 1000)} s.`);
    }
  } catch (e) {
    toast(`Discovery failed: ${e.message}`);
  } finally {
    btn.disabled = false;
    paintDiscoverAge();
  }
  // The new capture is on disk: the lists drawn from the old one reload by themselves.
  if (read && typeof window.onCatalogDiscovered === "function") window.onCatalogDiscovered();
}

document.addEventListener("DOMContentLoaded", paintDiscoverAge);
window.discoverCatalog = discoverCatalog;
window.paintDiscoverAge = paintDiscoverAge;
