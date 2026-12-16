// ── Operations status strip — the green "what is running" banner ──────────────
//
// Adapted from REV's op-lock banner, upgraded for the per-(org, plane) lock model:
// the server no longer has ONE lock, so the strip shows EVERY active operation and
// the UI disables only the launches that would actually conflict (same org, same
// plane, at cap) instead of freezing the whole tool.
//
// Server contract (rlm-app Express, backed by rlm-infra OperationLocks.status() + .queued()):
//   GET /api/operations → { active: [{org, plane, type, detail?, startedAt}],
//                           queued: [{org, plane, type, detail?, enqueuedAt, position}],
//                           caps: {ui: 1, data: 100} }
//
// `queued` is additive (2026-10-13): a run waiting for its (org, plane) slot is shown beside the
// running ones as "⏳ org · name · queued #N" — read as waiting, never as running or as failed.
//
// REV's cadence kept: poll the server every 5s, redraw the elapsed timers every 1s
// so the strip ticks smoothly between polls. Reuses the frozen `.op-lock-banner`
// class — zero new CSS (ui-design-system admission rule: reuse beats extension).

var _opsStatus = { active: [], queued: [], caps: { ui: 1, data: 100 } };

async function pollOperations() {
  try {
    var res = await fetch("/api/operations");
    if (res.ok) _opsStatus = await res.json();
  } catch (e) {
    /* server between restarts — keep the last known strip rather than flashing */
  }
  renderOpsStrip();
  markRestartIfStale();
}

// ── Restart, when the running server is older than the files on disk ──
//
// The scenarios and steps are loaded ONCE at startup, so an edit to them is invisible to a running
// server: it then reports a run that is true of code nobody has any more. The run log says so when a
// run starts, but by then the run has started. This is the same fact offered at the moment it can
// still be acted on — the button is right there.
//
// It only changes a class and the tooltip. Deliberately NOT the label: restartServer() saves and
// restores textContent, and two writers on one string is how a button ends up stuck reading
// "Restarting…" forever.
function markRestartIfStale() {
  var btn = document.getElementById("btnRestart");
  if (!btn) return;
  var stale = !!_opsStatus.stale;
  btn.classList.toggle("stale", stale);
  btn.title = stale
    ? "This server is running code older than what is on disk" +
      (_opsStatus.build ? " (build " + _opsStatus.build + ")" : "") +
      " — click to reload the tool" +
      (_opsStatus.supervised === false ? ". Started without the launcher, so it cannot restart itself" : "")
    : "Restart server" + (_opsStatus.build ? " (build " + _opsStatus.build + ")" : "");
}

function fmtElapsed(startedAt) {
  var s = Math.max(0, Math.round((Date.now() - new Date(startedAt).getTime()) / 1000));
  var m = Math.floor(s / 60);
  return m > 0 ? m + "m " + (s % 60) + "s" : s + "s";
}

function renderOpsStrip() {
  var strip = document.getElementById("opsBanner");
  if (!strip) return;
  var ops = _opsStatus.active || [];
  var waiting = _opsStatus.queued || [];
  if (!ops.length && !waiting.length) {
    strip.style.display = "none";
    return;
  }
  // ── org · what is running · how long ──
  //
  // The `type` used to be shown and it read `e2e:quote` — the name of an npm script, so the strip
  // said "test-org-1: e2e:quote · create-quote". That is jargon in the one line meant to be readable
  // at a glance, and it repeated what the scenario beside it already said.
  //
  // `detail` is preferred and `type` is the fallback, so an operation that carries no detail (a
  // capture, say) still names itself. The type stays on the WIRE — `/api/operations` is a contract
  // and something machine-readable belongs there.
  // ── GROUPED, because a lock is not an ACT ──
  //
  // One pill per lock was right while a run held one. A sweep holds one per product in flight, so the
  // strip printed the SAME pill once per concurrent quote — and with the data-plane cap now at 100 it
  // would print up to a hundred of them. The line should say what is happening and how long it has been
  // going, not how the concurrency happens to be implemented.
  //
  // Grouped by org + what is running. The elapsed time comes from the EARLIEST start in the group,
  // which is the elapsed time of the ACT: the newest quote in a sweep started seconds ago, and saying
  // "3s" about a run in its tenth minute is the specific lie this replaces.
  var groups = [];
  var byKey = {};
  for (var i = 0; i < ops.length; i++) {
    var o = ops[i];
    var name = o.detail || o.type;
    var key = o.org + " " + name;
    if (!byKey[key]) {
      byKey[key] = { org: o.org, name: name, count: 0, since: o.startedAt };
      groups.push(byKey[key]);
    }
    byKey[key].count += 1;
    // String compare is safe and intentional: these are ISO-8601 UTC instants from the server, so
    // lexical order IS chronological order — and it avoids parsing a date in a 1-second redraw loop.
    if (o.startedAt < byKey[key].since) byKey[key].since = o.startedAt;
  }
  var parts = groups.map(function (g) {
    // The count appears only when there IS concurrency: "×1" on a single run is noise.
    return (
      "🟢 " +
      g.org +
      " · " +
      g.name +
      (g.count > 1 ? " ×" + g.count : "") +
      " — " +
      fmtElapsed(g.since)
    );
  });
  // ── Queued, after the running — one pill each, never grouped ──
  //
  // A waiting run has no elapsed time worth showing (it is doing nothing) and no concurrency to
  // collapse (it holds nothing); what a reader wants is WHERE it stands. The position is per
  // (org, plane), which is the line it is actually standing in.
  // One line per session and per queued test (owner, 2026-12-04): in one line they ran together. A line of the kit's
  // queue (B3, 2026-12-04) says what it waits for and who started it, and carries a Remove; the engine's own waits
  // (its in-memory locks) have no entry to remove and keep their plain line.
  var queueHtml = "";
  for (var q = 0; q < waiting.length; q++) {
    var w = waiting[q];
    queueHtml +=
      "<div>" + opsEsc(opsQueueLine(w)) +
      (w.entry ? ' <button type="button" class="btn btn-outline btn-sm" data-queue-remove="' + opsEsc(w.entry) + '" data-queue-what="' + opsEsc((w.detail || w.type) + (w.by ? " — started by " + w.by : "")) + '">Remove</button>' : "") +
      "</div>";
  }
  // Two parts: the running lines are redrawn every second (their timers tick); the waiting lines only when they
  // change, so that a Remove is never replaced under the pointer between its press and its release.
  var activeBox = strip.querySelector("[data-ops-active]");
  var queueBox = strip.querySelector("[data-ops-queue]");
  if (!activeBox || !queueBox) {
    strip.textContent = "";
    activeBox = document.createElement("div");
    activeBox.setAttribute("data-ops-active", "");
    queueBox = document.createElement("div");
    queueBox.setAttribute("data-ops-queue", "");
    strip.appendChild(activeBox);
    strip.appendChild(queueBox);
    _opsQueueHtml = null;
  }
  activeBox.textContent = parts.join("\n");
  if (queueHtml !== _opsQueueHtml) {
    queueBox.innerHTML = queueHtml;
    _opsQueueHtml = queueHtml;
  }
  strip.style.display = "block";
}

var _opsQueueHtml = null;

function opsEsc(s) {
  return String(s === undefined || s === null ? "" : s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

/**
 * One waiting line: "⏳ org · test · queued #2 · waits for a browser slot · started by this dashboard". A page entry
 * kept for the next dashboard to adopt has no place in the line ("kept, not counted").
 */
function opsQueueLine(w) {
  var where = w.position === null || w.position === undefined ? (w.plane === "test" ? "kept, not counted" : "queued") : "queued #" + w.position;
  return (
    "⏳ " + w.org + " · " + (w.detail || w.type) + " · " + where +
    (w.state === "claimed" ? " · starting" : "") +
    (w.resource ? " · waits for a " + w.resource + " slot" + (w.alone ? " (the org to itself)" : "") : "") +
    (w.by ? " · started by " + w.by : "")
  );
}

// Remove an entry from the org's queue: the person is told who started it before the entry goes.
document.addEventListener("click", function (ev) {
  var b = ev.target && ev.target.closest && ev.target.closest("[data-queue-remove]");
  if (!b) return;
  if (!window.confirm("Remove from the queue?\n\n" + b.getAttribute("data-queue-what"))) return;
  b.disabled = true;
  fetch("/api/queue/remove", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ entry: b.getAttribute("data-queue-remove") }) })
    .then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok && window.toast) window.toast(j.error || "HTTP " + r.status);
      });
    })
    .catch(function () {})
    .then(function () {
      pollOperations();
      if (window.loadKitTests) window.loadKitTests();
    });
});

/**
 * Would launching (org, plane) conflict right now? Launch buttons consult this to
 * disable ONLY the genuinely conflicting action — not the whole UI.
 */
function isPlaneBusy(org, plane) {
  var cap = (_opsStatus.caps || {})[plane] || 1;
  var held = (_opsStatus.active || []).filter(function (o) {
    return o.org === org && o.plane === plane;
  }).length;
  return held >= cap;
}

pollOperations();
setInterval(pollOperations, 5000);
setInterval(renderOpsStrip, 1000);
