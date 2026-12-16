// ══════════════════════════════════════════════════════════
// ── Tests — the library of tests written as scripts ───────
// ══════════════════════════════════════════════════════════
//
// The page lists what `tests/` holds (GET /api/tests), grouped by kind, starts a script on the org in the
// header (POST /api/tests/run, an SSE stream of the script's own JSON lines) and shows its progress. A run is
// a child process of the server; no model takes part. Its report, video and screenshots land in the same run
// folder History reads, so a finished run is also a History row. "Evidence" shows the newest run's video,
// screenshots and queries without leaving the page.
//
// Since B3 (docs/REDESIGN.md §11.6, 2026-12-04) every run goes through the org's queue, which the server owns: a run
// that cannot start yet waits there ("queued #n" in the stream and in the green strip), and "Run selected" puts the
// selection in the queue instead of looping in the page. A test that declares inputs gets a small form drawn only
// from its declaration (a field with one possible value is text, not a control; products, attributes and promotions
// are chosen from the capture), its samples with "proven k of n", and Run with a sample or with values of one's own.
// Catalog & Scenarios lists the scenario, catalog and pricing tests that declare inputs above its form, each opening
// the same form. A test without inputs looks and runs as before.

/* global esc, ssePost */

let _kitTests = [];
let _kitBusy = false;
let _kitKind = "all";
// Tests waiting in the org's queue, and who holds each session at work (for Stop's tooltip).
let _kitQueued = new Set();
let _kitSessions = [];
// Added 2026-12-09 (owner): the ticked tests outlive the list being drawn again; the list sorts by a column's header;
// each row says how long its last finished run took, and the selection says what it adds up to.
let _kitPicked = new Set();
let _kitSort = { key: "", dir: 1 };
let _kitDurations = {};
let _kitCap = 0;

/** "about 6 min", "about 1 h 50 min"; under a minute says so. */
function kitDuration(ms) {
  const min = Math.round(ms / 60000);
  if (min < 1) return "under 1 min";
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ""}`;
}

/** How long `times` take with `cap` at once: the longest first, each to the session that frees first. */
function kitSpan(times, cap) {
  const load = new Array(Math.max(1, cap)).fill(0);
  for (const ms of [...times].sort((a, b) => b - a)) load[load.indexOf(Math.min(...load))] += ms;
  return Math.max(...load);
}

/** What a column sorts by; "" sorts last whichever way the column points. */
function kitSortValue(t, key) {
  if (key === "id") return t.id.toLowerCase();
  if (key === "kind") return t.kind || "";
  if (key === "script") return t.status === "proven" && !t.changedSinceProven ? "ready" : "in work";
  if (key === "time") return _kitDurations[t.id] || "";
  if (key === "status") {
    if (_kitRunning.has(t.id)) return "running";
    if (_kitQueued.has(t.id)) return "queued";
    const shown = kitShownRun(t, t.status !== "proven" || !!t.changedSinceProven, _kitNewest.get(t.id));
    return shown ? String(shown.verdict).toLowerCase() : "";
  }
  return "";
}

/** The line beside "Run selected": how many are ticked and what they add up to, one after another and at the cap. */
function renderKitPicked() {
  const out = kitEl("kitTestsPicked");
  if (!out) return;
  const ids = [...document.querySelectorAll(".kit-test-pick:checked")].map((c) => c.value);
  const all = kitEl("kitTestsPickAll");
  if (all) {
    const can = document.querySelectorAll(".kit-test-pick:not(:disabled)").length;
    all.checked = can > 0 && ids.length === can;
    all.indeterminate = ids.length > 0 && ids.length < can;
    all.disabled = can === 0;
  }
  if (!ids.length) {
    out.textContent = "";
    return;
  }
  const times = ids.map((id) => _kitDurations[id]).filter(Boolean);
  const unknown = ids.length - times.length;
  const sum = times.reduce((a, b) => a + b, 0);
  const parts = [`${ids.length} selected`];
  if (times.length) {
    parts.push(`about ${kitDuration(sum)} one after another`);
    if (_kitCap > 1 && ids.length > 1) parts.push(`about ${kitDuration(kitSpan(times, _kitCap))} with ${_kitCap} at a time`);
  }
  if (unknown) parts.push(`${unknown} never run to the end: no time yet`);
  out.textContent = parts.join(" · ");
  out.title = "From each test's last finished run. The org's sessions are shared with every chat at work, so a run may wait.";
}

/** The kinds, in the order a person meets them: is the org sane, is the catalog right, do prices and flows work, is the story delivered. */
const KIT_KINDS = [
  ["all", "All"],
  ["story", "Stories"],
  ["scenario", "Scenarios"],
  ["catalog", "Catalog"],
  ["pricing", "Pricing"],
  ["org", "Org checks"],
];

const kitEl = (id) => document.getElementById(id);
// A run that did not reach its end reads as History reads it: the same "DID NOT FINISH" badge, never plain "STOPPED".
const kitBadge = (verdict) => {
  if (verdict === "STOPPED") return `<span class="badge badge-stopped">DID NOT FINISH</span>`;
  const cls = verdict === "PASS" ? "badge-pass" : verdict === "FAIL" ? "badge-fail" : "";
  return `<span class="badge ${cls}">${esc(verdict)}</span>`;
};

// The tests running in the org now — started here or outside the dashboard (a slot session), as /api/tests says.
let _kitRunning = new Set();
// testId -> the newest History row of that test, walks included (History lists them; the library's `last` does not).
let _kitNewest = new Map();

/** The newest History row per test id, walks (purpose "exploration") included; other purposes are not results. */
function kitNewestRuns(rows) {
  const out = new Map();
  for (const r of rows || []) {
    const id = r && r.test && r.test.id;
    if (!id || (r.purpose && r.purpose !== "exploration")) continue;
    const have = out.get(id);
    if (!have || (r.at || 0) > (have.at || 0)) out.set(id, r);
  }
  return out;
}

/**
 * The run a row shows (decided 3 Dec): a Ready test shows its last result in its own context (`t.last`); a test In
 * work shows its newest run, a walk counting, when that is newer than `t.last`. Answers {runId, verdict, walk}.
 */
function kitShownRun(t, inWork, newest) {
  const last = t.last ? { runId: t.last.runId, verdict: t.last.verdict, at: t.last.at || 0, walk: false } : null;
  if (!inWork || !newest || (last && (newest.at || 0) <= last.at)) return last;
  return { runId: newest.runId, verdict: newest.stopped ? "STOPPED" : newest.verdictKit || "INFO", at: newest.at || 0, walk: newest.purpose === "exploration" };
}

async function loadKitTests() {
  const list = kitEl("kitTestsList");
  if (!list) return;
  if (!_kitWho) await loadKitWho();
  try {
    const [resp, hist] = await Promise.all([
      fetch("/api/tests"),
      fetch("/api/history?limit=300&unfinished=1").then((r) => (r.ok ? r.json() : { reports: [] }), () => ({ reports: [] })),
    ]);
    // The org's cap, for the selection's estimate; the page works without it.
    fetch("/api/queue")
      .then((r) => (r.ok ? r.json() : {}), () => ({}))
      .then((q) => {
        _kitCap = Number(q.cap) || 0;
        renderKitPicked();
      });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    _kitTests = data.tests || [];
    _kitRunning = new Set(data.running || []);
    _kitQueued = new Set(data.queued || []);
    _kitSessions = data.sessions || [];
    _kitDurations = data.durations || {};
    // History's rows carry each run's time too: a test whose time the server did not give (a dashboard started before
    // this change, until its restart) takes it from the row of its last finished run, when History still lists it.
    const histMs = new Map((hist.reports || []).map((r) => [r.runId, r.durationMs]));
    for (const t of _kitTests) {
      const ms = t.last && t.last.verdict !== "STOPPED" ? histMs.get(t.last.runId) : 0;
      if (!_kitDurations[t.id] && ms > 0) _kitDurations[t.id] = ms;
    }
    _kitNewest = kitNewestRuns(hist.reports);
    window._kitOrg = data.org;
    renderKitTests();
    renderUniversal();
  } catch (e) {
    list.innerHTML = `<p class="fail">The test library could not be read — ${esc(e.message)}</p>`;
  }
}

/** The kind buttons worth offering: All, and every kind that holds at least one test (as History's kind bar). */
function kitKindsShown(kinds, tests) {
  return kinds.filter(([k]) => k === "all" || tests.some((t) => t.kind === k));
}

function renderKitKinds() {
  const count = (k) => (k === "all" ? _kitTests.length : _kitTests.filter((t) => t.kind === k).length);
  const shown = kitKindsShown(KIT_KINDS, _kitTests);
  // A kind that lost its last test is not left chosen with nothing to show.
  if (!shown.some(([k]) => k === _kitKind)) _kitKind = "all";
  kitEl("kitTestsKinds").innerHTML = shown.map(
    ([k, label]) => `<button class="subtab ${k === _kitKind ? "active" : ""}" data-kit-kind="${k}">${esc(label)} <span class="muted">${count(k)}</span></button>`,
  ).join(" ");
  kitEl("kitTestsKinds").querySelectorAll("[data-kit-kind]").forEach((b) =>
    b.addEventListener("click", () => {
      _kitKind = b.dataset.kitKind;
      renderKitTests();
    }),
  );
}

/** A test's kind as History names it. */
const KIT_KIND_NAME = { story: "Story", scenario: "Scenario", org: "Org", catalog: "Catalog test", pricing: "Pricing", example: "Example" };

// Who a test runs as, in the words of the Run as control (2026-12-04): a named persona by its label ("QA Sales
// Rep"), the connected org user by theirs, with the username as the tooltip. "operator" was the kit's own word.
let _kitWho = null;
async function loadKitWho() {
  try {
    const d = await (await fetch("/api/core/personas")).json();
    _kitWho = Object.fromEntries((d.options || []).map((o) => [o.id, o]));
    // The connected user is named by their profile in the org ("System Administrator"), read from the org.
    const active = await (await fetch("/api/sandboxes/active")).json();
    if (active.userProfile) _kitWho.default = { ..._kitWho.default, label: active.userProfile, username: active.username || (_kitWho.default || {}).username };
  } catch {
    _kitWho = {};
  }
}
function kitWho(persona) {
  const o = (_kitWho || {})[persona || "default"];
  if (!o) return esc(persona || "org user");
  return `<span title="${esc(o.username || "")}">${esc(o.label || persona || "Org user")}</span>`;
}

function renderKitTests() {
  renderKitKinds();
  const list = kitEl("kitTestsList");
  const q = (kitEl("kitTestsFilter").value || "").trim().toLowerCase();
  const rows = _kitTests.filter(
    (t) => (_kitKind === "all" || t.kind === _kitKind) && (!q || [t.id, t.title, t.kind, t.source, ...(t.covers || [])].join(" ").toLowerCase().includes(q)),
  );
  if (_kitSort.key) {
    const val = (t) => kitSortValue(t, _kitSort.key);
    rows.sort((a, b) => {
      const x = val(a);
      const y = val(b);
      if (x === y) return 0;
      if (x === "") return 1;
      if (y === "") return -1;
      return (x < y ? -1 : 1) * _kitSort.dir;
    });
  }
  kitEl("kitTestsCount").textContent = `(${rows.length} of ${_kitTests.length})`;
  if (!_kitTests.length) {
    list.innerHTML = '<p class="muted">No tests yet. A test is a folder under <code>tests/</code> with a <code>test.json</code> and a <code>run.ts</code>.</p>';
    return;
  }
  if (!rows.length) {
    list.innerHTML = '<p class="muted">No test of this kind yet.</p>';
    return;
  }
  const row = (t) => {
    const here = (t.orgs || []).includes(window._kitOrg);
    // Last run: the statuses only (owner, 2026-12-04): the verdict, when, and the verdict per criterion. The report
    // and its download are the buttons at the end of the row; the run id and the evidence link are gone from here.
    const inWork = t.status !== "proven" || !!t.changedSinceProven;
    const shown = kitShownRun(t, inWork, _kitNewest.get(t.id));
    const running = _kitRunning.has(t.id);
    const queued = !running && _kitQueued.has(t.id);
    // Stop reaches a run whoever started it (B3): the tooltip says who did before the press. A walk is stopped by its own session.
    const session = _kitSessions.find((s) => s.test === t.id && s.kind !== "explore");
    const stop = running && session ? ` <button class="btn btn-outline btn-sm kit-test-stop" data-id="${esc(t.id)}" title="${esc(`started by ${session.by || "someone else"}; Stop asks it to end: report, cleanup by ledger`)}">Stop</button>` : "";
    const last = running
      ? `<span class="badge badge-running" title="a run of this test is at work in the org now">RUNNING</span>${stop}`
      : queued
        ? `<span class="badge" title="waiting in the org's queue (the green strip says where)">QUEUED</span>`
        : shown
        ? `<span title="${shown.walk ? "newest walk" : "last run"} ${esc(shown.runId)}">${kitBadge(shown.verdict)}</span>` +
          (shown.walk ? ` <span class="muted">walk</span>` : "")
        : '<span class="muted">never run</span>';
    // The run shown is the default context's (the test's first org, its own persona); a newer run elsewhere is said
    // beside it, small, so that it is not hidden and does not stand in for the default one (2026-12-03).
    // The note wraps inside the column (2026-12-09): six samples on one line made the table twice the page's width and
    // pushed the columns after Status out of sight.
    const elsewhere = t.elsewhereNote ? `<div class="hist-sub" style="white-space:normal; max-width:260px">${esc(t.elsewhereNote)}</div>` : "";
    // A proof made on earlier code still stands; the list says so, as `npm run test:list` does. A proof made earlier
    // whose result one replay reproduced on the current code says the day of that confirmation: it is not a second
    // proof (2026-12-03). A proof made outside the test's default context says where ("proven as salesRep", "proven on <org>").
    // The script's state as a badge with one line under it (REDESIGN 10.3: in work or ready):
    //   In work            a draft: not proven yet
    //   Ready              proven, and the code it stands on is the code of the proof or of a later confirmation
    //   Ready · confirm    proven on earlier code: one replay (test:confirm) says whether the result still holds
    //   In work · changed  the script or its manifest changed after the proof: it is to be proven again
    const where = t.provenNote ? ` ${t.provenNote}` : "";
    const provenDay = t.proven && t.proven.at ? String(t.proven.at).slice(0, 10) : "";
    const state =
      t.status !== "proven"
        ? { cls: "", label: "In work", sub: "not proven yet" }
        : t.changedSinceProven
          ? { cls: "", label: "In work", sub: "changed since the proof: prove again" }
          : t.kitChangedSinceProven
            ? // Two states to read, Ready and In work (owner, 2026-12-04: the orange "Ready · confirm" was one too many).
              // A proof made on earlier code still stands, so the test reads Ready; that a confirming replay is due is
              // said in the tooltip and by `npm run test:list` / `test:affected`.
              { cls: "badge-pass", label: "Ready", sub: `proven${where}; the tool changed since, the proof stands (a replay is not owed; test:confirm re-checks when wanted)` }
            : { cls: "badge-pass", label: "Ready", sub: `proven${where}${provenDay ? " " + provenDay : ""}${t.confirmedOn ? `, confirmed ${t.confirmedOn}` : ""}` };
    // The badge alone: no date and no line under it (owner, 2026-12-04); what it means is its tooltip.
    const status = `<span class="badge ${state.cls}" title="${esc(state.sub)}">${esc(state.label)}</span>`;
    // A test that declares inputs (B3): one line under its title, and its form in a row of its own, opened on demand.
    const inputs = t.inputs
      ? `<div class="hist-sub">takes inputs · ${esc(kitSamplesLine(t))} <button class="btn btn-outline btn-sm kit-test-inputs" data-id="${esc(t.id)}"${here ? "" : " disabled"}>Inputs</button></div>`
      : "";
    const formRow = t.inputs ? `<tr class="kit-inputs-row hidden" data-for="${esc(t.id)}"><td colspan="9"><div class="kit-inputs-host"></div></td></tr>` : "";
    return (
      `<tr>` +
      `<td><input type="checkbox" class="kit-test-pick" value="${esc(t.id)}" ${here && !running && !queued ? (_kitPicked.has(t.id) ? "checked" : "") : "disabled"} /></td>` +
      // State, last status and the action stand together, left, before the test's name (owner, 2026-12-04).
      `<td>${status}</td>` +
      `<td style="white-space:nowrap">${here ? `<button class="btn btn-primary btn-sm kit-test-run" data-id="${esc(t.id)}"${running ? ' disabled title="running now — wait for it to end"' : queued ? ' disabled title="waiting in the queue"' : t.inputs ? ` title="runs its first sample, ${esc((t.inputs.samples[0] || {}).id || "")}; Inputs offers the others and values of your own"` : ""}>Run</button>` : `<span class="muted" title="its manifest lists: ${esc((t.orgs || []).join(", "))}">not for this org</span>`}</td>` +
      `<td class="hist-test"><strong>${esc(t.id)}</strong> <span class="muted" title="its kind, and the door it goes through: read (queries only), api, or ui (the screen)">(${esc(KIT_KIND_NAME[t.kind] || t.kind)} · ${esc(t.door)})</span><div class="kit-test-title">${esc(t.title)}</div>${inputs}` +
      // Where the expected values come from is not shown in the row (owner, 2026-12-04): it is in the report and in
      // the test's own files. The search still finds a test by it.
      `</td>` +
      `<td>${kitWho(t.persona)}</td>` +
      `<td class="hist-sub">${esc((t.covers || []).join(", "))}</td>` +
      `<td style="white-space:nowrap">${last}${elsewhere}</td>` +
      // How long the last finished run took; nothing for a test never run to its end.
      `<td class="hist-sub" style="white-space:nowrap"${_kitDurations[t.id] ? ` title="the last finished run took ${esc(kitDuration(_kitDurations[t.id]))}"` : ""}>${_kitDurations[t.id] ? esc(kitDuration(_kitDurations[t.id])) : ""}</td>` +
      // Beside Run: the last report as one .html file to send (screenshots inside, the video stays in the run folder).
      // The tool's own outline button, as History's download has it. To be laid out properly with the rest of the UI.
      `<td style="text-align:right; white-space:nowrap">${shown ? `<a class="btn btn-report btn-sm" href="/reports/${encodeURIComponent(shown.runId)}/report.html" target="_blank" rel="noopener" title="Open the report of the run shown">📄</a> <a class="btn btn-report btn-sm" href="/api/report-download/${encodeURIComponent(shown.runId)}" title="Download that report as one .html file — self-contained, to send or attach">⬇</a> ` : ""}` +
      `</td>` +
      `</tr>` +
      formRow
    );
  };
  // An open inputs form, with what was typed and its run's log, outlives the list being drawn again (every 15 s while
  // something runs): its element is kept and put back in the new row.
  // A header that sorts: a click sorts by it, a second click reverses, the arrow says which way.
  const sortTh = (key, label) =>
    `<button type="button" class="kit-sort" data-sort="${key}" title="sort by this column; again to reverse">${label}${_kitSort.key === key ? (_kitSort.dir > 0 ? " ▲" : " ▼") : ""}</button>`;
  const open = new Map([...list.querySelectorAll(".kit-inputs-row:not(.hidden)")].map((r) => [r.dataset.for, r.querySelector(".kit-inputs-host")]));
  list.innerHTML =
    `<div style="overflow-x:auto"><table class="products-table kit-tests-table"><thead><tr><th><input type="checkbox" id="kitTestsPickAll" title="tick every test listed that can run now" /></th><th>${sortTh("script", "Script")}</th><th></th><th>${sortTh("id", "Test")} (${sortTh("kind", "kind")} · door)</th><th>As</th><th>Covers</th><th>${sortTh("status", "Status")}</th><th>${sortTh("time", "Time")}</th><th style="text-align:right">Artifacts</th></tr></thead>` +
    `<tbody>${rows.map(row).join("")}</tbody></table></div>`;
  for (const [id, host] of open) {
    const r = list.querySelector(`.kit-inputs-row[data-for="${CSS.escape(id)}"]`);
    if (!r) continue;
    r.classList.remove("hidden");
    r.querySelector(".kit-inputs-host").replaceWith(host);
  }
  list.querySelectorAll(".kit-sort").forEach((b) =>
    b.addEventListener("click", () => {
      _kitSort = { key: b.dataset.sort, dir: _kitSort.key === b.dataset.sort ? -_kitSort.dir : 1 };
      renderKitTests();
    }),
  );
  // A test that can no longer be ticked (running, queued) leaves the selection; a test filtered out keeps its tick.
  list.querySelectorAll(".kit-test-pick:disabled").forEach((c) => _kitPicked.delete(c.value));
  list.querySelectorAll(".kit-test-pick").forEach((c) =>
    c.addEventListener("change", () => {
      if (c.checked) _kitPicked.add(c.value);
      else _kitPicked.delete(c.value);
      renderKitPicked();
    }),
  );
  kitEl("kitTestsPickAll").addEventListener("change", (ev) => {
    list.querySelectorAll(".kit-test-pick:not(:disabled)").forEach((c) => {
      c.checked = ev.target.checked;
      if (c.checked) _kitPicked.add(c.value);
      else _kitPicked.delete(c.value);
    });
    renderKitPicked();
  });
  renderKitPicked();
  list.querySelectorAll(".kit-test-run").forEach((b) => b.addEventListener("click", () => runKitTests([b.dataset.id])));
  list.querySelectorAll(".kit-test-stop").forEach((b) => b.addEventListener("click", () => stopKitTest(b.dataset.id, b.title)));
  list.querySelectorAll(".kit-test-inputs").forEach((b) =>
    b.addEventListener("click", () => {
      const row = list.querySelector(`.kit-inputs-row[data-for="${CSS.escape(b.dataset.id)}"]`);
      if (!row) return;
      const open = row.classList.toggle("hidden") === false;
      const host = row.querySelector(".kit-inputs-host");
      if (open && !host.dataset.drawn) kitInputsForm(_kitTests.find((x) => x.id === b.dataset.id), host);
    }),
  );
  list.querySelectorAll(".kit-test-evidence").forEach((a) =>
    a.addEventListener("click", (ev) => {
      ev.preventDefault();
      showKitEvidence(a.dataset.id);
    }),
  );
}

/** The newest run of a test: its video, screenshots per step, checks that did not pass, and the queries kept. */
async function showKitEvidence(id) {
  const t = _kitTests.find((x) => x.id === id);
  if (!t || !t.last) return;
  const base = `/reports/${encodeURIComponent(t.last.runId)}`;
  const card = kitEl("kitTestsEvidenceCard");
  const out = kitEl("kitTestsEvidence");
  kitEl("kitTestsEvidenceTitle").textContent = `${id} · run ${t.last.runId}`;
  card.classList.remove("hidden");
  out.innerHTML = '<p class="muted">Loading…</p>';
  const get = (f) => fetch(`${base}/${f}`).then((r) => (r.ok ? r.json() : []), () => []);
  const [steps, checks] = await Promise.all([get("step-results.json"), get("checks.json")]);
  const open = checks.filter((c) => c.status !== "PASS" && c.status !== "INFO");
  const queries = checks.filter((c) => c.group === "Queries kept as evidence");
  const video = t.last.video
    ? `<video controls preload="metadata" style="max-width:100%;border-radius:8px" src="${base}/${t.last.video.split("/").map(encodeURIComponent).join("/")}"></video>`
    : '<p class="muted">No video: this test opens no browser.</p>';
  const shots = steps
    .filter((s) => (s.screenshots || []).length)
    .map(
      (s) =>
        `<div style="margin-top:14px"><strong>${esc(s.step)}. ${esc(s.name)}</strong> <span class="muted">${esc(s.status)}</span>` +
        `<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:6px">` +
        s.screenshots
          .map((f) => `<a href="${base}/${f.file}" target="_blank" rel="noopener" title="${esc(f.label || "")}"><img src="${base}/${f.file}" alt="${esc(f.label || "")}" style="width:240px;border:1px solid #ddd;border-radius:6px" /></a>`)
          .join("") +
        `</div></div>`,
    )
    .join("");
  out.innerHTML =
    `<p>${kitBadge(t.last.verdict)} <a href="${base}/report.html" target="_blank" rel="noopener">Open the report</a>` +
      ` &nbsp; <a class="btn btn-outline btn-sm" href="/api/report-download/${encodeURIComponent(t.last.runId)}" title="One .html file, self-contained">⬇ Report</a></p>` +
    (open.length
      ? `<table class="products-table"><thead><tr><th>Status</th><th>Check</th><th>Expected</th><th>Found</th></tr></thead><tbody>` +
        open.map((c) => `<tr><td>${kitBadge(c.status)}</td><td>${esc(c.field)}<div class="hist-sub">${esc(c.group)}</div></td><td class="hist-sub">${esc(c.expected || "")}</td><td class="hist-sub">${esc(c.actual || "")}</td></tr>`).join("") +
        `</tbody></table>`
      : '<p class="muted">Every check passed.</p>') +
    `<div style="margin-top:14px">${video}</div>` +
    shots +
    (queries.length
      ? `<div style="margin-top:14px"><strong>Queries kept</strong>` +
        queries.map((c) => `<div class="hist-sub"><a href="${base}/${esc((c.actual || "").split("→ ")[1] || "")}" target="_blank" rel="noopener">${esc(c.field)}</a> — ${esc((c.actual || "").split(" →")[0])}</div>`).join("") +
        `</div>`
      : "");
  card.scrollIntoView({ block: "nearest" });
}

/** One line of a run's stream as the progress log shows it; "" for a frame it does not show. */
function kitEventLine(e) {
  if (e.type === "error") return `<span class="fail">${esc(e.message)}</span>`;
  if (e.type === "queued")
    return `<span class="muted">⏳ waiting in the org's queue${e.position ? ` — #${esc(e.position)}` : ""}${e.why ? `: ${esc(e.why)}` : ""}</span>`;
  if (e.type === "exit")
    return e.code === 2
      ? `<span class="fail">the test could not run (exit ${e.code})</span>`
      : e.code === 4
        ? `<span class="fail">cleanup did not finish: records of this run may be left in the org (exit 4) — see the cleanup line above</span>`
        : e.code === 143 || e.code === 130
          ? `<span class="muted">stopped (exit ${e.code})</span>`
          : "";
  if (e.ev === "start") return `<span class="muted">run ${esc(e.runId)} · org ${esc(e.org)} · ${esc(e.door)}${e.persona ? ` · as ${esc(e.persona)}` : ""}${e.inputs ? ` · ${esc(e.inputs.sample ? `sample ${e.inputs.sample}` : "own values")}` : ""}</span>`;
  if (e.ev === "step" && e.phase === "end")
    return `${e.status === "passed" ? "✓" : "✗"} step ${esc(e.index)} — ${esc(e.name)} <span class="muted">(${esc(e.door)}, ${Math.round(e.durationMs / 100) / 10} s)</span>${e.error ? `<div class="fail">${esc(e.error)}</div>` : ""}`;
  if (e.ev === "check")
    return (
      `&nbsp;&nbsp;&nbsp;${e.status === "PASS" ? "✓" : e.status === "FAIL" ? "✗" : "?"} ${esc(e.name)}` +
      (e.status === "FAIL" ? ` <span class="fail">expected ${esc(JSON.stringify(e.expected))}, got ${esc(JSON.stringify(e.actual))}</span>` : e.status !== "PASS" ? ` <span class="muted">${esc(e.status)}</span>` : "")
    );
  if (e.ev === "log") return `<span class="muted">&nbsp;&nbsp;&nbsp;${esc(e.message)}</span>`;
  if (e.ev === "done")
    return (
      `${kitBadge(e.verdict)} ${e.counts.passed} passed · ${e.counts.failed} failed · ${e.counts.skipped} open` +
      (e.acs && Object.keys(e.acs).length ? ` · ${Object.entries(e.acs).map(([ac, v]) => `${esc(ac)} ${kitBadge(v)}`).join(" ")}` : "") +
      ` · <a href="/reports/${encodeURIComponent(e.runId)}/report.html" target="_blank" rel="noopener">report</a>` +
      `<div class="muted">cleanup: ${esc(e.cleanup)}</div>`
    );
  return "";
}

/** Follow one run's stream into `line` (a run of one test: Run, or Run from an inputs form). */
async function kitFollow(body, line) {
  await ssePost("/api/tests/run", body, (e) => {
    const html = kitEventLine(e);
    if (html) line(html);
  });
}

/**
 * Run tests. One: its stream is followed in the Run card, as before. Several ("Run selected"): each is put in the
 * org's queue (B3) in the order chosen; the queue starts them as the org has room, the green strip shows where each
 * stands, and their reports come to History. The page no longer drives a line of its own.
 */
async function runKitTests(ids) {
  if (_kitBusy || !ids.length) return;
  _kitBusy = true;
  const card = kitEl("kitTestsProgressCard");
  const out = kitEl("kitTestsProgress");
  card.classList.remove("hidden");
  out.innerHTML = "";
  const line = (html) => {
    out.insertAdjacentHTML("beforeend", `<div>${html}</div>`);
    card.scrollIntoView({ block: "nearest" });
  };
  const keep = kitEl("kitTestsKeep").checked;
  try {
    if (ids.length === 1) {
      kitEl("kitTestsProgressTitle").textContent = ids[0];
      line(`<strong>${esc(ids[0])}</strong>`);
      await kitFollow({ id: ids[0], keep }, line);
    } else {
      kitEl("kitTestsProgressTitle").textContent = `${ids.length} tests`;
      for (const id of ids) {
        const r = await fetch("/api/tests/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, keep, follow: false }) });
        const j = await r.json().catch(() => ({}));
        line(
          r.ok
            ? `<strong>${esc(id)}</strong> <span class="muted">— in the queue${j.position ? ` (#${esc(j.position)})` : ""}; its report will be in History</span>`
            : `<strong>${esc(id)}</strong> <span class="fail">— not queued: ${esc(j.error || `HTTP ${r.status}`)}</span>`,
        );
      }
      if (window.pollOperations) window.pollOperations();
    }
  } finally {
    _kitBusy = false;
    await loadKitTests();
  }
}

/** Stop a running test, whoever started it; the button's tooltip said who before the press. */
async function stopKitTest(id, who) {
  if (!window.confirm(`Stop ${id}?\n\n${who || ""}`)) return;
  const r = await fetch("/api/tests/stop", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok && window.toast) window.toast(j.error || `HTTP ${r.status}`);
  setTimeout(loadKitTests, 1500);
}

// ── the inputs form (B3): drawn only from the test's declaration ──

/** "proven 1 of 2 samples" for a test that declares inputs; "" otherwise. */
function kitSamplesLine(t) {
  const p = t && t.samplesProven;
  if (!p || !p.of) return "";
  return p.proven === p.of ? `proven, ${p.of} sample${p.of === 1 ? "" : "s"}` : `proven ${p.proven} of ${p.of} samples`;
}

/** A sample's values in one line: "country US · products FLAT1, BUNDLE1 ×2". */
function kitValuesLine(values) {
  return Object.entries(values || {})
    .map(([k, v]) =>
      Array.isArray(v)
        ? `${k} ${v.map((p) => (p && typeof p === "object" ? `${p.code || "?"}${p.quantity > 1 ? ` ×${p.quantity}` : ""}` : String(p))).join(", ")}`
        : v && typeof v === "object"
          ? `${k} ${Object.entries(v).map(([a, b]) => `${a}=${b}`).join(", ")}`
          : `${k} ${v}`,
    )
    .join(" · ");
}

/**
 * The HTML of one declared field that is not a product list. A field with one possible value (`fixed`) is text, never
 * a control (§11.2a). `name` is the input's name in the form; `value` a value to show first (a sample's).
 */
function kitFieldHtml(f, name, value) {
  const title = `<label>${esc(f.title)}${f.optional ? ' <span class="ui-test-hint">optional</span>' : ""}</label>`;
  const v = value === undefined || value === null ? (f.default === undefined ? "" : f.default) : value;
  if (f.control === "fixed") return `<div class="ui-test-field">${title}<span><strong>${esc(f.value)}</strong> <span class="ui-test-hint">the only value this scenario takes</span></span></div>`;
  if (f.control === "select")
    return (
      `<div class="ui-test-field">${title}<select class="config-input config-select" data-kit-field="${esc(name)}">` +
      (f.optional ? '<option value="">—</option>' : "") +
      (f.values || []).map((x) => `<option value="${esc(x)}"${x === v ? " selected" : ""}>${esc(x)}</option>`).join("") +
      `</select></div>`
    );
  if (f.control === "number")
    return `<div class="ui-test-field">${title}<input type="number" class="config-input" data-kit-field="${esc(name)}"${f.min !== undefined ? ` min="${esc(f.min)}"` : ""}${f.max !== undefined ? ` max="${esc(f.max)}"` : ""} value="${esc(v)}" /></div>`;
  if (f.control === "checkbox") return `<div class="ui-test-field"><label><input type="checkbox" data-kit-field="${esc(name)}"${v === true ? " checked" : ""} /> ${esc(f.title)}</label></div>`;
  // text, and a promotion or attributes field outside a product list: typed, choices from the capture beside it.
  return `<div class="ui-test-field">${title}<input type="text" class="config-input" data-kit-field="${esc(name)}" value="${esc(v)}" autocomplete="off" /></div>`;
}

/**
 * The values to send, from what the form holds (`raw`: field name → the string or boolean read from its control; a
 * product list → rows of { code, <each field>: string, attributes: { code: string } }). Empty optional values are
 * left out, numbers are numbers, a fixed field is left to the kit (it fills its one value). Pure.
 */
function kitCollectValues(fields, raw) {
  const out = {};
  const one = (f, v) => {
    if (f.control === "fixed") return undefined;
    if (f.control === "checkbox") return v === true;
    if (v === undefined || v === null) return undefined;
    if (f.type === "attributes") {
      const a = {};
      for (const [k, x] of Object.entries(v || {})) if (String(x).trim() !== "") a[k] = String(x).trim();
      return Object.keys(a).length ? a : undefined;
    }
    const s = String(v).trim();
    if (s === "") return undefined;
    if (f.control === "number") return Number(s);
    return s;
  };
  for (const f of fields || []) {
    if (f.control === "products") {
      const rows = (raw[f.name] || []).filter((r) => r && String(r.code || "").trim() !== "");
      out[f.name] = rows.map((r) => {
        const p = { code: String(r.code).trim() };
        for (const e of f.each || []) {
          const x = one(e, r[e.name]);
          if (x !== undefined) p[e.name] = x;
        }
        return p;
      });
      continue;
    }
    const x = one(f, raw[f.name]);
    if (x !== undefined) out[f.name] = x;
  }
  return out;
}

/** The tests Catalog & Scenarios lists above its form: scenario, catalog and pricing tests that declare inputs. */
function kitUniversal(tests) {
  return (tests || []).filter((t) => t && t.inputs && ["scenario", "catalog", "pricing"].includes(t.kind));
}

let _kitFormN = 0;

/** Choices of a capture-backed field, read once per test, field and products. */
const _kitChoices = new Map();
async function kitChoices(id, field, products) {
  const key = `${id}|${field}|${(products || []).join(",")}`;
  if (!_kitChoices.has(key)) {
    const q = `/api/tests/choices?id=${encodeURIComponent(id)}&field=${encodeURIComponent(field)}${products && products.length ? `&products=${encodeURIComponent(products.join(","))}` : ""}`;
    _kitChoices.set(
      key,
      fetch(q).then(
        async (r) => {
          const j = await r.json().catch(() => ({}));
          return r.ok ? j : { error: j.error || `HTTP ${r.status}`, choices: [] };
        },
        (e) => ({ error: String(e.message || e), choices: [] }),
      ),
    );
  }
  return _kitChoices.get(key);
}

/** One product row of a product list: its code (chosen from the capture), and the fields each product takes. */
function kitProductRowHtml(f, listId, value) {
  const v = value || {};
  const each = (f.each || [])
    .filter((e) => e.type !== "attributes" && e.type !== "promotion")
    .map((e) => kitFieldHtml(e, e.name, v[e.name]))
    .join("");
  const promo = (f.each || []).find((e) => e.type === "promotion");
  const attrs = (f.each || []).find((e) => e.type === "attributes");
  return (
    `<div class="kit-product-row card-frame" data-kit-product>` +
    `<div class="ui-test-field"><label>Product code</label><input type="text" class="config-input" data-kit-code list="${esc(listId)}" value="${esc(v.code || "")}" placeholder="type a code or a name…" autocomplete="off" /><span class="ui-test-hint" data-kit-facts></span></div>` +
    each +
    (promo ? `<div class="ui-test-field"><label>${esc(promo.title)}${promo.optional ? ' <span class="ui-test-hint">optional</span>' : ""}</label><select class="config-input config-select" data-kit-promo><option value="">—</option>${v.promotion ? `<option value="${esc(v.promotion)}" selected>${esc(v.promotion)}</option>` : ""}</select></div>` : "") +
    (attrs ? `<div class="ui-test-field" data-kit-attrs><label>${esc(attrs.title)}</label><span class="ui-test-hint">choose a product first</span></div>` : "") +
    `<button type="button" class="btn btn-outline btn-sm" data-kit-drop>Remove</button>` +
    `</div>`
  );
}

/**
 * Draw the inputs form of test `t` into `host`: its title and description, its samples (proven or not), Run with a
 * sample, and the declared fields for values of one's own (choices from the capture), Run with those values. A run
 * started here is followed in the form's own log.
 */
function kitInputsForm(t, host) {
  if (!t || !t.inputs) return;
  host.dataset.drawn = "1";
  const d = t.inputs;
  // Unique per drawn form: the same test can be open on Run Tests and on Catalog & Scenarios at once.
  const uid = `kit-${String(t.id).replace(/[^\w-]/g, "_")}-${++_kitFormN}`;
  const listId = `${uid}-products`;
  const first = (d.samples[0] || {}).values || {};
  const door = (x) => (x === "api" ? "API" : "screen");
  const samples = d.samples
    .map(
      (s, i) =>
        `<label class="kit-sample"><input type="radio" name="${uid}-sample" value="${esc(s.id)}"${i === 0 ? " checked" : ""} /> <strong>${esc(s.id)}</strong> · ${door(s.door)} · <span class="muted">${esc(kitValuesLine(s.values))}</span> ` +
        `<span class="badge ${s.proven ? "badge-pass" : ""}">${s.proven ? "proven" : "not proven"}</span></label>`,
    )
    .join("");
  const fields = d.fields
    .map((f) =>
      f.control === "products"
        ? `<div class="ui-test-field"><label>${esc(f.title)} <span class="ui-test-hint">${f.min !== undefined ? `${f.min}` : "0"}–${f.max !== undefined ? f.max : "any"}${f.from === "capture" ? " · from the capture" : ""}</span> <span class="ui-test-hint" data-kit-capture></span></label>` +
          `<datalist id="${esc(listId)}"></datalist><div data-kit-products="${esc(f.name)}">${(first[f.name] || [{}]).map((p) => kitProductRowHtml(f, listId, p)).join("")}</div>` +
          `<button type="button" class="btn btn-outline btn-sm" data-kit-add="${esc(f.name)}">Add a product</button></div>`
        : kitFieldHtml(f, f.name, first[f.name]),
    )
    .join("");
  host.innerHTML =
    `<div class="kit-inputs">` +
    `<div><strong>${esc(d.title)}</strong> <span class="muted">${esc(t.id)} · ${esc(kitSamplesLine(t))}</span><div class="muted">${esc(d.describe)}</div></div>` +
    `<div class="card-frame"><div class="ui-test-field"><label>Samples</label>${samples}</div>` +
    `<button type="button" class="btn btn-primary btn-sm" data-kit-run-sample>Run sample</button></div>` +
    `<div class="card-frame"><div class="ui-test-field"><label>Values of your own <span class="ui-test-hint">on screen, to the end ${esc(d.end.default)}; a run with them proves nothing (only samples are proven)</span></label></div>${fields}` +
    `<button type="button" class="btn btn-primary btn-sm" data-kit-run-own>Run with these values</button></div>` +
    `<div class="kit-inputs-log" data-kit-log></div>` +
    `</div>`;
  const log = host.querySelector("[data-kit-log]");
  const line = (html) => log.insertAdjacentHTML("beforeend", `<div>${html}</div>`);
  const productsField = d.fields.find((f) => f.control === "products");

  // Choices for the product codes, from the capture, with its id and age.
  if (productsField && productsField.from === "capture") {
    kitChoices(t.id, productsField.name).then((c) => {
      const dl = host.querySelector(`#${CSS.escape(listId)}`);
      if (dl) dl.innerHTML = (c.choices || []).map((p) => `<option value="${esc(p.code)}">${esc(`${p.name}${p.bundle ? " · bundle" : ""}${p.attributes ? ` · ${p.attributes} attribute(s)` : ""}`)}</option>`).join("");
      const cap = host.querySelector("[data-kit-capture]");
      if (cap) cap.textContent = c.error ? `choices: ${c.error}` : `${c.total} from capture ${c.capture.id}, ${c.capture.ageDays} days old${c.capture.stale ? " (over a week: run Discover)" : ""}`;
    });
  }
  const facts = async (row) => {
    const code = row.querySelector("[data-kit-code]").value.trim();
    const out = row.querySelector("[data-kit-facts]");
    if (!productsField || !code) return;
    const c = await kitChoices(t.id, productsField.name);
    const p = (c.choices || []).find((x) => x.code === code);
    out.textContent = p ? `${p.name}${p.bundle ? " · bundle" : ""}${p.books && p.books.length ? ` · ${p.books.join(", ")}` : ""}` : c.error ? "" : "not among the capture's choices";
    const attrsBox = row.querySelector("[data-kit-attrs]");
    const attrs = (productsField.each || []).find((e) => e.type === "attributes");
    if (attrsBox && attrs) {
      const a = await kitChoices(t.id, `${productsField.name}.${attrs.name}`, [code]);
      const list = (a.choices || []).filter((x) => x.product === code && !x.readOnly);
      attrsBox.innerHTML =
        `<label>${esc(attrs.title)}</label>` +
        (list.length
          ? list.map((x) => `<span class="ui-test-hint">${esc(x.name || x.code)}</span><input type="text" class="config-input" data-kit-attr="${esc(x.code)}" placeholder="${esc(x.default === null || x.default === undefined ? "" : `default ${x.default}`)}" autocomplete="off" />`).join("")
          : `<span class="ui-test-hint">${a.error ? esc(a.error) : "no attributes"}</span>`);
    }
    const promoSel = row.querySelector("[data-kit-promo]");
    const promo = (productsField.each || []).find((e) => e.type === "promotion");
    if (promoSel && promo) {
      const pc = await kitChoices(t.id, `${productsField.name}.${promo.name}`, [code]);
      const keep = promoSel.value;
      promoSel.innerHTML = `<option value="">—</option>` + (pc.choices || []).filter((x) => x.onProduct).map((x) => `<option value="${esc(x.code)}"${x.code === keep ? " selected" : ""}>${esc(`${x.code} · ${x.name || ""}`)}</option>`).join("");
    }
  };
  const wire = (row) => {
    row.querySelector("[data-kit-code]").addEventListener("change", () => facts(row));
    row.querySelector("[data-kit-drop]").addEventListener("click", () => row.remove());
    if (row.querySelector("[data-kit-code]").value) facts(row);
  };
  host.querySelectorAll("[data-kit-product]").forEach(wire);
  host.querySelectorAll("[data-kit-add]").forEach((b) =>
    b.addEventListener("click", () => {
      const f = d.fields.find((x) => x.name === b.dataset.kitAdd);
      const box = host.querySelector(`[data-kit-products="${CSS.escape(f.name)}"]`);
      if (f.max !== undefined && box.querySelectorAll("[data-kit-product]").length >= f.max) return line(`<span class="muted">at most ${esc(f.max)} product(s)</span>`);
      box.insertAdjacentHTML("beforeend", kitProductRowHtml(f, listId, {}));
      wire(box.lastElementChild);
    }),
  );
  const read = () => {
    const raw = {};
    host.querySelectorAll("[data-kit-field]").forEach((el) => {
      if (el.closest("[data-kit-product]")) return;
      raw[el.dataset.kitField] = el.type === "checkbox" ? el.checked : el.value;
    });
    host.querySelectorAll("[data-kit-products]").forEach((box) => {
      raw[box.dataset.kitProducts] = [...box.querySelectorAll("[data-kit-product]")].map((row) => {
        const r = { code: row.querySelector("[data-kit-code]").value };
        row.querySelectorAll("[data-kit-field]").forEach((el) => (r[el.dataset.kitField] = el.type === "checkbox" ? el.checked : el.value));
        const promo = row.querySelector("[data-kit-promo]");
        if (promo && productsField) r[(productsField.each.find((e) => e.type === "promotion") || {}).name] = promo.value;
        const attrs = productsField && productsField.each.find((e) => e.type === "attributes");
        if (attrs) {
          r[attrs.name] = {};
          row.querySelectorAll("[data-kit-attr]").forEach((el) => (r[attrs.name][el.dataset.kitAttr] = el.value));
        }
        return r;
      });
    });
    return raw;
  };
  const run = async (body, what) => {
    log.innerHTML = "";
    line(`<strong>${esc(t.id)}</strong> <span class="muted">${esc(what)}</span>`);
    host.querySelectorAll("[data-kit-run-sample],[data-kit-run-own]").forEach((b) => (b.disabled = true));
    try {
      await kitFollow({ id: t.id, keep: !!(kitEl("kitTestsKeep") || {}).checked, ...body }, line);
    } finally {
      host.querySelectorAll("[data-kit-run-sample],[data-kit-run-own]").forEach((b) => (b.disabled = false));
      loadKitTests();
    }
  };
  host.querySelector("[data-kit-run-sample]").addEventListener("click", () => {
    const s = host.querySelector(`input[name="${CSS.escape(`${uid}-sample`)}"]:checked`);
    if (s) run({ sample: s.value }, `sample ${s.value}`);
  });
  host.querySelector("[data-kit-run-own]").addEventListener("click", () => run({ inputs: kitCollectValues(d.fields, read()) }, "own values"));
}

/** Catalog & Scenarios: the universal scenarios above the form; nothing at all when there is none. */
function renderUniversal() {
  const box = kitEl("csUniversal");
  if (!box) return;
  const list = kitUniversal(_kitTests).filter((t) => (t.orgs || []).includes(window._kitOrg));
  if (!list.length) {
    box.classList.add("hidden");
    box.innerHTML = "";
    return;
  }
  box.classList.remove("hidden");
  // An open form is kept across a redraw, as on Run Tests.
  const open = new Map([...box.querySelectorAll("[data-kit-host]:not(.hidden)")].map((h) => [h.dataset.kitHost, h]));
  box.innerHTML =
    `<div class="card"><div class="card-title">Universal scenarios <span class="muted">(${list.length})</span></div><div class="card-body"><div class="card-frame">` +
    list
      .map(
        (t) =>
          `<div class="kit-universal"><div><strong>${esc(t.inputs.title)}</strong> <span class="muted">${esc(KIT_KIND_NAME[t.kind] || t.kind)} · ${esc(t.id)} · ${esc(kitSamplesLine(t))}</span>` +
          `<div class="muted">${esc(t.inputs.describe)}</div></div>` +
          `<button type="button" class="btn btn-outline btn-sm" data-kit-open="${esc(t.id)}">Open</button>` +
          `<div class="kit-inputs-host hidden" data-kit-host="${esc(t.id)}"></div></div>`,
      )
      .join("") +
    `</div></div></div>`;
  for (const [id, host] of open) {
    const fresh = box.querySelector(`[data-kit-host="${CSS.escape(id)}"]`);
    if (fresh) fresh.replaceWith(host);
  }
  box.querySelectorAll("[data-kit-open]").forEach((b) =>
    b.addEventListener("click", () => {
      const host = box.querySelector(`[data-kit-host="${CSS.escape(b.dataset.kitOpen)}"]`);
      const open = host.classList.toggle("hidden") === false;
      if (open && !host.dataset.drawn) kitInputsForm(_kitTests.find((x) => x.id === b.dataset.kitOpen), host);
    }),
  );
}

document.addEventListener("DOMContentLoaded", () => {
  if (!kitEl("section-tests")) return;
  kitEl("btnKitTestsRefresh").addEventListener("click", loadKitTests);
  kitEl("kitTestsFilter").addEventListener("input", renderKitTests);
  kitEl("btnKitTestsRunSelected").addEventListener("click", () =>
    runKitTests([...document.querySelectorAll(".kit-test-pick:checked")].map((c) => c.value)),
  );
  loadKitTests();
  // While a test runs or waits (here or outside the dashboard), the list is read again every 15 s so its row comes
  // back to its result when the run ends. Only while the tab is on screen and this page is not itself starting tests.
  setInterval(() => {
    if ((_kitRunning.size || _kitQueued.size) && !_kitBusy && !kitEl("section-tests").classList.contains("hidden")) loadKitTests();
  }, 15000);
});

window.loadKitTests = loadKitTests;
