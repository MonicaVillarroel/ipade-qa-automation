// ══════════════════════════════════════════════════════════
// ── Bulk CPQ Test — the sweep form ─────────────────────────
// ══════════════════════════════════════════════════════════
//
// Deliberately the SINGLE form's shape: same status line, same Catalog / Price book / Filter /
// Scenario row, same field classes, same Run/Stop/report-slot toolbar. One act, one layout — the only
// difference is that a set is chosen instead of a product.
//
// LOADED AFTER app-tests.js and that is a dependency, not a preference. Reused from it:
// `ssePost`, `esc`, `$t`, `showRunActions`, `fetchScenarios`, `fetchTestProducts`,
// `fetchTestFilters`, `fetchLocations`, `populateCatalogSelect`, `populatePricebookSelect`,
// `populateScenarioSelect`, `matchingProductRows`, `pricebooksForCatalog`, `progressBarSet`,
// `progressBarComplete`, `bulkVerdict`. Nothing here re-implements them.
//
// ── What this replaced, and why none of it was salvageable ──
//
// The previous Bulk tab was harvested markup wired to three defects of one family — a control that
// looked like it configured a run and did not:
//
//   1. its card promised "one quote is placed with all of them", the design the owner REVERSED.
//      Bulk is one quote PER product, for failure and price isolation.
//   2. its picker keyed on `p.pricebookEntryId` — a field `/api/core/products` does not carry and
//      never did (entries live under `p.pbes[].pbeId`), so every checkbox read `data-pbe="undefined"`.
//   3. its `renderResult` read `r.priceCheck` and `r.baseline`, which no route produces. So
//      `[].some(...)` was false and the verdict printed **PASS for every run, including a failed
//      one** — the same trap already found and fixed in `renderApiResult`, left standing in its
//      sibling. Everything below reads only fields the route actually sends.

// ── Selection state ──
//
// A Set of price-book-entry ids, NOT the DOM's checked boxes: the filter re-renders the list, and
// selection has to survive that. The consequence is that a tick can be out of view, which is stated
// beside the count rather than left to be discovered when the sweep runs 12 instead of 9.
//
// One picker state per form (`newPickerState`), and ONE renderer and set of acts over it below: the API Bulk
// form, UI Bulk and the Catalog & Scenarios tab each hold a state and call the same functions. They were
// two copies of the same 80 lines, one per door, before the third form arrived.
//
// `groups`: pbeId -> group name. A ticked row with no entry stays its OWN quote; rows sharing a name become
// ONE multi-line quote. `runBulkSweep` (the server-side engine) treats each GROUP as one `runQuoteFlow` call
// carrying `pricebookEntryIds`, the multi-product mechanism the single-run forms use too.
// `attrPicks`: productCode -> Map<attrCode, value>, the per-row attribute picks. On the API door they are
// recorded in the run's report only: that door has no mechanism to WRITE an attribute value onto a
// QuoteLineItem, only the UI door's Configure panel does (`quote-run.ts`'s own note).
// `attrExpanded`: pbeIds whose attribute panel is open, transient UI state only.
// `rows`: the rows currently SHOWN, as {p, pbe}.
function newPickerState() {
  return { picked: new Set(), groups: new Map(), attrPicks: new Map(), attrExpanded: new Set(), rows: [] };
}


/** The entry rows for what is ticked in `st`, whether or not the filter shows them. */
function pickerSelectedRows(st) {
  // Resolved against the FULL product list rather than the shown rows, because a tick can be out of view.
  // Reading only the visible rows is how a sweep would silently narrow to what is on screen.
  const out = [];
  for (const p of _productsCache || []) {
    for (const pbe of p.pbes || []) {
      if (st.picked.has(pbe.pbeId)) out.push({ p, pbe });
    }
  }
  return out;
}

/** "Select all shown" — shown, not all: ticking products the filter hides would select a set nobody can see. */
function pickerTickShown(st) {
  st.rows.forEach((r) => st.picked.add(r.pbe.pbeId));
}

/** "Clear" — every tick and every group. */
function pickerClear(st) {
  st.picked.clear();
  st.groups.clear();
}

/**
 * "Group ticked → one quote": every ticked row that has no group yet gets the SAME new name, so they run as
 * one multi-line quote. Rows already grouped keep their group: this fills blanks, it never reassigns a choice.
 */
function pickerGroupTicked(st) {
  const ticked = pickerSelectedRows(st).filter(({ pbe }) => !st.groups.get(pbe.pbeId));
  if (!ticked.length) return;
  let n = 1;
  const used = new Set(st.groups.values());
  while (used.has(`Quote ${n}`)) n++;
  ticked.forEach(({ pbe }) => st.groups.set(pbe.pbeId, `Quote ${n}`));
}

/**
 * The request fields a sweep sends for the picks: the ids, the groups of picked rows only, and the per-row
 * attribute picks of products IN the sweep only. Plain objects, not Maps — this crosses an HTTP boundary — and
 * an entry left over from a row since unticked is stale bookkeeping, not a request.
 */
function pickerSweepFields(st, sel) {
  const groups = {};
  for (const { pbe } of sel) {
    const g = st.groups.get(pbe.pbeId);
    if (g) groups[pbe.pbeId] = g;
  }
  const attributeValues = {};
  const codesInSweep = new Set(sel.map(({ p }) => p.code));
  for (const [code, m] of st.attrPicks) {
    if (!codesInSweep.has(code)) continue;
    for (const [attrCode, value] of m) {
      if (value) attributeValues[`${code}|${attrCode}`] = value;
    }
  }
  return {
    pbeIds: sel.map(({ pbe }) => pbe.pbeId),
    ...(Object.keys(groups).length ? { groups } : {}),
    ...(Object.keys(attributeValues).length ? { attributeValues } : {}),
  };
}
// `browserMax` arrives from `/api/operations` too (`routes/bulk.ts`'s `BROWSER_PARALLEL_MAX`, the number the
// route actually enforces) — read, not copied, so the form and the clamp cannot disagree. Until it has
// arrived, the org cap alone binds, which is what the route falls back to as well.
let _bulkCaps = { data: 5, secondsPerBatch: 25, browserMax: null };

const bulkEl = (id) => document.getElementById(id);


// ── The state line: count, hidden ticks, currencies, width ──


/**
 * This browser door's OWN ceiling on concurrent quotes — separate from, and never wider than, the org's
 * data-plane cap. The cap protects the ORG; this protects the OPERATOR from a control that reads "how
 * many at once" and quietly means "however many the org happens to allow today" — a number that changes
 * with the org and was never on this screen. There is deliberately no "all at once" option: it read as
 * unbounded, and a sweep of 400 products at "all" would ask for 400 concurrent quotes the moment the
 * org's cap was ever raised past this.
 *
 * Both numbers are READ from `/api/operations` (`caps.data`, `browserParallelMax`) — the route that
 * enforces the ceiling is the one that states it, and this file carries no copy of either. See
 * `routes/bulk.ts`'s `BROWSER_PARALLEL_MAX` for why 20, not 50, is the number.
 */
function bulkParallelCeiling() {
  return _bulkCaps.browserMax ? Math.min(_bulkCaps.browserMax, _bulkCaps.data) : _bulkCaps.data;
}


// ── The terminal command is composed by the SERVER now, not here ──
//
// This file had `syncBulkCli` and a `CLI_BATCH` constant, keeping a live copy of the command in a card
// as the form changed. The card is gone (owner, 2026-07-30) and the command is printed in the run log
// by `routes/bulk.ts`, which owns `cliEquivalent` and is the authority the clamp message already used.
// One composer instead of two that had to agree on flag names.


// ── Progress — a bar plus one row per UNIT, the bulk analogue of app-tests.js's per-STEP list ──
//
// A sweep runs the same handful of steps once per unit (a product, or a hand-picked group sharing a
// quote), so a full per-step board — the single-run form's `#apiProgress` — would be that same board
// N times over, which is the scrolling log this sits above, not a progress view. What a bulk operator
// actually wants at a glance is "which units are done, which is running now, and on what step" — one
// row per unit, replaced in place as its steps arrive, is that view.
//
// ── Batched, not per-event — the reason a wide parallel sweep used to hang the tab ──
//
// This used to write straight to the DOM on every single event, ending with `list.scrollTop =
// list.scrollHeight` — a read of the very thing it just changed, which forces the browser to
// synchronously recompute layout for the whole list before that line can return. At batch 1, events
// arrive one at a time with real gaps between them, so that cost is invisible. At real parallelism —
// several units advancing at once — many step events land in the SAME network chunk and are handed to
// this function back-to-back with no gap, so that forced reflow fires dozens of times inside one
// uninterrupted JS turn: a long task that blocks rendering and input, which is what "the browser hung"
// actually was. Measured against a live parallel sweep.
//
// The fix is not to render less, it is to render LESS OFTEN: `bulkUnitStep` now only records the
// latest event per unit; a single `requestAnimationFrame` per prefix (never more than one pending at
// once) paints everything queued since the last frame and does the scroll adjustment exactly once, no
// matter how many events arrived in between. Nothing shown on screen changes — a unit still shows only
// its most recent step, same as before — only WHEN the paint happens changes.

/** unitLabel's latest event, per prefix — "bulk" and "uiBulk" never share a key. */
const _bulkUnitLatest = new Map();
/** prefix -> unit labels painted since the last frame but not yet reflected on screen. */
const _bulkDirtyUnits = new Map();
/** prefix -> true while a flush is already queued for the next frame (so a burst schedules only one). */
const _bulkFlushScheduled = new Set();

const bulkUnitKey = (prefix, unitLabel) => prefix + " " + unitLabel;

/** The actual DOM write for one unit row — exactly what `bulkUnitStep` used to do inline, per event. */
function paintBulkUnitRow(list, prefix, unitLabel, ev) {
  const rowId = "runit-" + prefix + "-" + unitLabel.replace(/[^a-zA-Z0-9_-]/g, "_");
  let row = document.getElementById(rowId);
  if (!row) {
    row = document.createElement("div");
    row.className = "runit";
    row.id = rowId;
    list.appendChild(row);
  }
  const mark =
    ev.phase === "passed"
      ? '<span class="pass">✓</span>'
      : ev.phase === "failed"
        ? '<span class="fail">✗</span>'
        : "○";
  row.innerHTML =
    '<span class="rmark">' +
    mark +
    '</span><span class="rname">' +
    esc(unitLabel) +
    '</span><span class="rtail">' +
    esc(ev.name) +
    (ev.phase === "start" ? "…" : "") +
    "</span>";
}

/** Runs once per animation frame per prefix — paints every unit queued, then scrolls exactly ONCE. */
function flushBulkSteps(prefix) {
  _bulkFlushScheduled.delete(prefix);
  const dirty = _bulkDirtyUnits.get(prefix);
  if (!dirty || !dirty.size) return;
  const list = $t(prefix + "Steps");
  if (!list) {
    dirty.clear();
    return;
  }
  for (const unitLabel of dirty) {
    const ev = _bulkUnitLatest.get(bulkUnitKey(prefix, unitLabel));
    if (ev) paintBulkUnitRow(list, prefix, unitLabel, ev);
  }
  dirty.clear();
  list.scrollTop = list.scrollHeight;
}

/** Clear a sweep's bar and unit board — called once, when it starts. */
function bulkProgressReset(prefix) {
  const list = $t(prefix + "Steps");
  if (list) {
    list.innerHTML = "";
    list.classList.remove("hidden");
  }
  progressBarSet(prefix, 0, false);
  // Drop state left from a PREVIOUS run under this prefix — a flush already queued when this run
  // starts must not go on to paint a unit from the run that just ended into the list that just cleared.
  _bulkDirtyUnits.delete(prefix);
  for (const key of [..._bulkUnitLatest.keys()]) {
    if (key.startsWith(prefix + " ")) _bulkUnitLatest.delete(key);
  }
}

/** One row per unit label, showing its MOST RECENT step — not its whole history, see the note above. */
function bulkUnitStep(prefix, unitLabel, ev) {
  const list = $t(prefix + "Steps");
  if (!list) return;
  list.classList.remove("hidden");
  _bulkUnitLatest.set(bulkUnitKey(prefix, unitLabel), ev);
  let dirty = _bulkDirtyUnits.get(prefix);
  if (!dirty) {
    dirty = new Set();
    _bulkDirtyUnits.set(prefix, dirty);
  }
  dirty.add(unitLabel);
  if (!_bulkFlushScheduled.has(prefix)) {
    _bulkFlushScheduled.add(prefix);
    requestAnimationFrame(() => flushBulkSteps(prefix));
  }
}

// ── Run ───────────────────────────────────────────────────
/**
 * Refused HERE as well as in the engine, and both are wanted: the engine's refusal is authoritative and the
 * CLI needs it, but a Run button that always refuses is a control that offers what nothing behind it can
 * honour, so a form says the same thing instantly instead of spending an org read to be told. Returns the
 * refusal's text, or "" when the set has one currency.
 */
function mixedCurrencyRefusal(sel) {
  const currencies = [...new Set(sel.map((r) => r.pbe.currency || "(none)"))];
  if (currencies.length <= 1) return "";
  return (
    `The picked set spans ${currencies.length} currencies (${currencies.join(", ")}). A quote has ` +
    `one currency and a priced baseline is compared within one, so a mixed sweep cannot be read. ` +
    `Narrow it with the Price book, Currency or Filter control.`
  );
}

/**
 * Stream one SWEEP (`/api/core/bulk` or `/api/ui/bulk`) into a form's elements — the one event handler of
 * API Bulk, UI Bulk and the Catalog & Scenarios tab. `prefix` names the bar (`<prefix>ProgressBar*`), the unit
 * board (`<prefix>Steps`), the Run/Stop buttons and the report slot. `o.log` is the log element; `o.err` the
 * element errors go to (else they go to the log); `o.resultId` where the summary is drawn; `o.cleanupId` the
 * cleanup checkbox (an "Open Salesforce" link only for a kept quote); `o.historyPrefix` the History list
 * refreshed at the end.
 *
 * The reset runs on EVERY exit, including a dropped stream: a sweep is the longest-running run, so it is the
 * likeliest to meet a blip, and the one whose form staying dead costs the most. The sweep itself goes on
 * server-side; its report appears in History.
 */
async function streamSweep(prefix, url, body, o) {
  const log = o.log;
  const toLog = (text) => {
    if (!log) return;
    log.textContent += text + "\n";
    log.scrollTop = log.scrollHeight;
  };
  try {
    await ssePost(url, body, (ev) => {
      if (ev.type === "start") {
        _runIdOf[prefix] = ev.runId;
        setRunButtons(prefix, true);
        toLog(`run ${ev.runId} on ${ev.org}`);
      } else if (ev.type === "step") {
        bulkUnitStep(prefix, ev.unit || "?", ev);
      } else if (ev.type === "progress") {
        progressBarSet(prefix, (ev.done / ev.total) * 100, false);
      } else if (ev.type === "queued") {
        toLog(`⏳ waiting for the org's slot — position ${ev.position}`);
      } else if (ev.type === "log") {
        toLog(ev.message);
      } else if (ev.type === "done") {
        void renderBulkResultWithQuoteLink(o.resultId, ev.result, ev.reportUrl, ev.freezeWith, o.cleanupId, prefix).then(
          () => renderEtalonOutcome(o.resultId, ev.compared, ev.froze),
        );
        progressBarComplete(prefix, bulkVerdict(ev.result).cls === "pass");
        // The History tab is where this run is listed from now on, so it is refreshed rather than a
        // local list. Guarded: `renderHistory` lives in app-tests.js, and a missing script must not
        // turn a finished run into an exception at the last line.
        if (o.historyPrefix && typeof renderHistory === "function") renderHistory(o.historyPrefix);
      } else if (ev.type === "error") {
        if (o.err) {
          o.err.textContent = ev.message;
          o.err.classList.remove("hidden");
        } else {
          toLog(`✗ ${ev.message}`);
        }
        const fill = $t(prefix + "ProgressBarFill");
        if (fill) fill.classList.add("fail");
      }
    });
  } finally {
    setRunButtons(prefix, false);
    _runIdOf[prefix] = null;
  }
}

/**
 * Stop a sweep — the SAME stop route every run uses: the sweep registers in the server's `inFlight` map. The
 * server checks it BETWEEN units (a unit is one quote), which is where cleanup is coherent.
 */
async function stopSweep(prefix, log, note) {
  const stop = $t("btn" + capPrefix(prefix) + "Stop");
  if (stop) stop.disabled = true;
  const runId = _runIdOf[prefix];
  try {
    const r = await fetch("/api/core/run/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(runId ? { runId } : {}),
    });
    const j = await r.json().catch(() => ({}));
    if (log) {
      log.textContent += r.ok
        ? `■ stop requested — ${note || j.note || "finishing this batch, then cleaning up"}\n`
        : `■ stop failed — ${j.error || `HTTP ${r.status}`}\n`;
      log.scrollTop = log.scrollHeight;
    }
  } catch (e) {
    if (log) log.textContent += `■ stop failed — ${e.message}\n`;
  }
}


// The verdict rule lives in `app-tests.js` beside the History tab's status cell — ONE answer for the
// same numbers, whether they are read here right after a run or there a week later. It was written
// here first and moved: two copies of a three-way verdict is how a run reads PASSED in one place and
// PARTIAL in the other.

/**
 * ONE summary for a whole sweep — shared by the API-door Bulk tab and UI Bulk alike.
 *
 * `targetId` is the only thing that differs between the two callers: same fields, same layout,
 * because a sweep's result reads the same whether the door that ran it was the API or a browser. The
 * `release`/currency line reads "API {release}" regardless of door — it names the API VERSION that
 * served the sweep, not the executor, and both doors resolve one.
 */
function renderBulkResult(targetId, r, reportUrl, freezeWith, quoteUrl, prefix) {
  const host = $t(targetId);
  if (!host) return;
  const v = bulkVerdict(r);
  const c = r.counts || {};
  const chip = (n, cls, label) =>
    n ? `<span class="bulk-summary-stat ${cls}">${n} ${label}</span>` : "";
  const failures = (r.failures || [])
    .map(
      (f) =>
        `<tr class="bulk-row-fail"><td><code>${esc(f.code)}</code></td>` +
        `<td>${esc(f.verdict)}</td><td>${esc(f.error || "")}</td></tr>`,
    )
    .join("");

  host.innerHTML =
    `<p><span class="${v.cls}">${v.label}</span> ` +
    (v.why ? `<span class="muted">— ${esc(v.why)}</span>` : "") +
    `</p>` +
    `<div class="bulk-summary-stats">` +
    chip(c.attempted, "time", "attempted") +
    chip(c.passed, "pass", "passed") +
    chip(c.failed, "fail", "failed") +
    chip(c.crashed, "error", "crashed") +
    chip(c.refused, "miss", "refused") +
    chip(c.stopped, "skip", "stopped") +
    `</div>` +
    `<div class="bulk-summary-box"><div class="bulk-summary-text">` +
    // `fullWidth` is reported because a later comparison cannot reconstruct it: a hand-picked set is
    // never full width, and a product absent from a SLICE was never asked about rather than gone. A
    // sweep refused before it resolved a book carries none of these facts, so the line is OMITTED then
    // rather than printed full of "?" placeholders. `r.because` below still says what ran.
    (r.currency || r.pricebook || r.release
      ? `${esc(r.currency)} · ${esc(r.pricebook)} · API ${esc(r.release)} · ` +
        `${r.fullWidth ? "full catalog width" : "a slice — not the full catalog"}<br>`
      : "") +
    `<span class="muted">${esc(r.because || "")}</span>` +
    (r.stoppedEarly ? `<br><span class="fail">stopped: ${esc(r.stoppedEarly)}</span>` : "") +
    (freezeWith
      ? `<br><br>Freeze this sweep as a priced etalon:<br><code>${esc(freezeWith)}</code>`
      : "") +
    `</div></div>` +
    (failures
      ? `<table class="bulk-results-table" style="margin-top:12px">` +
        `<tr><th>Code</th><th>Verdict</th><th>Error</th></tr>${failures}</table>`
      : "");
  showRunActions(prefix || (targetId === "bulkResult" ? "bulk" : "uiBulk"), reportUrl || "", quoteUrl || "");
}

/**
 * `renderBulkResult`, plus the ONE extra thing it cannot resolve synchronously: the "Open Salesforce"
 * link, shown only when the sweep produced exactly ONE quote (`r.singleQuoteId` — see `summarise()` in
 * `routes/bulk.ts`, sent for neither door on a wider sweep) and only when cleanup did not just delete
 * it. Same rule the single-run form already applies to its own "Open Salesforce" button.
 */
async function renderBulkResultWithQuoteLink(targetId, r, reportUrl, freezeWith, cleanupCheckboxId, prefix) {
  const cleaned = bulkEl(cleanupCheckboxId) ? bulkEl(cleanupCheckboxId).checked : true;
  let quoteUrl = "";
  if (r && r.singleQuoteId && !cleaned) {
    const inst = await sfInstanceUrl();
    quoteUrl = sfRecordUrl(inst, "Quote", r.singleQuoteId);
  }
  renderBulkResult(targetId, r, reportUrl, freezeWith, quoteUrl, prefix);
}

// ── The priced baseline: compare a sweep with one, save a sweep as a candidate ──
//
// Two optional fields on each Bulk form, read by ONE function so the two doors cannot send different
// requests for the same choice. Empty means "not asked" and is OMITTED — the server refuses a malformed
// label by name, before the first quote, so nothing is checked twice here.
function etalonFields(prefix) {
  const compareWith = ($t(`${prefix}CompareWith`)?.value || "").trim();
  const freezeAs = ($t(`${prefix}FreezeAs`)?.value || "").trim();
  return { ...(compareWith ? { compareWith } : {}), ...(freezeAs ? { freezeAs } : {}) };
}

/**
 * Both "Compare with" selects, from the Baselines tab's own listing — one reader of what is on disk.
 * Each option names the baseline's STATUS: a candidate detects a change in computed prices, an approved
 * one says what they should be, and the two must not read alike. An unreadable file is not offered.
 */
async function populatePricedSelects() {
  let bl;
  try {
    bl = await (await fetch("/api/core/baseline/status")).json();
  } catch {
    return; // the selects keep "Do not compare", which is a real choice rather than a wrong one
  }
  const priced = (bl.baselines || []).filter((b) => b.kind === "priced" && !b.unreadable);
  for (const id of ["bulkCompareWith", "uiBulkCompareWith", "csCompareWith"]) {
    const el = $t(id);
    if (!el) continue;
    const keep = el.value;
    el.innerHTML =
      `<option value="">Do not compare</option>` +
      priced
        .map(
          (b) =>
            `<option value="${esc(b.label)}">${esc(b.label)} · ${esc(String(b.status || "unrecorded").toUpperCase())}` +
            `${b.currency ? ` · ${esc(b.currency)}` : ""}${b.scopeProducts != null ? ` · ${b.scopeProducts} products` : ""}</option>`,
        )
        .join("");
    if ([...el.options].some((o) => o.value === keep)) el.value = keep;
  }
}
window.populatePricedSelects = populatePricedSelects;

const PRICED_VERDICT_CLS = { PASS: "pass", NOT_COMPARABLE: "muted" };

/** Where one product stands, in words: "no finding" is a match ONLY for a product whose prices were compared. */
function pricedProductCell(p) {
  const why = (p.reasons || []).length ? ` — ${esc(p.reasons.join("; "))}` : "";
  if (p.status === "compared") {
    return (p.changed || []).length
      ? `<span class="fail">changed</span> <span class="muted">${esc(p.changed.join(", "))}</span>`
      : `<span class="pass">unchanged</span>`;
  }
  if (p.status === "excluded") return `<span class="muted">not compared — pricing context differs</span>${why}`;
  if (p.status === "unmeasured") return `<span class="fail">not measured</span>${why}`;
  return `<span class="muted">not in this run</span>${why}`;
}

/**
 * The comparison and the save, APPENDED under the sweep's own summary — they are answers about the same
 * run, and a separate panel is how one of them goes unread. Each half says what it is NOT: a match against
 * a candidate is not a statement that the prices are right, and a refused save names its blockers, because
 * "collect finished" next to a baseline that was never written reads as a success.
 */
function renderEtalonOutcome(targetId, compared, froze) {
  const host = $t(targetId);
  if (!host || (!compared && !froze)) return;
  let html = "";
  if (compared && !compared.ok) {
    html += `<p class="fail">✗ not compared with "${esc(compared.baseline)}": ${esc(compared.message || compared.refusal || "")}</p>`;
  } else if (compared) {
    const c = compared.counts || {};
    const status = String(compared.baselineStatus || "unrecorded").toUpperCase();
    html +=
      `<p><b>Compared with "${esc(compared.baseline)}"</b> <span class="muted">(${esc(status)})</span> — ` +
      `<span class="${PRICED_VERDICT_CLS[compared.verdict] || "fail"}">${esc(compared.verdict)}</span> ` +
      `<span class="muted">${c.critical ?? 0} critical · ${c.warning ?? 0} warning · ${c.info ?? 0} info</span>` +
      // The verdict speaks only for the COMPARED products; a PASS over half of them must say so beside it.
      (compared.coverage && compared.coverage.note ? ` · <span class="miss">⚠ ${esc(compared.coverage.note)}</span>` : "") +
      (compared.reportUrl
        ? ` · <a href="${esc(compared.reportUrl)}" target="_blank" rel="noopener">comparison report</a>`
        : "") +
      `</p>` +
      (compared.baselineStatus === "approved"
        ? ""
        : `<p class="muted">A match against a ${esc(status.toLowerCase())} baseline says the computed prices did not change — not that they are right.</p>`) +
      ((compared.marks || []).length
        ? `<p class="muted">Context differs, prices still compared: ${esc(compared.marks.join("; "))}</p>`
        : "") +
      ((compared.products || []).length
        ? `<table class="products-table"><thead><tr><th>Product</th><th>Prices</th></tr></thead><tbody>` +
          compared.products
            .map((p) => `<tr><td><code>${esc(p.code)}</code></td><td>${pricedProductCell(p)}</td></tr>`)
            .join("") +
          `</tbody></table>`
        : "");
  }
  if (froze && froze.frozen) {
    html +=
      `<p><span class="pass">✓ saved as a CANDIDATE</span> "<code>${esc(froze.label)}</code>" — ` +
      `${froze.products} product(s) · ${froze.lines} priced line(s) · build ${esc(froze.build || "unrecorded")}. ` +
      `<span class="muted">It detects a change in computed prices; it does not say they are right.</span></p>`;
  } else if (froze) {
    html +=
      `<p class="fail">✗ the run finished, but "${esc(froze.label)}" was NOT saved: ${esc(froze.message || froze.refusal || "")}</p>` +
      (froze.blockers || []).map((b) => `<span class="fail">⚠</span> ${esc(b)}<br>`).join("");
  }
  host.insertAdjacentHTML("beforeend", `<div class="bulk-summary-box"><div class="bulk-summary-text">${html}</div></div>`);
  // A new candidate is a new choice for the next run's "Compare with".
  if (froze && froze.frozen) void populatePricedSelects();
}

// ── No "past sweeps" list here ──
//
// Past bulk runs are in the HISTORY sub-tab, beside single runs and catalog regressions, and the
// `/api/core/bulk/sweeps` endpoint that fed a local list is gone with it: `/api/history` already
// answers "what has run on this org", and two listings of one directory drift apart.

// ── Init ──────────────────────────────────────────────────
/** The cap and the ceiling a sweep's width is held to, from the server that enforces them. */
async function loadBulkCaps() {
  try {
    const ops = await (await fetch("/api/operations")).json();
    if (ops.caps && ops.caps.data) _bulkCaps.data = ops.caps.data;
    if (ops.secondsPerBatch) _bulkCaps.secondsPerBatch = ops.secondsPerBatch;
    if (ops.browserParallelMax) _bulkCaps.browserMax = ops.browserParallelMax;
  } catch {
    /* defaults stand */
  }
}


/**
 * The four buttons above a picker — "Select all shown", "Clear", "Group ticked → one quote", "Ungroup all" —
 * found by the form's prefix (`btn<Prefix>All`, `…None`, `…GroupTicked`, `…UngroupAll`) and wired to the
 * shared acts on `st`. A button the form does not have is skipped.
 */
function wirePickerButtons(prefix, st, rerender) {
  const cap = capPrefix(prefix);
  const on = (name, act) => {
    const el = $t("btn" + cap + name);
    if (el)
      el.onclick = () => {
        act(st);
        rerender();
      };
  };
  on("All", pickerTickShown);
  on("None", pickerClear);
  on("GroupTicked", pickerGroupTicked);
  on("UngroupAll", (s) => s.groups.clear());
}


/**
 * Partition the ticked rows into the QUOTES this run will actually create — one unit per quote.
 *
 * A row with no group entry is its own unit (today's one-product-one-quote shape, unchanged). Rows
 * sharing the same trimmed group name become ONE unit with several products — which is what makes a
 * bulk run able to produce several DIFFERENT multi-line quotes at once, not just one combined quote or
 * none: as many units as there are distinct group names, plus one per ungrouped row.
 *
 * Order is preserved for ungrouped rows and groups are appended in the order their name was FIRST
 * seen — deterministic, so the same picks always run in the same order and a report is reproducible.
 */
// Shared by every picker — `groups` is passed in rather than read from a module-level variable so this
// stays the single definition instead of one copy per form.
function buildBulkUnits(sel, groups) {
  const units = [];
  const byGroup = new Map(); // group name -> unit (object), so later rows append into the same one
  for (const row of sel) {
    const g = groups.get(row.pbe.pbeId);
    if (!g) {
      units.push({ group: null, rows: [row] });
      continue;
    }
    let unit = byGroup.get(g);
    if (!unit) {
      unit = { group: g, rows: [] };
      byGroup.set(g, unit);
      units.push(unit);
    }
    unit.rows.push(row);
  }
  return units;
}


