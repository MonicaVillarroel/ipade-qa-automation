// The shared run, picker, History and Reference functions of the tool dashboard. The run form is Catalog &
// Scenarios (app-catalog.js); the Reference area there renders the discovered catalog through the functions below.

const $t = (id) => document.getElementById(id);

// Consume an SSE stream from a fetch() POST response. It moved here with the removal of app-core.js (the
// Products & Baselines tab's state machine, 2026-12-04).
//
// It does NOT check the status — the caller must, before handing the response here. The claim that it
// did sat on this line while the body was read unconditionally, which is how a JSON error response
// came to be consumed as an empty stream and reported as a clean run.
async function streamSSE(resp, onEvent) {
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const line = chunk.split("\n").find((l) => l.startsWith("data:"));
      if (line) {
        try {
          onEvent(JSON.parse(line.slice(5).trim()));
        } catch {
          /* skip */
        }
      }
    }
  }
}

// Minimal SSE-over-POST reader (server uses `data: {...}\n\n` frames).
async function ssePost(url, body, onEvent) {
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const ct = resp.headers.get("content-type") || "";
  if (!resp.ok && ct.includes("json")) {
    const j = await resp.json().catch(() => ({}));
    onEvent({ type: "error", message: j.error || `HTTP ${resp.status}` });
    return;
  }
  // One frame reader for the whole page: `streamSSE` above. Two copies of a parser drift.
  await streamSSE(resp, onEvent);
}

/**
 * What the run's CLEANUP did, in one line — read from the run's own `cleanup` status, never assumed. The
 * page used to say "anything created was cleaned up" for every stopped run, and nothing at all on a UI run
 * whose trail stayed open: both doors now say what the ledger says.
 */
function cleanupNote(r) {
  const c = r.cleanup || (r.trailOpen ? { status: "incomplete" } : r.retained ? { status: "retained" } : null);
  if (!c) return "";
  if (c.status === "incomplete")
    return (
      `<p class="fail">Cleanup did not finish — records may remain in the org${c.openLines ? ` (${c.openLines} recorded)` : ""}. ` +
      `They are recorded by Id: <code>npm run cleanup -- &lt;org.json&gt; --run ${esc(r.runId || "")}</code>` +
      `${c.error ? `<br><span class="muted">${esc(c.error)}</span>` : ""}</p>`
    );
  if (c.status === "retained") return `<p class="muted">Cleanup was skipped: the records were left in the org on purpose.</p>`;
  return `<p class="muted">Cleanup: everything this run created was deleted.</p>`;
}

// Both quote characters too, not only `&<>`: this is used inside quoted ATTRIBUTES (`value="…"`,
// `title="…"`), where a `"` in the value ends the attribute and whatever follows becomes markup. The
// History note was the first place operator free text round-tripped through here into an attribute, and a
// note of `" onfocus="…` rendered as a live handler. Escaping quotes costs nothing in text nodes.
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

// ══ What the run form (Catalog & Scenarios, app-catalog.js) is fed from ══
// One catalog fetch and one filter fetch, kept for the page's life.
let _productsCache = null;
let _filtersCache = null;

// ══ Locations ════════════════════════════════════════════════════════════
//
// This control replaced a free-text "Billing address" field, and the field was DEAD: it was
// collected by `readTestForm` and posted, and NOTHING in the flow read it — grep for an address
// across the runtime steps and the CLI comes back empty. The addresses that do work are SITE
// addresses on the recipients the locations step creates, and those come from the engagement's
// CSV fixtures. A control that looks like it configures something and configures nothing is worse
// than an absent one, because it invites a bug report about the wrong thing.
//
// What the fixtures actually are, measured: four INDEPENDENT sets (3 / 10 / 50 / 100 sites) whose
// union is 160 distinct addresses — the sets are not subsets of one another, only 3 addresses
// appear in more than one file. 160 in a dropdown is unusable, which is why the wire carries the
// whole pool and this view renders a short sample.
//
// ── The selection is DETERMINISTIC, and that is the second design ──
//
// The first version offered a random draw. It works, but it costs something a regression tool
// cannot afford: a run whose addresses were picked randomly and not recorded cannot be reproduced,
// so the draw has to be pinned and displayed, and one commit later it turned out it was NOT — the
// hint named one draw and the run body built another. The owner asked for the randomness to go, and
// removing it removes the failure mode instead of managing it: N sites means the first N of the
// pool, the same ones on every launch, so two runs are comparable and the report alone is enough to
// reproduce one.
//
// What survives from that episode is the shape: resolve once on a user change, STORE it, and let
// the run body read the stored rows. The server is never asked to choose.
const SAMPLE_SIZE = 10;
let _locationsCache = null;

// The RESOLVED choice per form. It is no longer load-bearing — selection is deterministic now, so
// resolving twice gives the same rows — but it is kept, and the history is the reason:
//
// an earlier version drew sites at RANDOM, and `readTestForm` called the resolver to build the run
// body. The resolver re-drew, so the hint named draw A while the org received draw B. The comment
// beside it asserted "random is shown, never merely performed" and the code two functions away
// contradicted it. The randomness is gone (the owner asked for it to go, and determinism is what a
// regression tool wants anyway), which removes the failure mode rather than managing it.
//
// Storing the resolved rows keeps the shape that cannot regress into that: the run sends what the
// form displayed, by construction, whatever the selection rule becomes later.
const _resolvedLocations = { cs: {} };

/**
 * The engagement's scenarios, for the Scenario select.
 *
 * That select was static markup with ONE hardcoded name inherited from the harvested UI — a name
 * this engagement does not have — so every browser run would have been refused for naming a
 * scenario that does not exist. The list now comes from the server, which is the only thing that
 * knows what was loaded.
 */
let _scenariosCache = null;

async function fetchScenarios() {
  if (_scenariosCache) return _scenariosCache;
  try {
    const r = await fetch("/api/core/scenarios");
    _scenariosCache = r.ok ? await r.json() : { scenarios: [] };
  } catch {
    _scenariosCache = { scenarios: [] };
  }
  return _scenariosCache;
}

async function fetchLocations() {
  if (_locationsCache) return _locationsCache;
  try {
    const r = await fetch("/api/core/locations");
    _locationsCache = r.ok ? await r.json() : { sets: [], pool: [] };
  } catch {
    _locationsCache = { sets: [], pool: [] };
  }
  return _locationsCache;
}

/** One line per DATA-LAYOUT §4 column names — the platform's own, so this stays client-agnostic. */
const addressLine = (a) =>
  [a.ServiceStreet, a.ServiceCity, a.ServiceState, a.ServicePostalCode, a.ServiceCountry]
    .map((v) => (v ?? "").trim())
    .filter(Boolean)
    .join(", ");

const siteLabel = (a) => (a.Name || "").trim() || addressLine(a);

// ── Two controls, because "how many" and "which" are different questions ──
//
// The first version put both in one list — set sizes, random draws and named sites under three
// optgroups — and it read as clutter in the address list, which it was. Splitting them also
// removed the fixture FILES as a visible choice, and nothing was lost by that: the pool IS the
// union of the fixtures, so an address drawn from it keeps the property the fixtures exist for —
// every one of them is present in the org's address-match metadata, so step 4 validates without a
// live geocoding callout. One code path (draw N from the pool) instead of two.
//
// The counts are NOT the fixture sizes. `1` has no fixture, and it is the useful one for a quick
// run; the rest mirror the sizes the engagement supplies so a UI run stays comparable with a CLI
// scenario.
// ZERO is a real choice, not the absence of one: locations are OPTIONAL in this flow, and a quote
// priced with no site is a supported path the business uses. It is also the DEFAULT now (owner,
// 2026-07-30) — the cheapest honest run, and the one where the quote's own address is the address
// that matters.
const SITE_COUNTS = [0, 1, 3, 10, 50, 100];

function populateSiteCountSelect(el, data) {
  if (!el) return;
  const pool = (data.pool || []).length;
  el.innerHTML = SITE_COUNTS.filter((n) => n <= Math.max(pool, 1))
    .map((n) =>
      n === 0
        ? // Named, not "0 sites": the run is not a smaller version of the others, it is the path
          // where the line belongs to the quote instead of to a recipient.
          `<option value="0">0 — no locations</option>`
        : // A count big enough to be slow says so: recipients are created one request each and
          // paced, so 50 sites is minutes of deliberate sleeping until a composite path exists.
          `<option value="${n}">${n} site${n === 1 ? "" : "s"}${n >= 50 ? " · slow" : ""}</option>`,
    )
    .join("");
  // NONE by default (owner, 2026-07-30). It was 3, then 1, and the argument that moved it to 0 is the
  // same one each time, followed one step further: a default is what runs when nobody thought about
  // it, so it should be the cheapest honest run. With no locations the quote is bound to its own
  // address — the control below — and nothing is created that has to be cleaned up.
  el.value = "0";
}

function populateLocationSelect(el, data) {
  if (!el) return;
  const pool = data.pool || [];
  const parts = [];
  if (pool.length) {
    // The default: take as many as the count asks for, from the top of the pool. DETERMINISTIC on
    // purpose — an earlier version drew at random, and a random draw has to be pinned and displayed
    // or a failing run cannot be reproduced. Removing the randomness removes that whole problem
    // instead of managing it: the same count yields the same sites on every launch, which is what a
    // regression tool wants anyway.
    // Just "Automatic". The pool size used to be spelled out here and it was noise in a control
    // whose whole job is to be the option you do not have to think about — the count field beside
    // it already says how many, and the hint below states which sites were taken.
    parts.push(`<option value="">Automatic</option>`);
    // A SAMPLE, not the pool: the point of this control is that 160 options is not a choice.
    parts.push(`<optgroup label="Or one specific site (${Math.min(SAMPLE_SIZE, pool.length)} of ${pool.length})">`);
    pool.slice(0, SAMPLE_SIZE).forEach((a, i) => {
      parts.push(`<option value="one:${i}">${esc(siteLabel(a))} — ${esc(addressLine(a))}</option>`);
    });
    parts.push(`</optgroup>`);
  }
  parts.push(`<option value="custom">✏️ Enter my own address…</option>`);
  if (!pool.length) parts.unshift(`<option value="">no fixtures in this engagement</option>`);
  el.innerHTML = parts.join("");
}

/**
 * Resolve the two controls into the site rows a run needs, make the result VISIBLE, and STORE it.
 *
 * Called on a user change; `readTestForm` reads the stored result rather than resolving again.
 *
 * Always returns explicit rows — never a fixture path, and the server is never asked to choose.
 *
 * One rule needs stating rather than hiding: a SPECIFIC address and a count are contradictory.
 * Picking one named site, or typing an address, means exactly one site, so the count select is
 * disabled with the reason on it instead of being silently ignored — a control that is read in
 * one mode and quietly dropped in another is how someone comes to believe they ran 50 sites.
 */
/**
 * Does the CHOSEN scenario run the locations step at all?
 *
 * The owner's rule is that locations must be available to every scenario — and the honest reading of
 * that includes saying when they are not. `create-quote` is steps 1 and 2, so step 3 never runs and
 * any site rows sent with it would be silently ignored. Rather than let the controls imply otherwise,
 * they are disabled with the reason on them. This is the same rule applied to the count select when a
 * specific address is picked, and the same defect avoided as the dead "Billing address" field.
 */
function scenarioRunsLocations(prefix) {
  const name = $t(prefix + "Scenario")?.value || "";
  const sc = (_scenariosCache?.scenarios || []).find((s) => s.name === name);
  // No step list means "every step", which includes 3. An unknown scenario is treated as running it:
  // guessing "no" would hide a control the run would actually have honoured.
  if (!sc || !sc.steps?.length) return true;
  return sc.steps.includes("3");
}

/**
 * Show or hide a whole field block. Used for the location controls, and the reason it HIDES rather
 * than greys out is a report from the owner: with the count at 0 the two address pickers sat three
 * rows apart, both reading "Automatic", both drawing from the same pool — and the second one read as
 * a DUPLICATE of the first. A disabled control that looks like the live one above it is worse than an
 * absent one, because the reader has to work out which of the two is the real one.
 *
 * What is NOT lost by hiding: the scenario line above already says what the run does ("…priced
 * recurring line, no sites"), so the explanation stays on screen.
 */
function showField(id, on) {
  const el = $t(id);
  if (el) el.classList.toggle("hidden", !on);
}

function resolveLocations(prefix, data) {
  if (!scenarioRunsLocations(prefix)) {
    // No locations step in this scenario: BOTH controls go away. Greying them left a dead address
    // picker beside the live Quote address one.
    showField(prefix + "CountField", false);
    showField(prefix + "LocField", false);
    // Nothing is sent, rather than rows the run would drop on the floor.
    _resolvedLocations[prefix] = {};
    return {};
  }
  showField(prefix + "CountField", true);
  for (const id of ["SiteCount", "Locations", "Address"]) {
    const el = $t(prefix + id);
    if (el) {
      el.disabled = false;
      el.title = "";
    }
  }
  const resolved = resolveLocationsFresh(prefix, data);
  // "Which addresses" is only a question once there is at least one site to pick. At zero it is the
  // control that looked like a duplicate, so it appears with the sites and not before.
  showField(prefix + "LocField", (resolved.sites?.length ?? 0) > 0);
  _resolvedLocations[prefix] = resolved;
  return resolved;
}

function resolveLocationsFresh(prefix, data) {
  const sel = $t(prefix + "Locations");
  const countEl = $t(prefix + "SiteCount");
  const input = $t(prefix + "Address");
  const hint = $t(prefix + "LocHint");
  const pool = (data && data.pool) || [];
  const v = sel ? sel.value : "";

  const show = (text) => {
    if (hint) hint.textContent = text;
  };
  const setCustomVisible = (on) => input && input.classList.toggle("hidden", !on);
  const setCountUsable = (on, whyNot) => {
    if (!countEl) return;
    countEl.disabled = !on;
    countEl.title = on ? "" : whyNot || "";
  };

  if (v === "") {
    setCustomVisible(false);
    setCountUsable(true);
    // As many as the count asks for, from the top of the pool. No shuffle: the same count gives the
    // same sites every time, so two runs are comparable and a failure is reproducible from the
    // report alone.
    // `Number(v) || 1` was here, and it turned the new "0" into ONE site — a default of "no
    // locations" that quietly created a recipient. Zero is a value, so only a non-numeric reading
    // falls back.
    const raw = Number(countEl?.value);
    const want = Math.min(Number.isFinite(raw) ? raw : 1, pool.length);
    if (want === 0) {
      show("no locations — the quote is bound to the Quote address above");
      // `sites: []` and NO `sites` key are different requests, and this is the one place the
      // difference is load-bearing: an absent key means "the scenario decides", so on a scenario
      // that names a fixture it produced THREE sites while this control read "0 — no locations".
      // Measured 2026-07-30. An explicit empty array is what makes zero mean zero.
      return { sites: [] };
    }
    const taken = pool.slice(0, want);
    // Named, but not all of them: a hundred site labels is not a hint. The full list travels in the
    // payload and lands in the report, which is where reproducing a failure starts.
    const shown = taken.slice(0, 3).map(siteLabel).join(" · ");
    const rest = taken.length > 3 ? ` … and ${taken.length - 3} more` : "";
    show(taken.length ? `${taken.length} site(s): ${shown}${rest}` : "no fixture sites available");
    // An empty POOL is a different thing from a chosen zero: there is nothing to offer, so the
    // scenario's own fixture should still decide. That is the case this omits the key for.
    return taken.length ? { sites: taken } : {};
  }

  if (v.startsWith("one:")) {
    setCustomVisible(false);
    setCountUsable(false, "a specific site is one site");
    const a = pool[Number(v.slice(4))];
    show(a ? `1 site — ${addressLine(a)}` : "that site is no longer in the pool");
    return a ? { sites: [a] } : {};
  }

  if (v === "custom") {
    setCustomVisible(true);
    setCountUsable(false, "a typed address is one site");
    const typed = (input && input.value.trim()) || "";
    if (!typed) {
      show("type an address — Street, City, ST, ZIP, Country");
      return {};
    }
    // Parsed on the COMMAS the placeholder asks for. A typed address that cannot be split into the
    // platform's fields is refused rather than sent as a single street line, which is how a site
    // lands with no city and then validates against nothing.
    const p = typed.split(",").map((s) => s.trim());
    if (p.length < 4) {
      show("need at least Street, City, ST, ZIP");
      return {};
    }
    show("1 site, as typed");
    return {
      sites: [
        {
          Name: p[0],
          ServiceStreet: p[0],
          ServiceCity: p[1],
          ServiceState: p[2],
          ServicePostalCode: p[3],
          ServiceCountry: p[4] || "US",
        },
      ],
    };
  }

  setCustomVisible(false);
  setCountUsable(true);
  show("site addresses this run creates recipients for");
  return {};
}


// ══ Manual attribute selection — default vs. manual, per product ══════════
//
// ONE toggle per prefix ("Use tool defaults" / "Choose manually") governs every product currently
// chosen on that form — whichever the single select or the multi picker above currently holds. Ticking
// an individual ATTRIBUTE inside the manual panel is what actually overrides it; an attribute left
// unticked stays on the tool's own resolution, so switching to "manual" and touching nothing changes
// nothing. Fetched LAZILY per product code, only once manual mode is actually on — the common
// "use defaults" path never pays for a picklist nobody is going to see.
//
// The UI door applies a ticked value through the SAME Configure-panel mechanism it already uses for
// the tool's own default resolution (`steps/ui/products.ts`) — this panel only decides which value
// reaches that step. The API door has no equivalent write path today (only the UI door's Configure
// panel sets an attribute at all), so a manual pick sent through it is recorded in the run's own log,
// never silently implied to have landed on the record — see `quote-run.ts`'s own note on this.

const _productAttrsCache = new Map(); // productCode -> Promise<{attributes, because}>

function fetchProductAttributes(code) {
  if (!_productAttrsCache.has(code)) {
    _productAttrsCache.set(
      code,
      fetch(`/api/core/product-attributes?code=${encodeURIComponent(code)}`)
        .then((r) => (r.ok ? r.json() : { attributes: [] }))
        .catch(() => ({ attributes: [] })),
    );
  }
  return _productAttrsCache.get(code);
}

// prefix -> productCode -> Map<attrCode, value> — only attributes actually ticked survive here.
const _attrPicks = new Map();
function attrPicksFor(prefix) {
  let m = _attrPicks.get(prefix);
  if (!m) {
    m = new Map();
    _attrPicks.set(prefix, m);
  }
  return m;
}

function attributeModeIsManual(prefix) {
  const el = document.querySelector(`input[name="${prefix}AttrMode"]:checked`);
  return el ? el.value === "manual" : false;
}

/** Product codes currently chosen on this form — the single select's pick, or every multi-picker tick. */
// A form whose products are not a select or the multi picker (Catalog & Scenarios) says which are chosen here.
const _chosenCodesOf = {};

function currentlyChosenCodes(prefix) {
  return _chosenCodesOf[prefix] ? _chosenCodesOf[prefix]() : [];
}

/**
 * The rows for ONE product's attributes — shared by the single-run panel below AND by the Bulk
 * pickers' per-row "Attributes" expansion in `app-bulk.js`, so the checkbox-plus-control shape is one
 * definition rather than three copies that drift on which attribute stays locked.
 */
function attributeRowsHtml(code, attrs, picked) {
  if (!attrs.length) {
    return `<div class="attr-product" style="padding:8px 10px"><span class="muted">no configurable attributes on this product</span></div>`;
  }
  return attrs
    .map((a) => {
      const checked = picked.has(a.code);
      const val = checked ? picked.get(a.code) : a.defaultValue ? a.defaultValue.stored : "";
      let control;
      if (a.readOnly) {
        control = `<span class="muted">${esc(a.defaultValue ? a.defaultValue.shown : "—")} · read-only on the org</span>`;
      } else if (a.options && a.options.length) {
        control =
          `<select data-code="${esc(code)}" data-attr="${esc(a.code)}"${checked ? "" : " disabled"}>` +
          a.options
            .map(
              (o) =>
                `<option value="${esc(o.stored)}"${o.stored === val ? " selected" : ""}>${esc(o.shown)}</option>`,
            )
            .join("") +
          `</select>`;
      } else {
        control =
          `<input type="text" data-code="${esc(code)}" data-attr="${esc(a.code)}" ` +
          `value="${esc(val)}"${checked ? "" : " disabled"} />`;
      }
      return (
        `<label class="bulk-pick-row">` +
        `<input type="checkbox" class="attr-tick" data-code="${esc(code)}" data-attr="${esc(a.code)}"` +
        `${checked ? " checked" : ""}${a.readOnly ? " disabled" : ""} />` +
        `<span class="nm">${esc(a.label)}</span>` +
        `<span class="sm">${a.required ? "required" : "optional"}</span>` +
        control +
        `</label>`
      );
    })
    .join("");
}

/**
 * Wire the tick-to-override behaviour inside `host` (any container `attributeRowsHtml` was rendered
 * into) against `picks` — a `Map<productCode, Map<attrCode, value>>`. Ticking an attribute enables its
 * control and starts tracking the pick; unticking drops it back to the tool's own choice. The control
 * stays visible either way (so a value is not lost if re-ticked) but disabled controls are what
 * `collectAttributeValues`/the bulk pickers' own collectors skip.
 */
function wireAttributeControls(host, picks) {
  host.querySelectorAll("input.attr-tick").forEach((cb) => {
    cb.onchange = () => {
      const code = cb.dataset.code;
      const attrCode = cb.dataset.attr;
      const ctrl = [...host.querySelectorAll(`[data-code="${cssEsc(code)}"][data-attr="${cssEsc(attrCode)}"]`)].find(
        (el) => el !== cb,
      );
      const m = picks.get(code) || new Map();
      picks.set(code, m);
      if (cb.checked) {
        if (ctrl) ctrl.disabled = false;
        m.set(attrCode, ctrl ? ctrl.value : "");
      } else {
        if (ctrl) ctrl.disabled = true;
        m.delete(attrCode);
      }
    };
  });
  host.querySelectorAll("select[data-attr], input[type=text][data-attr]").forEach((ctrl) => {
    ctrl.addEventListener(ctrl.tagName === "SELECT" ? "change" : "input", () => {
      const m = picks.get(ctrl.dataset.code);
      if (m && m.has(ctrl.dataset.attr)) m.set(ctrl.dataset.attr, ctrl.value);
    });
  });
}

async function renderAttributePanel(prefix) {
  const host = $t(prefix + "AttributesPanel");
  if (!host) return;
  const manual = attributeModeIsManual(prefix);
  showField(prefix + "AttributesPanel", manual);
  if (!manual) return;

  const codes = currentlyChosenCodes(prefix);
  if (!codes.length) {
    host.innerHTML = `<div class="muted" style="padding:10px">Pick a product first</div>`;
    return;
  }
  host.innerHTML = `<div class="muted" style="padding:10px">Loading attributes…</div>`;
  const picks = attrPicksFor(prefix);
  const perProduct = await Promise.all(
    codes.map(async (code) => ({ code, data: await fetchProductAttributes(code) })),
  );
  // The mode or the selection may have changed while the fetch was in flight — a stale response must
  // not overwrite a panel that no longer describes what is picked.
  if (!attributeModeIsManual(prefix) || host !== $t(prefix + "AttributesPanel")) return;

  host.innerHTML = perProduct
    .map(({ code, data }) => {
      const attrs = (data && data.attributes) || [];
      const picked = picks.get(code) || new Map();
      return (
        `<div class="attr-product"><b style="padding-left:10px">${esc(code)}</b>` +
        attributeRowsHtml(code, attrs, picked) +
        `</div>`
      );
    })
    .join("");
  wireAttributeControls(host, picks);
}

// `querySelector` needs the same escaping `CSS.escape` provides; a product code or attribute code
// with a character `querySelector` would otherwise misparse (rare, but a code is an org fact this
// tool does not control the shape of) is escaped rather than assumed safe.
function cssEsc(s) {
  return window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/["\\]/g, "\\$&");
}


function wireAttributePicker(prefix) {
  document.querySelectorAll(`input[name="${prefix}AttrMode"]`).forEach((r) => {
    r.addEventListener("change", () => renderAttributePanel(prefix));
  });
}

// ══ The QUOTE's address ══════════════════════════════════════════════════
//
// A different fact from the site addresses above, and keeping them as two controls is deliberate.
// The site addresses say WHERE SERVICE IS DELIVERED (one recipient each); this one says which postal
// address the QUOTE itself belongs to. A run can have both, either, or neither.
//
// The alternative considered and rejected: one address control whose meaning changed with the
// location count. That is the same defect this form has already shipped twice — a control that reads
// as configuring one thing and configures another depending on a second control. Two controls, each
// meaning exactly one thing.
//
// Where it lands in the org: on the ACCOUNT. Measured on this org — of every quote carrying a billing
// address, 6 of 6 matched its Account's, field for field. The run reads the quote back afterwards and
// reports whether the platform copied it or the tool had to.
const _resolvedQuoteAddr = { cs: {} };

function populateQuoteAddrSelect(el, data) {
  if (!el) return;
  const pool = data.pool || [];
  const parts = [];
  if (pool.length) {
    // Automatic = the FIRST row of the pool, which is exactly what a scenario's `addressFrom`
    // resolves to on the CLI. The two entry points bind the same address by construction rather
    // than by coincidence.
    parts.push(`<option value="">Automatic — first from the pool</option>`);
    parts.push(`<optgroup label="Or a specific address (${Math.min(SAMPLE_SIZE, pool.length)} of ${pool.length})">`);
    pool.slice(0, SAMPLE_SIZE).forEach((a, i) => {
      parts.push(`<option value="one:${i}">${esc(siteLabel(a))} — ${esc(addressLine(a))}</option>`);
    });
    parts.push(`</optgroup>`);
  }
  parts.push(`<option value="custom">✏️ Enter my own address…</option>`);
  // "None" is a real choice and it is offered LAST: the flow does not require an address, and a run
  // that binds none is valid. The report says "none — this run bound no address" rather than leaving
  // a blank that reads like a bug.
  parts.push(`<option value="none">None — leave the quote unbound</option>`);
  if (!pool.length) parts.unshift(`<option value="">no fixtures in this engagement</option>`);
  el.innerHTML = parts.join("");
}

/** Resolve the quote-address control, SHOW what it resolved to, and store it for the run body. */
function resolveQuoteAddr(prefix, data) {
  const sel = $t(prefix + "QuoteAddr");
  const input = $t(prefix + "QuoteAddrCustom");
  const hint = $t(prefix + "QuoteAddrHint");
  const pool = (data && data.pool) || [];
  const v = sel ? sel.value : "";
  const show = (t) => { if (hint) hint.textContent = t; };
  const setCustomVisible = (on) => input && input.classList.toggle("hidden", !on);

  if (v === "none") {
    setCustomVisible(false);
    show("no address — the quote will not be bound to one");
    _resolvedQuoteAddr[prefix] = {};
    return;
  }
  if (v === "custom") {
    setCustomVisible(true);
    const typed = (input && input.value.trim()) || "";
    if (!typed) {
      show("type an address — Street, City, ST, ZIP, Country");
      _resolvedQuoteAddr[prefix] = {};
      return;
    }
    // Same comma parse and same refusal as the site input: an address that cannot be split into the
    // platform's fields is not sent as one street line, which is how a record lands with no city.
    const q = typed.split(",").map((x) => x.trim());
    if (q.length < 4) {
      show("need at least Street, City, ST, ZIP");
      _resolvedQuoteAddr[prefix] = {};
      return;
    }
    show("as typed");
    _resolvedQuoteAddr[prefix] = {
      quoteAddress: {
        ServiceStreet: q[0],
        ServiceCity: q[1],
        ServiceState: q[2],
        ServicePostalCode: q[3],
        ServiceCountry: q[4] || "US",
      },
    };
    return;
  }
  setCustomVisible(false);
  const a = v.startsWith("one:") ? pool[Number(v.slice(4))] : pool[0];
  if (!a) {
    show("no fixture addresses available");
    _resolvedQuoteAddr[prefix] = {};
    return;
  }
  show(addressLine(a));
  _resolvedQuoteAddr[prefix] = { quoteAddress: a };
}

async function fetchTestProducts() {
  if (_productsCache) return _productsCache;
  const resp = await fetch("/api/core/products");
  if (!resp.ok) throw new Error("Run discovery first: Discover on the catalog line of Catalog & Scenarios.");
  _productsCache = await resp.json();
  return _productsCache;
}

// Catalogs (the OOTB Browse-Catalogs hierarchy) + price books — the two narrowing
// controls the forms offer. Tolerant: an older profile without catalogs.json just
// yields an empty catalog list and the filter falls back to "All catalogs".
async function fetchTestFilters() {
  if (_filtersCache) return _filtersCache;
  try {
    const resp = await fetch("/api/core/filters");
    _filtersCache = resp.ok
      ? await resp.json()
      : { catalogs: [], pricebooks: [] };
  } catch {
    _filtersCache = { catalogs: [], pricebooks: [] };
  }
  return _filtersCache;
}

const productLabel = (p) =>
  `${p.code} — ${p.name}${p.sellingModelType ? ` · ${p.sellingModelType}` : ""}`;

// Populate the Product <select> with rows matching {catalog, pricebook, text},
// keeping the current selection if it survives. Narrowing mirrors how a rep
// actually shops in the OOTB flow: pick a CATALOG (Browse Catalogs), pick the
// PRICE BOOK that prices it, then free-text on code/name. Selling model was
// dropped as a filter — it is shown on the row instead.
// The emitted option value is the PBE **of the selected price book**, so the run
// prices through the book the user chose (each book has its own PBE + price).
// A product can have SEVERAL PBEs in the SAME book, and on the org this was measured against that
// is the rule rather than the exception: HALF of the product+book combinations carry more than one
// ACTIVE entry, in two different currencies. So the tie-break decides which price the test runs
// against, and the spread between the two is large enough to change every downstream assertion.
//
// This function used to break the tie on `p.pricebookEntryId`, described in a comment as "the
// discovered default … the one the frozen baseline was captured against". That field is **not on
// the products payload and never was** — the products axis carries no default-entry field at all —
// so the lookup was always `undefined` and every call fell through to `inBook[0]`, i.e. to SOQL row
// order, which is not guaranteed. A protection asserted in a comment and absent from the data is
// worse than no protection: it stops anyone from looking.
//
// The tie-break is now READ from the row and stated in order, so the same capture always yields the
// same choice:
//   1. the entry whose currency matches the product's own `CurrencyIsoCode`
//   2. among those, an entry WITH a selling model — the run's own selection never offers one without, and
//      measured on a real org, most products also carried a legacy entry priced 0 with no model, in the
//      same book and currency, which row order put first
//   3. failing that, the standard book's entry
//   4. failing that, the lowest `pbeId` — arbitrary, but STABLE across captures, which row order is not
// Whatever wins, the option label carries the currency and price, so the user always sees which
// entry they are about to price through.
function pickPbe(candidates, productCurrency) {
  if (!candidates.length) return null;
  const byCurrency =
    productCurrency && candidates.filter((x) => x.currency === productCurrency);
  const inCurrency = byCurrency && byCurrency.length ? byCurrency : candidates;
  const sold = inCurrency.filter((x) => x.sellingModelType);
  const pool = sold.length ? sold : inCurrency;
  return (
    pool.find((x) => x.isStandard) ||
    pool.slice().sort((a, b) => String(a.pbeId).localeCompare(String(b.pbeId)))[0]
  );
}

// `=== false` for isActive, same tolerance as the product-level check: an older capture without
// the field reads `undefined`, which is a gap in what was captured, not a statement that the entry
// is inactive. `unitPrice == null` is dropped outright — an entry with no price is not one a run can
// price a quote through, whatever its IsActive flag says.
//
// `opts` narrows further, for the Catalog & Scenarios picker; without it nothing changes for the old forms:
//   currency      only entries in this currency
//   sellingModel  only entries with this selling model
//   dropUnsold    no entry priced 0 with no selling model — a legacy entry no run sells through
function validPbes(p, opts) {
  const o = opts || {};
  return (p.pbes || []).filter(
    (x) =>
      x.isActive !== false &&
      x.unitPrice != null &&
      !(o.dropUnsold && !x.sellingModelType && Number(x.unitPrice) === 0) &&
      (!o.currency || x.currency === o.currency) &&
      (!o.sellingModel || x.sellingModelType === o.sellingModel),
  );
}

function pbeForBook(p, pricebookId, opts) {
  const list = validPbes(p, opts);
  if (!list.length) return null;
  if (pricebookId) {
    const inBook = list.filter((x) => x.pricebookId === pricebookId);
    if (!inBook.length) return null; // not priced in this book → hide the product
    return pickPbe(inBook, p.currencyIsoCode);
  }
  return pickPbe(list, p.currencyIsoCode);
}

/**
 * Which products a {catalog, pricebook, text} choice leaves, each with its resolved entry.
 *
 * Extracted so the Single form's <select> and the Bulk form's checkbox list narrow IDENTICALLY.
 * Two copies of this rule would let one form offer a product the other hides — and the subtle half
 * is `pbeForBook`, which resolves WHICH of a product's entries applies (this org prices the same
 * product in two currencies inside one book).
 */
//
// The Catalog & Scenarios picker adds quick filters through the same `opts` (absent → no effect):
//   category      a category code the product sits in
//   shape         "bundle" (has component rows) or "flat" (has none)
//   disqualified  "yes" or "no" — a product disqualification in force today
//   extra         {field: value} over the engagement's own fields; PICKER_NONE matches an empty value
//   currency, sellingModel, dropUnsold — the entry rules of `validPbes`
const PICKER_NONE = "∅";

function matchingProductRows(products, opts) {
  const o = opts || {};
  const catalogId = o.catalog || "";
  const pricebookId = o.pricebook || "";
  const text = (o.text || "").trim().toLowerCase();
  const entryOpts = { currency: o.currency || "", sellingModel: o.sellingModel || "", dropUnsold: !!o.dropUnsold };
  const extra = Object.entries(o.extra || {}).filter(([, v]) => v !== "" && v != null);
  const rows = [];
  (products || []).forEach((p) => {
    // `=== false` rather than `!p.isActive`: an older capture without the field reads `undefined`,
    // and that is a gap in what was captured, not a statement that the product is inactive.
    if (p.isActive === false) return;
    if (catalogId && !(p.catalogIds || []).includes(catalogId)) return;
    if (text && !`${p.code} ${p.name}`.toLowerCase().includes(text)) return;
    if (o.category && !(p.categories || []).some((c) => c.code === o.category)) return;
    if (o.shape === "bundle" && !(p.componentCount > 0)) return;
    if (o.shape === "flat" && p.componentCount > 0) return;
    if (o.disqualified === "yes" && !p.disqualified) return;
    if (o.disqualified === "no" && p.disqualified) return;
    for (const [field, want] of extra) {
      const v = p.extra ? p.extra[field] : null;
      const have = v == null || v === "" ? PICKER_NONE : String(v);
      if (have !== want) return;
    }
    const pbe = pbeForBook(p, pricebookId, entryOpts);
    if (!pbe) return; // product isn't priced in the selected book — hide it
    rows.push({ p, pbe });
  });
  return rows;
}

/**
 * Which price books actually price a product IN THE SELECTED CATALOG — derived from the same
 * `products` list the picker itself narrows by, so the Price book dropdown and the product filter
 * can never name the catalog's books differently. No catalog selected → every book that prices
 * something (the caller's unfiltered list) is offered, same as before this narrowing existed.
 */
function pricebooksForCatalog(products, pricebooks, catalogId) {
  if (!catalogId) return pricebooks;
  const idsInCatalog = new Set();
  (products || []).forEach((p) => {
    if (p.isActive === false) return;
    if (!(p.catalogIds || []).includes(catalogId)) return;
    validPbes(p).forEach((pbe) => idsInCatalog.add(pbe.pricebookId));
  });
  return (pricebooks || []).filter((b) => idsInCatalog.has(b.id));
}


// Catalog dropdown — the same 10 catalogs the OOTB Browse Catalogs modal lists.
// Empty catalogs are skipped (nothing to test in them).
function populateCatalogSelect(catalogEl, catalogs, products) {
  if (!catalogEl) return;
  const usable = (catalogs || []).filter((c) => c.productCount > 0);
  catalogEl.innerHTML =
    `<option value="">All catalogs (${products.length})</option>` +
    usable
      .map(
        (c) =>
          `<option value="${esc(c.id)}">${esc(c.name)} (${c.productCount})</option>`,
      )
      .join("");
}

// Price book dropdown.
// The count is on the label for the same reason the catalog list carries one: on this org only
// TWO of eleven books price anything, and a book that prices nothing is a choice that cannot run.
// The server has already dropped those, so an empty list here means "no capture", not "no books".
//
// The book is NOT defaulted to the standard one (owner, 2026-12-04). `orderPricebooks` puts the active non-standard books first, the one pricing the most products
// first among them, and the first option is the default. No book is named here: the order comes from the
// capture's flags and counts.
//
// ONE rule everywhere since 2026-12-04 (the run form, the Reference area's Collect baseline, the list prices): the
// standard book is never the default unless it is the only one. The old "standard first" branch is gone.
function orderPricebooks(pricebooks) {
  const books = (pricebooks || []).slice();
  const rank = (b) => (b.isActive !== false && !b.isStandard ? 0 : b.isStandard ? 1 : 2);
  return books.sort((a, b) => rank(a) - rank(b) || (b.productCount || 0) - (a.productCount || 0));
}

function populatePricebookSelect(pbEl, pricebooks) {
  if (!pbEl) return;
  // Kept across a re-populate (the catalog narrowing this list re-runs it) so switching catalogs
  // and back does not silently reset a book the user already chose.
  const prev = pbEl.value;
  const books = orderPricebooks(pricebooks);
  if (!books.length) {
    pbEl.innerHTML = `<option value="">All price books</option>`;
    return;
  }
  pbEl.innerHTML = books
    .map(
      (b) =>
        `<option value="${esc(b.id)}">${esc(b.name)}${b.isStandard ? " · standard" : ""}${b.isActive === false ? " · inactive" : ""}${b.productCount != null ? ` (${b.productCount})` : ""}</option>`,
    )
    .join("");
  pbEl.value = books.some((b) => b.id === prev) ? prev : books[0].id;
}


// Lightning URL for a record. instanceUrl is the *.my.salesforce.com host; the
// Lightning app lives on *.lightning.force.com.
let _instanceUrl = null;
// The app the engagement pinned, from the same payload — see `sfRecordUrl` for why a link needs it.
let _lightningApp = "";
async function sfInstanceUrl() {
  if (_instanceUrl !== null) return _instanceUrl;
  try {
    const r = await fetch("/api/core/current-org");
    // `.org.instanceUrl`, NOT `.instanceUrl`. The payload nests the profile under `org`, so the old
    // read was always `undefined` → "" → `sfRecordUrl` returned "" → the "Open quote" button never
    // rendered. It had been dead for the whole life of this harvested UI and looked like a working
    // feature, because the only visible symptom is a button that is simply absent.
    const j = r.ok ? await r.json() : {};
    _instanceUrl = (j.org && j.org.instanceUrl) || j.instanceUrl || "";
    _lightningApp = ((j.org && j.org.lightningApp) || "").trim();
  } catch {
    _instanceUrl = "";
  }
  return _instanceUrl;
}
// ── An app-less record URL names a RECORD, not a page — and this button proved it ──
//
// Reported from the tool: "Open Salesforce" on a freshly created quote surfaced a DIFFERENT quote. The
// id in the link was correct; what was wrong is that `/lightning/r/…` carries no app, so the platform
// resolves it in whichever app the browser last used — and a console app restores its saved workspace
// tabs and can leave the focus on one of them. The same omission also renders a different PAGE for the
// same record across apps.
//
// So the app goes into the link when the engagement declared one (`OrgProfile.lightningApp`), and the
// old form is kept when it did not — an org whose apps all render the same page needs nothing.
function sfRecordUrl(instanceUrl, object, id) {
  if (!instanceUrl || !id) return "";
  const lightning = instanceUrl
    .replace(".my.salesforce.com", ".lightning.force.com")
    .replace(/\/$/, "");
  const under = _lightningApp ? `/lightning/app/${_lightningApp}` : "/lightning";
  return `${lightning}${under}/r/${object}/${id}/view`;
}

// The post-run actions, in the RUN ROW rather than under the log.
//
// By the time a run ends the log is hundreds of lines and the result block sits below all of it, so
// the two things you reach for immediately were the two things you had to scroll past everything to
// find. They now appear beside the button that produced them, at the same weight as Run — they are
// the next action, not a footnote.
//
// The Salesforce link appears ONLY when the record survived the run. With cleanup on, the quote is
// deleted before this renders, so the link would 404 — and a button that reliably fails is worse
// than an absent one. That is why it is conditional rather than always shown and sometimes broken.
function showRunActions(prefix, reportUrl, quoteUrl) {
  const slot = $t(prefix + "ReportSlot");
  if (!slot) return;
  // `btn` FIRST, then the colour class. The geometry has to come from the same rule Run uses, or the
  // two are only the same size until someone edits one of the numbers.
  const btns = [];
  if (reportUrl) {
    btns.push(
      `<a class="btn btn-report" href="${reportUrl}" target="_blank" rel="noopener">📄 Open report</a>`,
    );
    // Download, beside Open. `download` on the same URL rather than a second endpoint: the report is
    // ALREADY a self-contained file — one HTML with its CSS inlined and no external fetch — so
    // saving it is a browser act, not a server one. `download` names the file after the run, which is
    // what makes a saved report identifiable later; without the attribute it lands as `report.html`
    // and the third one overwrites nothing but tells you nothing either.
    // Labelled with the FORMAT, following the source project (`REV public/at-ui.js`, where the same
    // row offers YAML / HTML / Excel). A bare arrow says "download"; the format says what you get,
    // and it is the label that survives a second format being added later.
    const runId = (reportUrl.match(/\/reports\/([^/]+)\//) || [])[1] || "run";
    btns.push(
      `<a class="btn btn-report" href="${reportUrl}" download="report-${runId}.html" ` +
        `title="Save the report — it is self-contained, so the file works offline">⬇ HTML</a>`,
    );
  }
  if (quoteUrl)
    btns.push(
      // The same glyph the header's Open Salesforce uses (&#x1F310;), so the action reads as one
      // action in two places rather than as two similar ones.
      `<a class="btn btn-sf" href="${quoteUrl}" target="_blank" rel="noopener">\u{1F310} Open Salesforce</a>`,
    );
  slot.innerHTML = btns.join(" ");
}

// The suggested name comes from the SERVER, which owns the NamingPolicy port.
//
// This used to be composed here as `Test_API_AR_Quote_{MMDD_HHMM}`, and that was wrong twice:
// the prefix is a client convention (a Zone B fact hardcoded into the portable base), and the
// name carried no run short id — which is the one part DATA-LAYOUT §5 makes mandatory, because
// a minute-resolution stamp collides the moment two runs start in the same minute. A second,
// weaker copy of a rule is worse than no copy: it is the one the form actually used.
// ── The quote name: a FORMAT before the run, the ACTUAL name after it, never an input ──
//
// The run names every record by the naming policy, and the two parts that make a name unique — the stamp and
// the run's short id — exist only once it starts. The field used to hold a full name the server made up on
// page load, with the scenario's NAME where the run puts its CODE, marked "editable"; the run ignored the edit.
// Measured 2026-10-15: the form said `…_QUOTE-WITH-ONE-LINE_…`, the quote was `…_Q1L_…`. So the field is
// read-only: the policy's own format (server-derived, `testDataNameFormat`) until a run names the quote.
async function quoteNameFormat(prefix) {
  // Catalog & Scenarios (`cs`) has both doors on one form: its chosen door decides.
  const method = prefix === "ui" || (prefix === "cs" && typeof _csDoor !== "undefined" && _csDoor === "ui") ? "UI" : "API";
  const scenario = $t(prefix + "Scenario")?.value || "";
  const q = new URLSearchParams({ kind: "quote", method });
  if (scenario) q.set("scenario", scenario);
  try {
    const r = await fetch(`/api/core/suggest-name?${q}`);
    if (r.ok) return (await r.json()).format || "";
  } catch {
    /* fall through — an empty field is honest; an invented name is not */
  }
  return "";
}

/** Show the format the next run will name its quote by — on load, on a scenario change, and at a run's start. */
async function showQuoteNameFormat(prefix) {
  const el = $t(prefix + "QuoteName");
  if (!el) return;
  const format = await quoteNameFormat(prefix);
  el.value = format;
  const hint = $t(prefix + "QuoteNameHint");
  if (hint) hint.textContent = "set by the naming policy when the run starts";
}

/** Show the name the run actually gave the quote. Nothing named → the format stays, unchanged. */
function showQuoteNameActual(prefix, actual) {
  const el = $t(prefix + "QuoteName");
  if (!el || !actual) return;
  el.value = actual;
  const hint = $t(prefix + "QuoteNameHint");
  if (hint) hint.textContent = "the name this run gave the quote";
}


// ── "Create a new Account" vs "reuse an existing one" — UI Test AND UI Bulk ──
//
// Search-as-you-type, not prefix — a person rarely remembers how a name STARTS, and Salesforce's
// own global search works the same way. `/api/core/accounts` does the contains-match; this just
// debounces the typing and renders what comes back.
//
// Selecting is a single click, and it is the ONLY thing that sets the picked id. Typing again
// after a selection clears it immediately — so a person can never send a stale id for text they
// have since changed, which is what "select only one" actually requires in a free-text box.
//
// Parameterised by `prefix` (`"ui"` or `"uiBulk"`) rather than one instance per form: UI Bulk needs
// the identical control on its own ids, and a second copy of this wiring is exactly the "two
// variants of one pattern" CLAUDE.md calls a defect. Keyed by prefix rather than one shared
// variable, since both forms can hold independent selections at once.
const _existingAccountIds = { ui: "", uiBulk: "" };
let _uiAccountSearchTimer = null;

/** The Account id a form's picker has selected, or "" if none (see the module doc above). */
function existingAccountIdFor(prefix) {
  return _existingAccountIds[prefix] || "";
}

function wireExistingAccountPicker(prefix) {
  const toggle = $t(prefix + "CreateNewAccount");
  const field = $t(prefix + "ExistingAccountField");
  const search = $t(prefix + "ExistingAccountSearch");
  const list = $t(prefix + "ExistingAccountSuggestions");
  const hint = $t(prefix + "ExistingAccountHint");
  if (!toggle || !field || !search || !list) return;

  const closeList = () => {
    list.classList.add("hidden");
    list.innerHTML = "";
  };

  const applyToggle = () => {
    field.classList.toggle("hidden", toggle.checked);
    if (toggle.checked) {
      _existingAccountIds[prefix] = "";
      search.value = "";
      closeList();
    }
  };
  toggle.addEventListener("change", applyToggle);
  applyToggle();

  search.addEventListener("input", () => {
    // Any edit invalidates the previous pick — see the note above.
    _existingAccountIds[prefix] = "";
    if (hint) hint.textContent = "start typing a name…";
    clearTimeout(_uiAccountSearchTimer);
    const q = search.value.trim();
    if (q.length < 2) {
      closeList();
      return;
    }
    _uiAccountSearchTimer = setTimeout(async () => {
      let accounts = [];
      try {
        const r = await fetch(`/api/core/accounts?q=${encodeURIComponent(q)}`);
        accounts = r.ok ? (await r.json()).accounts || [] : [];
      } catch {
        accounts = [];
      }
      // The search may have moved on while this request was in flight — a stale response filling
      // a list for text the box no longer holds would offer suggestions that do not match.
      if (search.value.trim() !== q) return;
      if (!accounts.length) {
        list.innerHTML = `<div class="ac-item"><span class="ac-meta">No matching accounts</span></div>`;
        list.classList.remove("hidden");
        return;
      }
      list.innerHTML = accounts
        .map(
          (a) =>
            `<div class="ac-item" data-id="${esc(a.id)}" data-name="${esc(a.name)}">` +
            `<span class="ac-addr">${esc(a.name)}</span></div>`,
        )
        .join("");
      list.classList.remove("hidden");
      list.querySelectorAll(".ac-item[data-id]").forEach((row) => {
        row.addEventListener("click", () => {
          _existingAccountIds[prefix] = row.dataset.id;
          search.value = row.dataset.name;
          closeList();
          if (hint) hint.textContent = `selected — ${row.dataset.name}`;
        });
      });
    }, 300);
  });

  // A click outside the box closes the list without touching the selection either way.
  document.addEventListener("click", (e) => {
    if (!field.contains(e.target)) closeList();
  });
}


// Mirror the connected sandbox name into the "Ready to run on <org>" banners.
// Called on every tab open (the header badge loads async, after first paint).
// Exported because the ORG BADGE has to be able to call it — see loadActiveSandbox in app-shell.js.
function updateStatusOrg() {
  const orgName = ($t("sandboxBadgeLabel")?.textContent || "").trim();
  if (!orgName || orgName === "…" || orgName === "?") return;
  // `uiBulkStatusOrg` was missing here, so the UI Bulk tab permanently rendered its placeholder —
  // "Ready to run on the connected org" — as though it were the org's name. The shell already carries
  // the rule: a placeholder that reads as a fact is a defect this UI has shipped once before.
  // "· as QA Sales Rep" — the read-only half of the header's selector, where the operator is looking when
  // they press Run. Absent when the engagement declares no personas.
  const as = window.activePersonaLabel ? window.activePersonaLabel() : null;
  ["apiStatusOrg", "uiStatusOrg", "bulkStatusOrg", "uiBulkStatusOrg", "csStatusOrg"].forEach((id) => {
    const el = $t(id);
    if (el) el.textContent = as ? `${orgName} · as ${as}` : orgName;
  });
}

/**
 * Render what the run actually returned.
 *
 * The previous version of this function was harvested along with the UI and read fields the runner
 * does not produce — `priceCheck`, `quoteTotal`, `match` — so it computed its verdict from an empty
 * array and would have shown **PASS for every run, including a failed one**: `[].every(...)` is
 * `true`. It never fired only because the route behind it answered 501.
 *
 * So the verdict comes from the run's own `verdict` field, and the five it can be are distinct on
 * purpose. `STOPPED` is not `FAILED`: nothing was found to be wrong.
 */
/**
 * One verdict vocabulary, read by BOTH doors.
 *
 * It was a local inside `renderApiResult`, so the UI door could not reach it and rendered `ev.ok` as a
 * two-state PASS/FAIL instead — turning STOPPED, REFUSED and INTERRUPTED into a red ✗ FAIL. A verdict
 * that means "nobody found anything wrong" must never be painted as a failure: that is what trains a
 * reader to discount the red ones.
 */
const UI_VERDICT = {
  PASSED: { cls: "pass", mark: "✓", label: "PASSED", why: "" },
  FAILED: { cls: "fail", mark: "✗", label: "FAILED", why: "" },
  STOPPED: { cls: "muted", mark: "■", label: "STOPPED", why: "stopped on request — anything created was cleaned up" },
  INTERRUPTED: {
    cls: "muted",
    mark: "‼",
    label: "INTERRUPTED",
    why: "the org ended the session mid-run — not a product fault",
  },
  REFUSED: { cls: "fail", mark: "✗", label: "REFUSED", why: "nothing was created" },
  PLANNED: { cls: "muted", mark: "·", label: "PLANNED", why: "nothing was written" },
};

function renderApiResult(r, reportUrl, keptQuote, prefix = "api") {
  const VERDICT = UI_VERDICT;
  const v = VERDICT[r.verdict] || { cls: "fail", label: esc(r.verdict || "UNKNOWN") };
  const counts = r.counts || {};
  const failedChecks = (r.checks || []).filter((c) => c.status === "FAIL");
  // Same reason the UI door's "done" handler needs this: a FAILED/REFUSED verdict can arrive with no
  // matching step-failed event at all — e.g. a reconnect flake mid-run — leaving whatever step was in
  // flight stuck reading "running…" forever.
  // INTERRUPTED belongs here and was missing when the verdict was added: it is the case this function
  // was WRITTEN for. The org ends the session mid-step, so there is no "failed" event for the step in
  // flight, and the row sat reading "○ … running…" under a banner that already said the run was over.
  // Latent rather than live today — only the UI door can lose a session, and its handler keys off
  // `!ev.ok` so it covers every non-PASSED verdict by construction. This one enumerates, and an
  // enumeration is a list somebody has to remember to extend.
  if (r.verdict === "FAILED" || r.verdict === "REFUSED" || r.verdict === "INTERRUPTED") {
    progressFailRunning(prefix);
  }
  // STOPPED, INTERRUPTED and PLANNED leave the bar where it already sits — the run genuinely did not
  // reach the end, and forcing it to 100% would say otherwise.
  if (r.verdict === "PASSED" || r.verdict === "FAILED" || r.verdict === "REFUSED") {
    progressBarComplete(prefix, r.verdict === "PASSED");
  }

  const parts = [
    `<p><span class="${v.cls}">${v.label}</span> ` +
      `<span class="muted">` +
      [
        r.ran?.length ? `step${r.ran.length > 1 ? "s" : ""} ${r.ran.join(", ")}` : "no step ran",
        counts.passed != null ? `${counts.passed} passed · ${counts.failed} failed · ${counts.skipped} skipped` : "",
        r.quoteName ? `quote ${esc(r.quoteName)}` : "",
      ]
        .filter(Boolean)
        .join(" · ") +
      `</span></p>`,
  ];

  // A refusal, a stop and an error each say WHY in their own words rather than through a status.
  if (r.refusal) parts.push(`<p class="fail">${esc(r.refusal)}</p>`);
  if (r.stoppedReason) parts.push(`<p class="muted">${esc(r.stoppedReason)}</p>`);
  if (r.error && !r.refusal) parts.push(`<p class="fail">${esc(r.error)}</p>`);
  parts.push(cleanupNote(r));

  if (failedChecks.length) {
    parts.push(
      `<table class="products-table"><tr><th>Step</th><th>Check</th><th>Expected</th><th>Actual</th></tr>` +
        failedChecks
          .map(
            (c) =>
              `<tr><td>${esc(c.step)}</td><td>${esc(c.what)}</td>` +
              `<td>${esc(c.expected)}</td><td>${esc(c.actual)}</td></tr>`,
          )
          .join("") +
        `</table>`,
    );
  }
  $t(prefix + "Result").innerHTML = parts.join("");

  // The org host is needed to build a record link, so this resolves first and then fills the Run row.
  sfInstanceUrl().then((inst) => {
    // With cleanup ON the quote is deleted before this renders, so linking to it would 404 — the
    // Salesforce button appears only when the record was kept.
    const quoteUrl = keptQuote && r.quoteId ? sfRecordUrl(inst, "Quote", r.quoteId) : "";
    showRunActions(prefix, reportUrl, quoteUrl);
  });
}

// ══════════════════════════════════════════════════════════
// ── The RUN LOG — one live view, both doors ────────────────
// ══════════════════════════════════════════════════════════
//
// Built from STRUCTURED step events (`type: "step"`, see `StepEvent` in rlm-run/flow), never from the
// log. The log is our diagnostic channel — it publishes each step's tag, our step ids and the CLI flag
// that skipped something, which is exactly the scheme the report just stopped publishing. A watcher
// wants to know that the test is on Quote creation.
//
// Structured rather than parsed, because a regex over log lines empties this view the moment somebody
// rewords a line — and it empties it SILENTLY, which is the failure family this project keeps finding.
// The log stays available in a disclosure, carrying the CLI-equivalent command.
//
// ONE renderer for the API and UI doors: a progress view that differed between them would be a second
// thing to keep in step, which is the same argument that keeps one report renderer for both.

/**
 * Set (or clear) the green bar that sits above the step list — a coarse, VISUAL companion to it. `pct`
 * is deliberately never printed as text (see `progressStep`'s own note on why `planned` is not a
 * promised total): a bar that recalibrates as `planned` is revised is an ordinary progress-bar
 * behaviour, but printing "37% done" next to it would upgrade an estimate into a claimed fact.
 */
function progressBarSet(prefix, pct, failed) {
  const track = $t(prefix + "ProgressBarTrack");
  const fill = $t(prefix + "ProgressBarFill");
  if (track) track.classList.remove("hidden");
  if (!fill) return;
  fill.style.width = Math.max(0, Math.min(100, pct)) + "%";
  fill.classList.toggle("fail", !!failed);
}

/** Force the bar to a finished state — called once a run's own verdict is terminal (PASSED/FAILED/REFUSED). */
function progressBarComplete(prefix, ok) {
  progressBarSet(prefix, 100, !ok);
}

/** Show the pair of elements and clear them — called once, when a run starts. */
function progressReset(prefix) {
  const list = $t(prefix + "Progress");
  const wrap = $t(prefix + "LogWrap");
  if (list) {
    list.innerHTML = "";
    list.classList.remove("hidden");
  }
  // Revealed but CLOSED: available, not the main view. Deliberately left as the reader left it across
  // runs — somebody who opened the log wants it open, and forcing it shut would fight them.
  if (wrap) wrap.classList.remove("hidden");
  progressBarSet(prefix, 0, false);
}

/**
 * One row per step, REPLACED in place when that step finishes.
 *
 * Keyed by the step ID and not by the index: the index is what a display counts, the id is what the
 * event is about. Appending instead of replacing would turn a three-step run into six lines.
 */
function progressStep(prefix, ev) {
  const list = $t(prefix + "Progress");
  if (!list) return;
  const rowId = "rstep-" + prefix + "-" + ev.step;
  let row = document.getElementById(rowId);
  if (!row) {
    row = document.createElement("div");
    row.className = "rstep";
    row.id = rowId;
    list.appendChild(row);
  }
  const mark =
    ev.phase === "passed"
      ? '<span class="pass">✓</span>'
      : ev.phase === "failed"
        ? '<span class="fail">✗</span>'
        : "○";
  // The event carries `planned`, and it is deliberately NOT rendered as "of N": the true total is
  // unknowable until every step's own applicability has been evaluated, so that sentence would claim a
  // denominator the run may never reach.
  const tail =
    ev.phase === "start"
      ? "running…"
      : [
          ev.durationMs != null ? (ev.durationMs / 1000).toFixed(1) + "s" : "",
          ev.checks ? ev.checks + " check" + (ev.checks === 1 ? "" : "s") : "",
        ]
          .filter(Boolean)
          .join(" · ");
  row.innerHTML =
    '<span class="rmark">' +
    mark +
    '</span><span class="rnum">' +
    ev.index +
    '</span><span class="rname">' +
    esc(ev.name) +
    '</span><span class="rtail">' +
    esc(tail) +
    "</span>";

  // The bar's own estimate: "about to start step 3 of ~7" reads as (3-1)/7, "step 3 just passed" as
  // 3/7. `planned` can be revised by a LATER event (see the comment above) and the bar simply
  // recalculates from whichever value just arrived — the ordinary way a progress bar behaves, and why
  // this is a fill rather than a printed fraction.
  if (ev.planned) {
    const done = ev.phase === "start" ? ev.index - 1 : ev.index;
    progressBarSet(prefix, (done / ev.planned) * 100, ev.phase === "failed");
  }
}

/**
 * Mark whatever step row is still "running…" as stopped — called when a run ends via a THROWN error
 * rather than a structured step-failed event.
 *
 * `runQuoteFlow` sends a `"step"` event with `phase: "failed"` when a step's OWN check fails, and
 * `progressStep` renders that correctly. But a step that THROWS (an attribute the capture says exists
 * and the live page does not, for one measured example) never gets a matching "failed" event — the run
 * ends with a single `"error"` frame instead, and the row this function fixes was left reading
 * "○ … running…" forever, beside a verdict banner that already says FAIL. One fact, one row: a step
 * cannot be both mid-flight and over.
 */
function progressFailRunning(prefix) {
  const list = $t(prefix + "Progress");
  if (!list) return;
  list.querySelectorAll(".rstep").forEach((row) => {
    const mark = row.querySelector(".rmark");
    const tail = row.querySelector(".rtail");
    if (mark && mark.textContent.trim() === "○") {
      mark.innerHTML = '<span class="fail">✗</span>';
      if (tail) tail.textContent = "stopped — see the error above";
    }
  });
  // Reddens the bar WITHOUT moving it — the run stopped exactly where it stopped, not at 100%.
  const fill = $t(prefix + "ProgressBarFill");
  if (fill) fill.classList.add("fail");
}

/**
 * A line in the progress list that is not a step — a Stop, or a refusal.
 *
 * Stop writes here as well as into the log, and that is the point: with the log collapsed, a response
 * nobody can see reads as no response at all.
 */
function progressNote(prefix, text) {
  const list = $t(prefix + "Progress");
  if (!list) return;
  const note = document.createElement("div");
  note.className = "rnote";
  note.textContent = text;
  list.appendChild(note);
}

/**
 * The canonical `lines` of a run request (`normalizeRunCommand` on the server). One id keeps the form's
 * quantity; several are a hand-picked set and carry none; no id sends no `lines` at all, so the scenario's
 * own product rule decides — a line naming no entry is refused by the server rather than dropped.
 */
function runLines(pbeIds, quantity) {
  const ids = (pbeIds || []).filter(Boolean);
  if (!ids.length) return {};
  if (ids.length === 1) return { lines: [{ pricebookEntryId: ids[0], ...(quantity != null ? { quantity } : {}) }] };
  return { lines: ids.map((id) => ({ pricebookEntryId: id })) };
}

// ══ Run ids, Run/Stop buttons — by the form's prefix ═════════════════════
//
// Each form names its elements by a prefix (`api`, `ui`, `bulk`, `uiBulk`, `cs`): `btn<Prefix>Run`,
// `btn<Prefix>Stop`, `<prefix>Progress`, `<prefix>Log`, `<prefix>Result`. The run functions below take the
// prefix, so the Catalog & Scenarios tab runs through the same code as the four old forms.

/** `uiBulk` → `UiBulk`: the part of a button's id after `btn`. */
const capPrefix = (prefix) => prefix.charAt(0).toUpperCase() + prefix.slice(1);

/** The server's runId of the run each form has in flight — what its Stop names. */
const _runIdOf = {};

/**
 * Show Stop and disable Run while a form's run is in flight, and the reverse after. Stop is re-ENABLED on each
 * start, not only shown: a stop disables it on click so a second click cannot double-post, and without the reset
 * every later run would show a visible, inert Stop.
 */
function setRunButtons(prefix, on) {
  const cap = capPrefix(prefix);
  const stop = $t("btn" + cap + "Stop");
  if (stop) {
    stop.classList.toggle("hidden", !on);
    if (on) stop.disabled = false;
  }
  const run = $t("btn" + cap + "Run");
  if (run) run.disabled = on;
}


/**
 * Stream one single run through the API door (`/api/core/run`) into a form's elements, named by `prefix`:
 * `<prefix>Err`, `<prefix>Result`, `<prefix>Gate`, `<prefix>Log`, the progress list and bar, the Run/Stop buttons
 * and the report slot. Used by API CPQ Tests → Single and by Catalog & Scenarios.
 *
 * ── No confirmation dialog. Owner's decision, 2026-07-29 ──
 *
 * There was one — it named the org, the scenario, the product, the site count and whether cleanup was on. It
 * came out because it fired on every click and the click is already deliberate. What carries the safety: the
 * two-check write gate (`writesAllowed` + a stated reason, AND the org's own facts), every created id appended
 * to the recovery ledger before the next call, cleanup on by default, the org's data-plane slot held so a
 * second click queues instead of interleaving, and a Stop that cleans up rather than abandoning.
 *
 * ── The reset runs on EVERY exit, including a dropped stream ──
 *
 * `ssePost` rejects when the response carries no body or the reader fails mid-stream, and a run lasts minutes,
 * so a network blip is ordinary. Without the `finally` the form stayed disabled with Stop showing, dead until
 * reload, for a run that had simply lost its connection.
 */
async function streamApiRun(prefix, body, o) {
  const btn = $t("btn" + capPrefix(prefix) + "Run");
  const errEl = $t(prefix + "Err");
  const resultEl = $t(prefix + "Result");
  const gateEl = $t(prefix + "Gate");
  if (errEl) errEl.classList.add("hidden");
  if (resultEl) resultEl.innerHTML = "";
  if (gateEl) gateEl.innerHTML = "";
  if (btn) btn.disabled = true;
  // Clear the previous run's links: a report button that still points at the last run is worse than
  // none, because it opens something real and wrong.
  showRunActions(prefix, "", "");
  const log = $t(prefix + "Log");
  // The progress list is the live view; the log is the disclosure behind it. Both revealed together, so
  // a reader who wants our channel never has to hunt for it.
  progressReset(prefix);
  void showQuoteNameFormat(prefix);
  if (log) log.textContent = "";
  try {
    await ssePost("/api/core/run", body, (ev) => {
      // The runId arrives before any work, which is what makes Stop possible from the first second.
      if (ev.type === "start") {
        _runIdOf[prefix] = ev.runId;
        setRunButtons(prefix, true);
        if (log) log.textContent += `run ${ev.runId} on ${ev.org}\n`;
      } else if (ev.type === "queued") {
        // Waiting for the org's slot — read as QUEUED, not as running (no step is in flight) and not
        // as failed. Stop stays live: it cancels the ticket, and nothing was created to clean up. The
        // result slot carries the position so it is visible with the log collapsed; `done` replaces it.
        if (resultEl)
          resultEl.innerHTML =
            `<p><span class="muted">Queued · #${Number(ev.position) || 1}</span> ` +
            `<span class="muted">waiting for the org's slot — nothing is created while waiting</span></p>`;
        progressNote(prefix, `⏳ queued · #${Number(ev.position) || 1} — waiting for the org's slot`);
      } else if (ev.type === "step") {
        // Structured, so this view cannot be emptied by rewording a log line.
        progressStep(prefix, ev);
      } else if (ev.type === "log") {
        if (log) {
          log.textContent += ev.message + "\n";
          log.scrollTop = log.scrollHeight; // follow the tail; a run is minutes long
        }
      } else if (ev.type === "done") {
        renderApiResult(ev.result, ev.reportUrl, !o.cleanup, prefix);
        showQuoteNameActual(prefix, ev.result && ev.result.quoteName);
      } else if (ev.type === "error") {
        const gated = /not currently enabled|functionality_not_enabled/i.test(ev.message || "");
        if (gated && gateEl) {
          gateEl.innerHTML =
            `<div class="card" style="border-left:4px solid #FF9500"><div class="card-body">` +
            `🔒 <b>Blocked — RLM place API not enabled for this user.</b><br>` +
            `The quote/pricing call is permission-gated. Grant the Revenue Cloud PSLs ` +
            `(see <code>PERMISSIONS-REQUIRED.md</code>) — then this test prices the cart end-to-end.<br>` +
            `<span class="muted">Everything up to the place call (account + quote payload) is verified working.</span>` +
            `</div></div>`;
        } else if (errEl) {
          errEl.textContent = ev.message;
          errEl.classList.remove("hidden");
        }
        progressFailRunning(prefix);
      }
    });
  } finally {
    setRunButtons(prefix, false);
    _runIdOf[prefix] = null;
    if (btn) btn.disabled = false;
  }
}


async function stopSingleRun(prefix) {
  const stop = $t("btn" + capPrefix(prefix) + "Stop");
  if (stop) stop.disabled = true;
  const log = $t(prefix + "Log");
  const runId = _runIdOf[prefix];
  try {
    const r = await fetch("/api/core/run/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(runId ? { runId } : {}),
    });
    const j = await r.json().catch(() => ({}));
    // ── The note goes to BOTH, and the progress list is the half that matters ──
    //
    // The log is a collapsed disclosure now, so a response written only there is invisible — and an
    // invisible response to a button press reads as no response at all, which is exactly what makes a
    // person press it again.
    const note = r.ok
      ? `■ stop requested — ${j.note || "finishing the current step, then cleaning up"}`
      : `■ stop failed — ${j.error || `HTTP ${r.status}`}`;
    progressNote(prefix, note);
    if (log) {
      log.textContent += note + "\n";
      log.scrollTop = log.scrollHeight;
    }
  } catch (e) {
    progressNote(prefix, `■ stop failed — ${e.message}`);
    if (log) log.textContent += `■ stop failed — ${e.message}\n`;
  }
  // Deliberately NOT re-enabled: the request is in, and a second click cannot make it sooner.
}


/**
 * Stream one single run through the SCREEN door (`/api/ui/run`) into a form's elements, named by `prefix`
 * (the progress list and bar, `<prefix>Log`, the Run/Stop buttons, the report slot); the verdict goes to
 * `o.resultId`. Used by UI CPQ Tests → UI Test and by Catalog & Scenarios. The reset runs on every exit, as
 * for the API door.
 */
async function streamUiRun(prefix, body, o) {
  const log = $t(prefix + "Log");
  const verdict = $t(o.resultId);
  const btn = $t("btn" + capPrefix(prefix) + "Run");
  if (btn) btn.disabled = true;
  if (verdict)
    verdict.innerHTML =
      '<span class="muted">Running the Salesforce CPQ UI test (Playwright) — realistic Account → Opp → Quote → add to cart → price…</span>';
  // The PREVIOUS run's "Open report" / "HTML" / "Open Salesforce" buttons live in this same slot and
  // nothing else clears them — without this they stay on screen through the whole new run, reading as
  // "the report is ready" while the run is still in progress.
  showRunActions(prefix, "", "");
  progressReset(prefix);
  void showQuoteNameFormat(prefix);
  if (log) log.textContent = "";
  try {
    await ssePost("/api/ui/run", body, (ev) => {
      // The runId arrives before any work, which is what makes Stop possible from the first second.
      if (ev.type === "started") {
        _runIdOf[prefix] = ev.runId;
        setRunButtons(prefix, true);
      } else if (ev.type === "queued") {
        // Same reading as the API door's: queued is neither running nor failed, and Stop cancels it.
        if (verdict)
          verdict.innerHTML =
            `<p><span class="muted">Queued · #${Number(ev.position) || 1}</span> ` +
            `<span class="muted">another UI run holds this org's browser session — nothing is opened or created while waiting</span></p>`;
        progressNote(prefix, `⏳ queued · #${Number(ev.position) || 1} — waiting for the org's UI slot`);
      } else if (ev.type === "step") {
        progressStep(prefix, ev);
      } else if (ev.type === "log") {
        if (log) {
          log.textContent += ev.message + "\n";
          log.scrollTop = log.scrollHeight;
        }
      } else if (ev.type === "done") {
        showQuoteNameActual(prefix, ev.quoteName);
        // cleanup ON deletes the quote → no point linking to it
        const quoteUrl = o.cleanup ? "" : sfRecordUrl(ev.instanceUrl, "Quote", ev.quoteId);
        // The VERDICT, not the boolean: `ok` is `verdict === "PASSED"`, and reading only that painted a red
        // ✗ FAIL over INTERRUPTED (an org ending the session, not a product fault) and STOPPED (a decision).
        const v = UI_VERDICT[ev.verdict] || (ev.ok ? UI_VERDICT.PASSED : UI_VERDICT.FAILED);
        // A STOPPED run says its own reason when it carries one: a run cancelled while still queued
        // created nothing; what cleanup did is stated separately by `cleanupNote`.
        const why = ev.stoppedReason ? `stopped — ${ev.stoppedReason}` : v.why;
        const head = ev.ok
          ? `<p><span class="pass">✓ PASS</span> <span class="muted">quote ${esc(ev.quoteName || "created")} · product added to the cart via Browse Catalogs</span></p>`
          : `<p><span class="${v.cls}">${v.mark} ${v.label}</span> <span class="muted">${esc(why || `exit ${ev.exitCode}`)}</span></p>`;
        if (verdict)
          verdict.innerHTML =
            head + cleanupNote(ev) + (ev.reportError ? `<p class="fail">Report not written: ${esc(ev.reportError)}</p>` : "");
        showRunActions(prefix, ev.reportUrl, quoteUrl);
        // A FAILED verdict can arrive with no matching step-failed event at all (a run that fails
        // reconnecting mid-flight ends through THIS frame). A step left mid-flight is marked ✗ only when the
        // run ended badly; the BAR is driven to its end only for a run that reached one: STOPPED and
        // INTERRUPTED leave it where it stopped, because forcing it to 100% would say the run finished.
        if (["FAILED", "REFUSED", "INTERRUPTED"].includes(ev.verdict) || (!ev.ok && !ev.verdict)) {
          progressFailRunning(prefix);
        }
        if (!ev.verdict || ["PASSED", "FAILED", "REFUSED"].includes(ev.verdict)) {
          progressBarComplete(prefix, ev.ok);
        }
      } else if (ev.type === "error") {
        if (verdict) verdict.innerHTML = `<span class="fail">${esc(ev.message)}</span>`;
        progressFailRunning(prefix);
      }
    });
  } finally {
    setRunButtons(prefix, false);
    _runIdOf[prefix] = null;
    if (btn) btn.disabled = false;
  }
}

// ══ Reference → Products / Price books (Catalog & Scenarios) ══════════════════════
// ── This fetched `/api/core/catalog`, and BOTH its consumers were dead on arrival ──
//
// Measured in a browser against a real org, 2026-08-19: the Products tab rendered
// "(undefined products · undefined PBEs · undefined testable)" and the Pricing tab rendered
// "cat.products is not iterable" — with ZERO console errors, because both are caught and written into
// the panel's own error slot. An error string in an otherwise empty tab reads as "no data on this org",
// which is why neither was reported as a defect.
//
// That route serves capture METADATA — captureId, scope, per-axis states and row counts, integrity. It
// has never carried `products`. This is the same family as every other renderer this repository has
// found reading fields its route does not send, and no gate can see it: `tsc` does not read
// `public/*.js`, the parse gate compiles without executing, and a caught exception is not a crash.
//
// `/api/core/products` is the route that was always right for these two: the picker's contract,
// assembled from the capture, each product with the entries that price it. It returns a bare ARRAY.
let catalogCache = null;
async function fetchProducts() {
  if (catalogCache) return catalogCache;
  const resp = await fetch("/api/core/products");
  if (!resp.ok) throw new Error("Run discovery first");
  catalogCache = await resp.json();
  if (!Array.isArray(catalogCache)) {
    // Guarded rather than trusted: this is the exact failure being fixed, and a shape check that NAMES
    // it beats another "is not iterable" in a panel.
    catalogCache = null;
    throw new Error("/api/core/products did not return an array — the server is older than this page");
  }
  return catalogCache;
}

// Columns are what the payload ACTUALLY carries. `family`, `category` and `isTestable` were read here
// for as long as this file existed and none of the three is produced by this platform — they came from
// a prior UI's own catalog model. Inventing them client-side (a family from a code prefix, "testable"
// from having any entry) is how a screen starts asserting facts the org never stated. `type` (Product2.Type, which replaced an always-empty `productClass`),
// `isActive` and the entry count are real, so those are the columns.
// Reference → Products: every captured product, inactive ones included (the run form lists the active ones).
async function loadProdDetail(ids = { host: "csRefProducts", count: "csRefProductsCount" }) {
  const el = $t(ids.host);
  if (!el) return;
  try {
    const products = await fetchProducts();
    const pbeTotal = products.reduce((n, p) => n + (p.pbes || []).length, 0);
    const active = products.filter((p) => p.isActive).length;
    if ($t(ids.count))
      $t(ids.count).textContent = `${products.length} products · ${pbeTotal} price entries · ${active} active`;
    const rows = products
      .map((p) => {
        const models = [
          ...new Set((p.pbes || []).map((b) => b.sellingModelType).filter(Boolean)),
        ].join(", ");
        const currencies = [
          ...new Set((p.pbes || []).map((b) => b.currency).filter(Boolean)),
        ].join(", ");
        return (
          `<tr><td><code>${esc(p.code)}</code></td><td>${esc(p.name)}</td>` +
          `<td>${esc(p.type || "—")}${p.componentCount ? ` <span class="muted">· ${p.componentCount} components</span>` : ""}</td>` +
          `<td>${p.isActive ? "✓" : "—"}</td>` +
          `<td>${(p.pbes || []).length}</td>` +
          `<td>${esc(models || "—")}</td>` +
          `<td class="muted">${esc(currencies || "—")}</td></tr>`
        );
      })
      .join("");
    el.innerHTML =
      `<div style="max-height: 440px; overflow-y: auto">` +
      `<table class="products-table"><thead><tr><th>Code</th><th>Name</th><th>Type</th>` +
      `<th>Active</th><th>Price entries</th><th>Selling models</th><th>Currencies</th></tr></thead>` +
      `<tbody>${rows}</tbody></table></div>`;
  } catch (e) {
    el.innerHTML = `<span class="fail">${esc(e.message || e)}</span>`;
  }
}

/**
 * The price books of this org, with what each one actually prices.
 *
 * The book LIST comes from the capture's `pricebooks` axis and the COUNTS from the products payload,
 * and the split is deliberate: a book with no entries in scope would simply not appear if the list
 * were derived from the entries, and "this book prices nothing" is the row most worth seeing. The
 * inactive Forecasting book in the org this was built against is exactly that case.
 *
 * Lives on Pricing rather than on Catalog: a price book is not a ProductCatalog, and showing it under
 * that heading would make the tab claim the org has a hierarchy it does not.
 */
async function pricebookSection(products) {
  let books;
  try {
    books = await fetchAxis("pricebooks", "*", 200);
  } catch {
    return ""; // the prices below are the tab's job; the book summary is an addition, not a dependency
  }
  if (!books.rows || !books.rows.length) return "";

  // Products per book, and entries per book — the two are different numbers whenever a product is
  // priced more than once in a book (several selling models, several currencies).
  const perBook = new Map();
  for (const p of products) {
    for (const b of p.pbes || []) {
      const k = b.pricebook || b.pricebookId || "—";
      if (!perBook.has(k)) perBook.set(k, { products: new Set(), entries: 0 });
      const e = perBook.get(k);
      e.products.add(p.code);
      e.entries++;
    }
  }

  const yes = (v) => (v === true || v === "true" ? "yes" : '<span class="muted">no</span>');
  const rows = books.rows
    .map((b) => {
      const name = b.Name ?? b.key ?? "—";
      const c = perBook.get(name) || { products: new Set(), entries: 0 };
      return (
        `<tr><td><b>${esc(name)}</b></td>` +
        `<td>${yes(b.IsStandard)}</td>` +
        `<td>${yes(b.IsActive)}</td>` +
        `<td>${c.products.size}</td>` +
        `<td>${c.entries}</td></tr>`
      );
    })
    .join("");

  return (
    `<div class="axis-section"><h4>Price books <span class="muted">(${books.rows.length})</span></h4>` +
    `<p class="muted">What organises pricing in this org. Counts are within the current capture's scope.</p>` +
    `<table class="products-table"><thead><tr><th>Price book</th><th>Standard</th><th>Active</th>` +
    `<th>Products</th><th>Entries</th></tr></thead><tbody>${rows}</tbody></table></div>`
  );
}

/**
 * Reference → Price books: the books, the list prices of ONE book, and the pricing rules.
 *
 * The book is chosen in a select ordered by `orderPricebooks`, so its default is the run form's default and never
 * the standard book while another active book prices something (owner, 2026-12-04: one rule everywhere). It was
 * the standard book only, with no way to see another.
 */
async function loadPricing(ids = { host: "csRefPricebooks", count: "csRefPricebooksCount" }) {
  const el = $t(ids.host);
  if (!el) return;
  try {
    const [products, filters] = await Promise.all([fetchProducts(), fetchTestFilters()]);

    // The book summary and the pricing RULES, fetched alongside the prices. `adjustmentSchedules` and
    // `pricingRecipes` are the `rules` surface of the registry: captured, frozen into every baseline and
    // compared on every run, so they have a place to be looked at.
    const [books, rules] = await Promise.all([
      pricebookSection(products),
      axisSections([
        { axis: "adjustmentSchedules", title: "Adjustment schedules" },
        { axis: "pricingRecipes", title: "Pricing recipes" },
        { axis: "rateCards", title: "Rate cards" },
      ]),
    ]);
    const ordered = orderPricebooks(filters.pricebooks || []);
    el.innerHTML =
      books +
      `<div class="axis-section"><h4>List prices</h4>` +
      `<div class="toolbar" style="margin: 4px 0 8px; flex-wrap: wrap">` +
      `<select id="priceBook" class="config-input config-select" style="max-width: 280px">` +
      ordered
        .map((b) => `<option value="${esc(b.id)}">${esc(b.name)}${b.isStandard ? " · standard" : ""}${b.isActive === false ? " · inactive" : ""}</option>`)
        .join("") +
      `</select>` +
      `<input id="priceFilter" class="config-input" type="search" placeholder="filter by code or name…" style="max-width: 260px" />` +
      `<span class="muted" id="priceFilterCount"></span></div>` +
      `<div style="max-height: 440px; overflow: auto" id="priceTableWrap"></div></div>` +
      rules;

    const bookEl = $t("priceBook");
    const input = $t("priceFilter");
    const countEl = $t("priceFilterCount");
    const wrap = $t("priceTableWrap");
    let bodyRows = [];
    // A filter, because a catalog's worth of prices is a LOOKUP: it filters what is rendered, on code and name.
    const applyFilter = () => {
      const q = (input.value || "").trim().toLowerCase();
      let shown = 0;
      for (const tr of bodyRows) {
        const hit = !q || tr.textContent.toLowerCase().includes(q);
        tr.classList.toggle("hidden", !hit);
        if (hit) shown += 1;
      }
      countEl.textContent = q ? `${shown} of ${bodyRows.length} entries match` : `${bodyRows.length} entr${bodyRows.length === 1 ? "y" : "ies"}`;
    };
    const drawBook = () => {
      const bookId = bookEl ? bookEl.value : "";
      const rows = [];
      for (const p of products) {
        for (const b of p.pbes || []) {
          if (b.pricebookId !== bookId) continue;
          rows.push(
            `<tr><td><code>${esc(p.code)}</code></td><td>${esc(p.name)}</td>` +
              `<td>${esc(b.sellingModelType || "—")}</td><td>${esc(b.currency || "—")}</td>` +
              `<td>${b.unitPrice ?? "—"}</td><td>${b.isActive !== false ? "✓" : "—"}</td></tr>`,
          );
        }
      }
      if ($t(ids.count)) $t(ids.count).textContent = `${rows.length} list prices in the chosen book`;
      wrap.innerHTML =
        `<table class="products-table" id="priceTable"><thead><tr><th>Code</th><th>Name</th><th>Selling model</th>` +
        `<th>Currency</th><th>List price</th><th>Active</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
      // Scoped to the price table: the panel also holds the book summary and the rules.
      bodyRows = [...wrap.querySelectorAll("#priceTable tbody tr")];
      applyFilter();
    };
    if (bookEl) bookEl.onchange = drawBook;
    input.oninput = applyFilter;
    drawBook();
  } catch (e) {
    el.innerHTML = `<span class="fail">${esc(e.message || e)}</span>`;
  }
}

window.updateStatusOrg = updateStatusOrg;

document.addEventListener("DOMContentLoaded", () => {
  $t("btnAllHistRefresh")?.addEventListener("click", () => renderHistory("all"));
  $t("btnAllTrashRefresh")?.addEventListener("click", () => renderTrash("all"));
});

// ══ History — the quote tests that ran on this sandbox ═══════════════════
// One shared table for BOTH executors (Method column): the whole point of the
// tool is that an API run and a UI run of the same scenario land on the same
// price, so History has to show them side by side, newest first.

/** Whole-second wall time, the source project's format — no ms, no decimals. */
function fmtDuration(ms) {
  if (typeof ms !== "number" || ms < 0) return "—";
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  return `${Math.floor(total / 60)}m ${total % 60}s`;
}

/**
 * A bulk run's verdict, from the fields its summary actually carries.
 *
 * Lives HERE rather than in `app-bulk.js` so the run form and the History tab give one answer. It
 * mirrors the CLI's three exit codes, which is what stops a browser run and a terminal run from
 * disagreeing about the same numbers:
 *
 *   2 → the run did not test what it was asked to: accounting broken, products REFUSED, or nothing
 *       attempted at all. A run refused before it began has zero refusals and accounting that
 *       trivially adds up, so "nothing attempted" has to be its own test.
 *   1 → products failed or crashed. A test result.
 *   0 → every attempted product was tested and passed.
 *
 * `stopped` is deliberately not a failure: it is an operator's decision, and `stoppedEarly` says so.
 * `interrupted` is NOT in that company and was missing from this function when the bucket was added: a
 * sweep whose products all lost their session had `attempted > 0`, nothing refused, nothing failed and
 * accounting that held — so it returned a green PASSED over a table of INTERRUPTED rows. Nobody chose
 * that outcome and nothing was tested, which is the 2 case, not the 0 case.
 */
function bulkVerdict(r) {
  const c = r.counts || {};
  if (r.accountingHolds === false)
    return { cls: "fail", label: "TOOL DEFECT", why: "the accounting does not add up" };
  if (!c.attempted)
    return { cls: "fail", label: "NOTHING TESTED", why: r.because || "not one product was attempted" };
  if (c.refused)
    return { cls: "fail", label: "PARTIAL", why: `${c.refused} product(s) REFUSED — never tested` };
  if (c.interrupted)
    return {
      cls: "muted",
      label: "PARTIAL",
      why: `${c.interrupted} product(s) INTERRUPTED — the org ended the session, so they were never tested`,
    };
  if (c.failed || c.crashed)
    return { cls: "fail", label: "FAILED", why: `${c.failed || 0} failed · ${c.crashed || 0} crashed` };
  return { cls: "pass", label: "PASSED", why: "" };
}

/**
 * The status cell, per KIND — because the three kinds record their outcome in different fields.
 *
 * This read `r.ok` first and returned FAIL when it was falsy. `ok` is not in the payload and never
 * was, so **every row rendered ✗ FAIL** — invisible only because the list above it was always empty
 * for a separate reason. Measured against the reports on disk: a flow run records
 * `status: "completed" | "failed"`, a regression records `verdict`, and a bulk run records NEITHER —
 * its outcome is its counts.
 */
/**
 * One run's verdict, reduced to a badge variant and a label.
 *
 * `ok` is a THIRD state, not a boolean: `null` means the run neither passed nor failed (unverified,
 * stopped, unknown), and the filter has to be able to tell that from a failure. Collapsing it to
 * false is how ATTENTION would come to be counted as a problem.
 */
function histVerdict(r) {
  if (r.kind === "bulk") {
    const v = bulkVerdict(r);
    // History says PASS / FAIL for every kind, the words of a kit test's report; the sweep's own other words
    // (PARTIAL, NOTHING TESTED, TOOL DEFECT) stay, because they say more than FAIL.
    const label = v.label === "PASSED" ? "PASS" : v.label === "FAILED" ? "FAIL" : v.label;
    return { cls: v.cls === "pass" ? "badge-pass" : "badge-fail", label, ok: v.cls === "pass" };
  }
  if (r.kind === "flow") {
    const failed = r.status === "failed" || (r.counts && r.counts.failed > 0);
    if (failed) return { cls: "badge-fail", label: "FAIL", ok: false };
    if (r.status === "completed") return { cls: "badge-pass", label: "PASS", ok: true };
    return { cls: "badge-none", label: String(r.status || "—").toUpperCase(), ok: null };
  }
  // A regression, or something with no kind we recognise: the verdict is the answer.
  const v = r.verdict || r.status;
  if (v === "PASS") return { cls: "badge-pass", label: "PASS", ok: true };
  // DIFFERS is REGRESSION's cross-org twin — same severity, same red. Listing only REGRESSION here
  // sent it to the muted fallback below, so a red verdict rendered grey and read as "not a failure".
  // ATTENTION is neither: unverified is not a pass and not a failure, so it takes the neutral badge
  // AND `ok: null`, which keeps it out of both filters rather than in the wrong one.
  if (v === "REGRESSION" || v === "DIFFERS") return { cls: "badge-fail", label: String(v), ok: false };
  // Nothing was compared: neither filter may claim it. The word is spaced for the badge, since the
  // verdict vocabulary is written for JSON and a 14-character token does not read on a pill.
  if (v === "NOT_COMPARABLE") return { cls: "badge-none", label: "NOT COMPARABLE", ok: null };
  return { cls: "badge-none", label: String(v || "—"), ok: null };
}

function histStatusCell(r) {
  const v = histVerdict(r);
  // The frozen badge, not a coloured word: `.badge-*` is the design system's "10% tint background +
  // full-strength colour as text" formula, and it is the same pill the report and the header use.
  // The source project inlined its own blue/green hexes; importing those would have put a second
  // palette in a stylesheet whose whole point is that there is one.
  return `<span class="badge ${v.cls}">${esc(v.label)}</span>`;
}

function histWhen(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

/**
 * When a run happened, from its runId when the report does not say.
 *
 * A run id is `{yyyyMMdd}-{HHmmss}-{short}` by construction (DATA-LAYOUT §5) — which is the only
 * timestamp a bulk run's summary carries, since `startedAt` is written per flow report.
 */
function histWhenOf(r) {
  if (r.at) return histWhen(r.at);
  const m = String(r.runId || "").match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/);
  if (!m) return "—";
  return histWhen(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`);
}

/**
 * Every run on this org, newest first — single, bulk and catalog regression in one list.
 *
 * ── This function did not work at all until 2026-07-30, and its symptom was reassuring ──
 *
 * It read `.runs` off a payload whose key is `reports`, so `runs` was always `[]` and the tab said
 * "No runs yet". That reads as an empty org, not as a broken reader — the same shape of defect as
 * the two result renderers beside it, and the reason it survived so long.
 *
 * Its row fields were equally imaginary: `productName`, `total`, `cleaned`, `reportUrl` are not in
 * the payload and never were. What is: `runId`, `kind`, `hasHtml`, `counts`, `at`, `method`,
 * `scenario`, `status`, `verdict`, `productCode`, `quoteName`, `quoteId`, plus the bulk fields.
 *
 * One table for three kinds rather than three tables: they are all "a run on this org", they sort
 * together by time, and a reader looking for what happened last should not have to guess which
 * list to open. `kind` says which, and the columns each kind cannot fill read "—".
 */
// The runs currently loaded, so the filters can narrow WITHOUT a second fetch that could disagree
// with what is on screen.
let _histRuns = null;
// Resolved ONCE per load, because the row builder is synchronous and awaiting per row would be 100
// awaits for one answer. Empty string is the honest fallback: `sfRecordUrl` yields no link, so the
// Salesforce button is absent rather than pointing at nothing.
let _histInstanceUrl = "";

async function renderHistory(prefix) {
  const host = $t(prefix + "History");
  if (!host) return;
  host.innerHTML = '<p class="muted">Loading…</p>';
  try {
    // The one History lists both doors, so it asks for more rows than a subtab that shows one of them.
    const resp = await fetch(`/api/history?limit=${prefix === "all" ? "300&unfinished=1" : 100}`);
    // `reports` — the key the route actually sends. It read `.runs` for the life of this file, and
    // `runs` was therefore always `[]`, so the tab said "No runs yet" on an org with 1243 reports.
    _histRuns = resp.ok ? (await resp.json()).reports || [] : [];
  } catch {
    host.innerHTML = '<p class="muted">Could not read run history.</p>';
    return;
  }
  _histInstanceUrl = await sfInstanceUrl();
  // Bound here rather than at startup: the filters live in a tab that may never be opened, and
  // re-binding on each load is idempotent because they are `onchange` assignments, not listeners.
  // A new filter starts again from the newest page.
  const fromTop = () => {
    _histAllLimit = HIST_PAGE;
    paintHistory(prefix);
  };
  for (const id of [prefix + "HistKind", prefix + "HistStatus", prefix + "HistDoor"]) {
    const el = $t(id);
    if (el) el.onchange = fromTop;
  }
  const search = $t(prefix + "HistSearch");
  if (search) search.oninput = fromTop;
  const cap = prefix.charAt(0).toUpperCase() + prefix.slice(1);
  const delBtn = $t("btn" + cap + "HistDelete");
  if (delBtn) delBtn.onclick = () => histDeleteSelected(prefix);
  paintHistory(prefix);
}

// `corrupt`, `incomplete` and `unsupported` are rows the server lists BECAUSE their result cannot be read
// as one (services/history.ts) — the badge says which, and the Result cell carries the server's reason.
const HIST_KIND = {
  flow: "Single",
  bulk: "Bulk",
  regression: "Catalog",
  unreadable: "—",
  unknown: "—",
  corrupt: "—",
  incomplete: "—",
  unsupported: "—",
};

/**
 * Paint the loaded runs, honouring the two filters.
 *
 * ── Layout taken from the source project's UI-test history, colour from OUR design system ──
 *
 * Adopted from it: a status PILL rather than a coloured word, two-line cells (a name over its id in
 * mono), a right-aligned whole-second Duration column, and small icon actions per row. What was NOT
 * adopted is its palette — it inlines its own blue header and hex pills, and this project's UI is a
 * frozen spec whose exact values live in one stylesheet. So the pills are `.badge-*` (the spec's
 * "10% tint + full-strength text" formula) and the table is `.prices`, whose header already carries
 * the uppercase/letterspaced treatment the spec reserves for table headers.
 *
 * One table for three kinds, not three tables: they are all "a run on this org", they sort together
 * by time, and a reader asking what happened last should not have to guess which list to open. The
 * columns each kind cannot fill read "—".
 */
function paintHistory(prefix) {
  const host = $t(prefix + "History");
  if (!host) return;
  // ── Each section lists its OWN runs ──
  //
  // Both tabs rendered the same unfiltered list, so UI CPQ Tests → History showed API runs under a
  // heading that said these were the tests that ran here. A list in the wrong tab is a false statement
  // about what was executed, and the payload has carried the answer all along: `method`.
  //
  // A catalog regression has NO method — it compares files and never touches an executor — so it stays
  // in the API tab rather than vanishing from both. That is where it has always been shown.
  //
  // The one History ("all") lists both doors, and leaves out only an engine run that a kit action started inside
  // a test's run when that test's row is in the list: the test's row carries it (`nested`).
  const loaded = new Set((_histRuns || []).map((r) => r.runId));
  const mine = (r) =>
    prefix === "all"
      ? !(r.nestedIn && loaded.has(r.nestedIn))
      : prefix === "ui"
        ? r.method === "UI"
        : r.method !== "UI";
  const all = (_histRuns || []).filter(mine);
  // The one History's kind is a chip (`_histAllKind`), not a select; its chips are counted over `all`.
  if (prefix === "all") renderHistKindChips(all);
  const kindF = prefix === "all" ? (_histAllKind === "all" ? "" : _histAllKind) : ($t(prefix + "HistKind") || {}).value || "";
  const statusF = ($t(prefix + "HistStatus") || {}).value || "";
  const doorF = ($t(prefix + "HistDoor") || {}).value || "";
  const words = (($t(prefix + "HistSearch") || {}).value || "").toLowerCase().split(/\s+/).filter(Boolean);
  const runs = all.filter((r) => {
    if (prefix === "all") {
      if (kindF === "other" ? HIST_KIND_CHIPS.some(([k]) => k === histKindKey(r)) : kindF && histKindKey(r) !== kindF) return false;
      if (words.length) {
        const hay = histSearchText(r);
        if (!words.every((w) => hay.includes(w))) return false;
      }
      if (doorF && histDoorOf(r) !== doorF) return false;
      return histStatusMatches(statusF, histAllVerdict(r));
    }
    if (kindF && r.kind !== kindF) return false;
    if (!statusF) return true;
    const ok = histVerdict(r).ok;
    // `ok === null` is neither, so it appears under neither filter — an unverified run is not a
    // pass, and calling it a problem would invent a failure.
    return statusF === "pass" ? ok === true : ok === false;
  });

  const countEl = $t(prefix + "HistCount");
  if (countEl) countEl.textContent = all.length ? `(${all.length})` : "";
  const line = $t(prefix + "HistStatusLine");
  if (line) {
    line.textContent =
      runs.length === all.length
        ? `${all.length} run${all.length === 1 ? "" : "s"} on this org — newest first`
        : `${runs.length} of ${all.length} runs shown`;
  }

  if (!all.length) {
    host.innerHTML =
      prefix === "ui"
        ? '<p class="muted">No UI run yet — run a UI test and it will appear here. ' +
          'API runs are in the API CPQ Tests tab.</p>'
        : '<p class="muted">No runs yet — run a test and it will appear here.</p>';
    updateHistDeleteButtonState(prefix);
    return;
  }
  if (!runs.length) {
    host.innerHTML = '<p class="muted">No run matches this filter.</p>';
    updateHistDeleteButtonState(prefix);
    return;
  }

  if (prefix === "all") {
    // The newest HIST_PAGE rows of the filtered set, more on request: 240 rows at once was a 19,000 px page. The
    // counts above keep counting the whole filtered set; ticks survive a repaint (Show more, Star, Lock).
    const ticked = new Set([...host.querySelectorAll("input.hist-select:checked")].map((cb) => cb.dataset.runid));
    const page = runs.slice(0, _histAllLimit);
    const more = runs.length - page.length;
    if (line && more > 0) line.textContent += ` · the newest ${page.length} on the page`;
    host.innerHTML =
      `<p class="muted" style="margin-bottom:10px">` +
      `Every run on this org, both doors. A bulk run is ONE row; an engine run that a test's action started ` +
      `inside the test's run is shown in that test's row.` +
      `</p>` +
      // `hist-all-table`: tighter cells and a wrapping Test and Result, so Duration, Note and the report buttons
      // stay in view without scrolling sideways. The scroll container stays as a last resort on a narrow window.
      `<div style="overflow-x:auto"><table class="products-table hist-all-table"><thead><tr>` +
      `<th><input type="checkbox" id="allHistSelectAll" title="Tick every row on the page (${page.length}) — only the rows shown under the current filter" /></th>` +
      `<th>When</th><th>Status</th><th>Kind</th><th>Test</th><th>Door</th>` +
      `<th>Result</th><th style="text-align:right">Duration</th><th class="hist-note-col">Note</th>` +
      `<th style="text-align:right">Artifacts</th>` +
      `</tr></thead><tbody>${page.map((r) => histRowAll(r)).join("")}</tbody></table></div>` +
      (more > 0
        ? `<div class="toolbar hist-more" style="margin-top:12px">` +
          `<button type="button" class="btn btn-outline btn-sm" id="btnAllHistMore">Show ${Math.min(HIST_PAGE, more)} more</button>` +
          `<button type="button" class="btn btn-outline btn-sm" id="btnAllHistShowAll">Show all (${runs.length})</button>` +
          `<span class="muted">${more} older run${more === 1 ? "" : "s"} not on the page</span></div>`
        : "");
    host.querySelectorAll("input.hist-select").forEach((cb) => (cb.checked = ticked.has(cb.dataset.runid)));
    const moreBtn = $t("btnAllHistMore");
    if (moreBtn) moreBtn.onclick = () => ((_histAllLimit += HIST_PAGE), paintHistory("all"));
    const allBtn = $t("btnAllHistShowAll");
    if (allBtn) allBtn.onclick = () => ((_histAllLimit = Infinity), paintHistory("all"));
    wireHistoryRowEvents(prefix);
    return;
  }
  const rows = runs.map((r) => histRow(r)).join("");
  host.innerHTML =
    `<p class="muted" style="margin-bottom:10px">` +
    `${prefix === "ui" ? "UI runs only — API runs are in the API CPQ Tests tab. " : ""}` +
    `A bulk run is ONE row — its per-product runs are folded into it, and its own report covers them.` +
    `</p>` +
    `<div style="overflow-x:auto"><table class="products-table"><thead><tr>` +
    `<th><input type="checkbox" id="${prefix}HistSelectAll" title="Select all shown" /></th>` +
    `<th title="Starred">★</th>` +
    `<th title="Locked — a locked run cannot be deleted">&#128274;</th>` +
    `<th>Test Run#</th>` +
    `<th>When</th><th>Status</th><th>Kind</th><th>Subject</th><th>Scenario</th>` +
    `<th>Result</th><th style="text-align:right">Duration</th><th class="hist-note-col">Note</th>` +
    `<th style="text-align:right">Artifacts</th>` +
    `</tr></thead><tbody>${rows}</tbody></table></div>`;
  wireHistoryRowEvents(prefix);
}

/** A name over its id — the source project's two-line cell, and the reason ids stay readable. */
const histTwoLine = (main, sub) =>
  `<div>${main}</div>` + (sub ? `<div class="hist-sub"><code>${sub}</code></div>` : "");

function histRow(r) {
  const x = histRowCells(r);
  return (
    `<tr>` +
    x.select +
    x.star +
    x.lock +
    x.testRun +
    x.when +
    x.status +
    x.kind +
    `<td>${x.subject}</td>` +
    `<td>${x.scenario}</td>` +
    `<td>${x.result}</td>` +
    x.duration +
    x.note +
    x.artifacts +
    `</tr>`
  );
}

/**
 * The cells of one History row, by name: the subtabs' row (`histRow`) and the one History's (`histRowAll`) are
 * built from them, so the star, lock, note and buttons are one piece of markup in both.
 */
function histRowCells(r) {
  const c = r.counts || {};
  // A quote link ONLY when the record can still exist. With cleanup on it is deleted before this
  // renders, and a link that reliably 404s is worse than none.
  const quoteUrl = r.quoteId ? sfRecordUrl(_histInstanceUrl, "Quote", r.quoteId) : "";
  const actions = [
    r.hasHtml
      ? `<a class="btn btn-report btn-sm" href="/reports/${encodeURIComponent(r.runId)}/report.html" ` +
        `target="_blank" rel="noopener" title="Open the report">📄</a>`
      : "",
    r.hasHtml
      ? `<a class="btn btn-report btn-sm" href="/reports/${encodeURIComponent(r.runId)}/report.html" ` +
        `download="report-${esc(r.runId)}.html" title="Download it — the file is self-contained">⬇</a>`
      : "",
    quoteUrl
      ? `<a class="btn btn-sf btn-sm" href="${quoteUrl}" target="_blank" rel="noopener" ` +
        `title="Open the quote in Salesforce">\u{1F310}</a>`
      : "",
  ]
    .filter(Boolean)
    .join(" ");

  // What the run was ABOUT, in the vocabulary of its own kind: a bulk run is a set, a single run is
  // one product, a regression is a baseline.
  let subject = "—";
  let result = "—";
  if (r.kind === "bulk") {
    // `reconstructed` is SAID, never smoothed over: the run wrote no summary, so these counts are
    // the server's arithmetic over its product reports rather than the run's own accounting
    // invariant — and that invariant is the number that says whether a run can be trusted.
    subject = histTwoLine(
      `${r.products != null ? r.products : c.attempted || 0} products` +
        (r.reconstructed ? ` <span class="hist-sub">· counted from products</span>` : ""),
      [r.currency, r.pricebook].filter(Boolean).map(esc).join(" · "),
    );
    result = `${c.passed || 0}/${c.attempted || 0} passed`;
  } else if (r.kind === "flow") {
    subject = histTwoLine(esc(r.productCode || r.quoteName || "—"), esc(r.quoteName || ""));
    result = `${c.passed || 0} passed · ${c.failed || 0} failed · ${c.skipped || 0} skipped`;
  } else if (r.kind === "regression") {
    const bl = (r.baseline && (r.baseline.label || r.baseline)) || "baseline";
    subject = histTwoLine(esc(String(bl)), esc(String((r.capture && (r.capture.id || r.capture)) || "")));
    const parts = [
      c.critical ? `${c.critical} critical` : "",
      c.warning ? `${c.warning} warning` : "",
      c.info ? `${c.info} info` : "",
    ].filter(Boolean);
    result = parts.length ? parts.join(" · ") : "0 findings";
  } else if (r.error && (r.kind === "corrupt" || r.kind === "incomplete" || r.kind === "unsupported")) {
    result = `<span class="hist-sub">${esc(r.error)}</span>`;
  }

  const runId = esc(r.runId || "");
  // A run whose org was never recorded (`org: null` — reports from before they named their org) is listed so it
  // can be found and opened, and nothing on it can be changed: the server refuses every change to it, and the
  // controls say so rather than offering what will be refused.
  const readOnly = r.org === null;
  const ro = ` disabled title="Its org was not recorded — read-only"`;
  return {
    select:
      `<td><input type="checkbox" class="hist-select" data-runid="${runId}"` +
      `${readOnly ? ro : r.locked ? ` disabled title="Locked — unlock it before it can be deleted"` : ""} /></td>`,
    star:
      `<td><button type="button" class="hist-star${r.starred ? " hist-star-on" : ""}" data-runid="${runId}" ` +
      `${readOnly ? ro : `title="${r.starred ? "Starred — click to unstar" : "Click to star"}"`}>${r.starred ? "★" : "☆"}</button></td>`,
    lock:
      `<td><button type="button" class="hist-lock${r.locked ? " hist-lock-on" : ""}" data-runid="${runId}" ` +
      `${readOnly ? ro : `title="${r.locked ? "Locked — click to unlock so it can be deleted" : "Click to lock — a locked run cannot be deleted"}"`}>` +
      `${r.locked ? "&#128274;" : "&#128275;"}</button></td>`,
    // Absent on a run from before this field existed, and on a reconstructed orphan-sweep row
    // (`server.ts`'s `listReports` never invents one for those) — "—" is the honest reading, the
    // same fallback every other optional History cell already uses.
    testRun: `<td><code>${esc(r.testRunNumber || "—")}</code></td>`,
    when: `<td class="hist-when">${esc(histWhenOf(r))}</td>`,
    status: `<td>${histStatusCell(r)}</td>`,
    kind: `<td>${esc(HIST_KIND[r.kind] || r.kind || "—")}</td>`,
    // Inner markup: the two lists wrap these three differently.
    subject,
    scenario: esc(r.scenario || r.method || "—"),
    result,
    duration: `<td style="text-align:right; white-space:nowrap">${esc(fmtDuration(r.durationMs))}</td>`,
    note:
      `<td class="hist-note-col"><input type="text" class="hist-note" data-runid="${runId}" value="${esc(r.note || "")}" ` +
      `${readOnly ? `readonly placeholder="org not recorded — read-only"` : `placeholder="Add a note…"`} /></td>`,
    artifacts: `<td style="text-align:right; white-space:nowrap">${actions || '<span class="muted">—</span>'}</td>`,
  };
}

// ══ The one History (top-level tab, prefix "all") ═══════════════════════
//
// The same list, the same controls; a run of a kit test (it carries `test`) is shown as the kit's report has it.
// An old-engine run keeps the cells it has in the subtabs: `histVerdict` and the Subject / Result of `histRow`.

/** The Kind filter's key: `test:<kind>` for a kit test's run (`test:example` for the tool's own examples), else the old kind. */
function histKindKey(r) {
  if (r.test) return `test:${r.example ? "example" : r.test.kind || "test"}`;
  return r.kind;
}

/** read / api / ui: a kit run's door as it recorded it; an old-engine run's from its method; a comparison has none. */
function histDoorOf(r) {
  if (r.door) return r.door;
  if (r.method === "UI") return "ui";
  if (r.method === "API") return "api";
  return "";
}

/**
 * The status of a row in the one History. A kit run's is its report's: PASS, FAIL, INFO, or "did not finish,
 * stopped at step N" for a run that did not reach its end, which is not a failed check (REDESIGN 10.3). An old
 * run's is what the subtabs show. `ok` feeds "Passed only" / "Problems only" as there; a run that did not finish
 * is a problem (its script must be looked at), INFO is neither.
 */
function histAllVerdict(r) {
  if (r.test && r.kind !== "incomplete") {
    // The step it stopped at is said under the result ("stopped at step N: …").
    if (r.stopped) return { key: "STOPPED", cls: "badge-stopped", label: "DID NOT FINISH", ok: false };
    const v = r.verdictKit || "";
    if (v === "PASS") return { key: "PASS", cls: "badge-pass", label: "PASS", ok: true };
    if (v === "FAIL") return { key: "FAIL", cls: "badge-fail", label: "FAIL", ok: false };
    if (v === "INFO") return { key: "INFO", cls: "badge-none", label: "INFO", ok: null };
  }
  const old = histVerdict(r);
  return { key: old.ok === true ? "PASS" : old.ok === false ? "FAIL" : "", ...old };
}

const HIST_TEST_KIND = { story: "Story", scenario: "Scenario", org: "Org", catalog: "Catalog test", pricing: "Pricing", example: "Example" };

/** The verdict per acceptance criterion, compact: "AC1 PASS · AC2 FAIL". */
function histCriteriaCell(r) {
  const acs = Array.isArray(r.criteria) ? r.criteria : [];
  if (!acs.length) return "";
  const cls = (v) => (v === "PASS" ? "hist-ac-pass" : v === "FAIL" ? "hist-ac-fail" : "hist-ac-info");
  return (
    `<div class="hist-acs">` +
    acs.map((a) => `<span class="hist-ac">${esc(a.id)} <span class="${cls(a.verdict)}">${esc(a.verdict)}</span></span>`).join(" · ") +
    `</div>`
  );
}

/** The one History's tick box: a locked row can be ticked too, since Star and Lock act on the ticked rows. */
function histAllSelect(r) {
  const ro = r.org === null ? ` disabled title="Its org was not recorded — read-only"` : "";
  return `<td><input type="checkbox" class="hist-select" data-runid="${esc(r.runId)}"${r.locked ? ` data-locked="1"` : ""}${ro} /></td>`;
}

/** The When cell with the row's marks: starred, locked. The columns for them are gone; the toolbar sets them. */
function histAllWhen(r, whenCell) {
  const marks =
    (r.starred ? `<span class="hist-mark hist-mark-star" title="Starred">★</span>` : "") +
    (r.locked ? `<span class="hist-mark" title="Locked — it cannot be deleted">&#128274;</span>` : "");
  return marks ? whenCell.replace(/<\/td>$/, ` ${marks}</td>`) : whenCell;
}

/** The ticked rows of the one History. */
function histAllTicked() {
  const host = $t("allHistory");
  const ids = host ? [...host.querySelectorAll("input.hist-select:checked")].map((cb) => cb.dataset.runid) : [];
  return ids.map((id) => (_histRuns || []).find((r) => r.runId === id)).filter(Boolean);
}

/** Star and Lock beside Delete: enabled with a selection; each says what a press will do. */
function updateHistAllMarkButtons() {
  const rows = histAllTicked();
  const star = $t("btnAllHistStar");
  const lock = $t("btnAllHistLock");
  if (star) {
    star.disabled = !rows.length;
    star.textContent = rows.length && rows.every((r) => r.starred) ? `☆ Unstar (${rows.length})` : rows.length ? `★ Star (${rows.length})` : "★ Star";
  }
  if (lock) {
    lock.disabled = !rows.length;
    lock.innerHTML = rows.length && rows.every((r) => r.locked) ? `&#128275; Unlock (${rows.length})` : rows.length ? `&#128274; Lock (${rows.length})` : "&#128274; Lock";
  }
  // A locked run is never deleted: Delete counts the ticked rows that are not locked.
  const del = $t("btnAllHistDelete");
  if (del) {
    const n = rows.filter((r) => !r.locked).length;
    del.disabled = n === 0;
    // Only rows drawn on the page can be ticked, so the count is of the rows shown under the current filter.
    del.textContent = n ? `Delete ${n} ticked of the shown` : "Delete selected";
    del.title = n ? `${n} ticked row(s) among the rows shown under the current filter and page; locked rows are never deleted` : "";
  }
}

/** Set one mark (starred or locked) on every ticked row: on, unless all of them have it already. */
async function histAllMark(field) {
  const rows = histAllTicked();
  if (!rows.length) return;
  const next = !rows.every((r) => r[field]);
  const keep = new Set(rows.map((r) => r.runId));
  for (const row of rows) {
    if (!!row[field] === next) continue;
    try {
      const r = await fetch("/api/history/meta", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId: row.runId, [field]: next }),
      });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
      row[field] = next;
    } catch (e) {
      console.error(field + " failed:", e.message);
    }
  }
  paintHistory("all");
  // The table was rebuilt: tick the same rows again, so Star then Lock needs one selection.
  const host = $t("allHistory");
  if (host) host.querySelectorAll("input.hist-select").forEach((cb) => (cb.checked = keep.has(cb.dataset.runid)));
  updateHistAllMarkButtons();
}

function histRowAll(r) {
  const x = histRowCells(r);
  const door = `<td class="hist-door">${esc(histDoorOf(r) || "—")}</td>`;
  // An old-engine run, or a row whose result cannot be read: the cells the subtabs show, the Scenario under the
  // Subject in the Test column, a Door, and no Checks (an engine run counts steps, not checks).
  if (!r.test || r.kind === "corrupt" || r.kind === "incomplete" || r.kind === "unsupported") {
    return (
      `<tr>` +
      histAllSelect(r) + histAllWhen(r, x.when) + x.status + x.kind +
      // No Test Run# column here: the number is kept as a sub-line of the Test cell.
      `<td class="hist-test">${x.subject}<div class="hist-sub">${x.scenario}</div>` +
      (r.testRunNumber ? `<div class="hist-sub"><code>${esc(r.testRunNumber)}</code></div>` : "") +
      `</td>` +
      door +
      `<td class="hist-result">${x.result}</td>` +
      x.duration + x.note + x.artifacts +
      `</tr>`
    );
  }
  const verdict = histAllVerdict(r);
  const stoppedLine = r.stopped
    ? `<div class="hist-sub">stopped at step ${esc(r.stopped.step)}${r.stopped.name ? `: ${esc(r.stopped.name)}` : ""}</div>`
    : "";
  const findings = [
    r.findingsFail ? `${r.findingsFail} FAIL finding${r.findingsFail === 1 ? "" : "s"}` : "",
    r.findingsInfo ? `${r.findingsInfo} INFO` : "",
  ].filter(Boolean);
  const nested = (r.nested || [])
    .map((n) =>
      n.hasHtml
        ? `<a href="/reports/${encodeURIComponent(n.runId)}/report.html" target="_blank" rel="noopener" ` +
          `title="The engine run its action started: ${esc(n.runId)}">${esc(n.testRunNumber || n.runId)}</a>`
        : esc(n.testRunNumber || n.runId),
    )
    .join(", ");
  const result =
    (histCriteriaCell(r) || (r.stopped ? "" : `<span class="muted">no criteria</span>`)) +
    stoppedLine +
    (findings.length ? `<div class="hist-sub">${findings.join(" · ")}</div>` : "") +
    (nested ? `<div class="hist-sub">engine run inside: ${nested}</div>` : "");
  const kind = HIST_TEST_KIND[r.example ? "example" : r.test.kind] || r.test.kind || "—";
  const mark = r.purpose ? ` <span class="hist-sub">· ${esc(r.purpose === "exploration" ? "walk" : r.purpose)}</span>` : "";
  return (
    `<tr>` +
    histAllSelect(r) + histAllWhen(r, x.when) +
    `<td><span class="badge ${verdict.cls}">${esc(verdict.label)}</span></td>` +
    `<td>${esc(kind)}</td>` +
    `<td class="hist-test"><b>${esc(r.test.id)}</b>${mark}<div class="hist-sub">${esc(r.test.title || "")}</div></td>` +
    door +
    `<td class="hist-result">${result}</td>` +
    x.duration + x.note + x.artifacts +
    `</tr>`
  );
}

/** The words a row is found by in the one History's search: test id and title, note, run id, TR number, subject, purpose. */
function histSearchText(r) {
  return [
    r.test && r.test.id,
    r.test && r.test.title,
    r.note,
    r.runId,
    r.testRunNumber,
    r.scenario,
    r.productCode,
    r.quoteName,
    // The purpose word the row shows beside the test ("walk" for an exploration), so typing it finds those rows.
    r.purpose === "exploration" ? "walk" : r.purpose,
    ...(r.nested || []).map((n) => n.testRunNumber),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

// The kind chips, in this order; only the kinds present in the loaded runs are shown, after All.
const HIST_KIND_CHIPS = [
  ["test:story", "Stories"],
  ["test:scenario", "Scenarios"],
  ["test:org", "Org checks"],
  ["test:catalog", "Catalog"],
  ["test:pricing", "Pricing"],
  ["test:example", "Examples"],
  ["flow", "Single"],
  ["bulk", "Bulk"],
  ["regression", "Catalog comparison"],
];
let _histAllKind = "all";
// How many rows of the filtered set the one History draws: the newest page, more on request.
const HIST_PAGE = 50;
let _histAllLimit = HIST_PAGE;

/**
 * The one History's status filter: Any · PASS · FAIL · INFO · Did not finish · Problems. "Passed only" and
 * "Problems only" were beside PASS and FAIL and gave the same rows; Problems is FAIL or did not finish.
 */
function histStatusMatches(statusF, verdict) {
  if (!statusF) return true;
  if (statusF === "problems") return verdict.ok === false;
  return verdict.key === statusF;
}

/** The chip row: the Tests page's markup (`renderKitKinds`), a `subtab` per kind with its count beside it. */
function renderHistKindChips(rows) {
  const host = $t("allHistKinds");
  if (!host) return;
  const counts = new Map();
  for (const r of rows) counts.set(histKindKey(r), (counts.get(histKindKey(r)) || 0) + 1);
  const known = new Set(HIST_KIND_CHIPS.map(([k]) => k));
  // Rows whose result cannot be read (corrupt, incomplete, a newer format) have kinds of their own: one chip.
  const other = [...counts].filter(([k]) => !known.has(k)).reduce((n, [, c]) => n + c, 0);
  const chips = [["all", "All", rows.length], ...HIST_KIND_CHIPS.filter(([k]) => counts.get(k)).map(([k, label]) => [k, label, counts.get(k)])];
  if (other) chips.push(["other", "Unreadable", other]);
  if (!chips.some(([k]) => k === _histAllKind)) _histAllKind = "all";
  host.innerHTML = chips
    .map(([k, label, n]) => `<button class="subtab ${k === _histAllKind ? "active" : ""}" data-hist-kind="${k}">${esc(label)} <span class="muted">${n}</span></button>`)
    .join(" ");
  host.querySelectorAll("[data-hist-kind]").forEach((b) =>
    b.addEventListener("click", () => {
      _histAllKind = b.dataset.histKind;
      _histAllLimit = HIST_PAGE;
      paintHistory("all");
    }),
  );
}

/** Opened from the header (`switchSection`): the list, unless the Recycle Bin is the panel on screen. */
window.onHistorySection = () => {
  const bin = $t("hist-recycle");
  if (bin && !bin.classList.contains("hidden")) renderTrash("all");
  else renderHistory("all");
};

/**
 * (Re-)bind the row-level controls `paintHistory` just rendered — checkboxes, star buttons, note
 * fields, and the select-all box in the header. Called after EVERY paint, because the table is
 * rebuilt wholesale each time (same reason the picker forms re-bind their own checkboxes on re-render)
 * — an old handler bound to a replaced element would silently do nothing.
 */
function wireHistoryRowEvents(prefix) {
  const host = $t(prefix + "History");
  if (!host) return;

  host.querySelectorAll("input.hist-select").forEach((cb) => {
    cb.onchange = () => updateHistDeleteButtonState(prefix);
  });

  const selectAll = $t(prefix + "HistSelectAll");
  if (selectAll) {
    selectAll.checked = false;
    selectAll.onchange = () => {
      // A locked row's checkbox stays disabled and unticked — "select all" must not be the one path
      // that gets a locked run into the delete request the server would refuse anyway.
      host
        .querySelectorAll("input.hist-select:not(:disabled)")
        .forEach((cb) => (cb.checked = selectAll.checked));
      updateHistDeleteButtonState(prefix);
    };
  }

  host.querySelectorAll("button.hist-star").forEach((btn) => {
    btn.onclick = () => histToggleStar(prefix, btn.dataset.runid);
  });

  host.querySelectorAll("button.hist-lock").forEach((btn) => {
    btn.onclick = () => histToggleLock(prefix, btn.dataset.runid);
  });

  host.querySelectorAll("input.hist-note").forEach((inp) => {
    // Saved on blur — typing itself does nothing, so a note is never half-sent mid-keystroke. Enter
    // commits immediately by moving focus away, the same shortcut a form submit would give for free.
    inp.addEventListener("blur", () => histSaveNote(prefix, inp.dataset.runid, inp.value));
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") inp.blur();
    });
  });

  updateHistDeleteButtonState(prefix);
}

/** The "Delete selected" button reflects reality — disabled when nothing is ticked, never guessed. */
function updateHistDeleteButtonState(prefix) {
  const cap = prefix.charAt(0).toUpperCase() + prefix.slice(1);
  const btn = $t("btn" + cap + "HistDelete");
  if (!btn) return;
  const host = $t(prefix + "History");
  const checked = host ? host.querySelectorAll("input.hist-select:checked").length : 0;
  btn.disabled = checked === 0;
  btn.textContent = checked ? `Delete selected (${checked})` : "Delete selected";
  if (prefix === "all") updateHistAllMarkButtons();
}

/**
 * Star or unstar one run. Updates the CACHED row (`_histRuns`) rather than re-fetching — the server
 * already has the new value, and a full reload here would also re-fetch every OTHER row for one flip.
 */
async function histToggleStar(prefix, runId) {
  const row = (_histRuns || []).find((r) => r.runId === runId);
  const next = !(row && row.starred);
  try {
    const r = await fetch("/api/history/meta", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId, starred: next }),
    });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    if (row) row.starred = next;
    paintHistory(prefix);
  } catch (e) {
    console.error("star failed:", e.message);
  }
}

/**
 * Lock or unlock one run. A locked run's checkbox is disabled (see `histRow`), so this is the ONLY
 * client-side path to selecting it for delete afterward — and `/api/history/delete` enforces the same
 * rule server-side regardless, so a stale page cannot delete a locked run just by being out of date.
 */
async function histToggleLock(prefix, runId) {
  const row = (_histRuns || []).find((r) => r.runId === runId);
  const next = !(row && row.locked);
  try {
    const r = await fetch("/api/history/meta", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId, locked: next }),
    });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    if (row) row.locked = next;
    paintHistory(prefix);
  } catch (e) {
    console.error("lock failed:", e.message);
  }
}

/** Save a note on blur. Best-effort: a failed save is logged, not thrown at the person typing. */
async function histSaveNote(prefix, runId, note) {
  const row = (_histRuns || []).find((r) => r.runId === runId);
  if (row && row.note === note) return; // unchanged — nothing to save
  try {
    const r = await fetch("/api/history/meta", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId, note }),
    });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    if (row) row.note = note;
  } catch (e) {
    console.error("note save failed:", e.message);
  }
}

/**
 * Move every ticked run's report files to the Recycle Bin. States plainly, in the warning itself, what
 * this does NOT do (touch Salesforce) and what it DOES instead of destroying anything outright — the
 * one confusion a "Delete" button on a QA tool must never risk leaving open. A locked run's checkbox is
 * already disabled (see `histRow`), so this dialog is the second, explicit gate: the operator must
 * still read it and click OK, never Enter-through-a-toast, before anything moves.
 */
async function histDeleteSelected(prefix) {
  const host = $t(prefix + "History");
  if (!host) return;
  // In the one History a locked row can be ticked (for Unlock); it is never sent for deletion.
  const ids = [...host.querySelectorAll("input.hist-select:checked")].filter((cb) => !cb.dataset.locked).map((cb) => cb.dataset.runid);
  if (!ids.length) return;
  const n = ids.length;
  // In the one History a test's row carries the engine runs nested in it: they go to the bin with it, or they
  // would come back as rows of their own.
  const nestedIds =
    prefix === "all"
      ? ids.flatMap((id) => ((_histRuns || []).find((r) => r.runId === id)?.nested || []).map((x) => x.runId))
      : [];
  // Named by Test Run#, not runId or a bare count — the number an operator actually recognises, for
  // any of the four kinds a selected row can be (API/UI × single/bulk; this dialog is shared by all).
  // "—" for a run that predates this field (or a reconstructed orphan-sweep row), the same fallback
  // History itself uses.
  const trLabel = ids
    .map((id) => {
      const row = (_histRuns || []).find((r) => r.runId === id);
      return row?.testRunNumber || (prefix === "all" && row?.test ? row.test.id : "—");
    })
    .join(", ");
  // Said in the dialog: only ticked rows of the page shown are moved — not every run the filter matches.
  const scope = prefix === "all" ? `${n} ticked row${n === 1 ? "" : "s"}, among the rows shown under the current filter and page:\n` : "";
  const ok = confirm(
    `⚠ Move ${scope}${trLabel} — test report${n === 1 ? "" : "s"} to the Recycle Bin?\n\n` +
      `This only removes the report files (screenshots, video, HTML) from the History list — it does ` +
      `NOT delete anything from Salesforce.\n\n` +
      `The report${n === 1 ? " stays" : "s stay"} recoverable in the Recycle Bin for 30 days, after ` +
      `which it is purged automatically and cannot be restored.\n\n` +
      `Click OK to move ${n === 1 ? "it" : "them"} to the Recycle Bin, or Cancel to keep everything as is.`,
  );
  if (!ok) return;

  const cap = prefix.charAt(0).toUpperCase() + prefix.slice(1);
  const btn = $t("btn" + cap + "HistDelete");
  if (btn) btn.disabled = true;
  try {
    const r = await fetch("/api/history/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: [...ids, ...nestedIds] }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    if (j.refused && j.refused.length) {
      const lines = j.refused.map((x) => `${x.runId}: ${x.reason}`).join("\n");
      alert(`${j.refused.length} report(s) were not moved to the Recycle Bin:\n\n${lines}`);
    }
  } catch (e) {
    alert(`Delete failed: ${e.message}`);
  }
  await renderHistory(prefix);
}

// ══ Recycle Bin — trashed runs, restorable for 30 days ═══════════════════
// One shared list for both executors, the same split History uses: `method` says which door ran it,
// and a catalog regression (no `method`) has no executor so it stays out of the UI tab's bin.

let _trashEntries = null;

async function renderTrash(prefix) {
  const host = $t(prefix + "Trash");
  if (!host) return;
  host.innerHTML = '<p class="muted">Loading…</p>';
  try {
    const resp = await fetch("/api/trash");
    _trashEntries = resp.ok ? (await resp.json()).entries || [] : [];
  } catch {
    host.innerHTML = '<p class="muted">Could not read the Recycle Bin.</p>';
    return;
  }
  const cap = prefix.charAt(0).toUpperCase() + prefix.slice(1);
  const restoreBtn = $t("btn" + cap + "TrashRestore");
  if (restoreBtn) restoreBtn.onclick = () => trashRestoreSelected(prefix);
  paintTrash(prefix);
}

function paintTrash(prefix) {
  const host = $t(prefix + "Trash");
  if (!host) return;
  const mine = (r) => (prefix === "all" ? true : prefix === "ui" ? r.method === "UI" : r.method !== "UI");
  const entries = (_trashEntries || []).filter(mine);

  const countEl = $t(prefix + "TrashCount");
  if (countEl) countEl.textContent = entries.length ? `(${entries.length})` : "";

  if (!entries.length) {
    host.innerHTML = '<p class="muted">Empty — nothing deleted is waiting to be purged.</p>';
    updateTrashRestoreButtonState(prefix);
    return;
  }

  const rows = entries.map((r) => trashRow(r)).join("");
  host.innerHTML =
    `<div style="overflow-x:auto"><table class="products-table"><thead><tr>` +
    `<th><input type="checkbox" id="${prefix}TrashSelectAll" title="Select all shown" /></th>` +
    `<th>Deleted</th><th>Kind</th><th>Subject</th><th>Scenario</th>` +
    `<th style="text-align:right">Purges in</th>` +
    `</tr></thead><tbody>${rows}</tbody></table></div>`;
  wireTrashRowEvents(prefix);
}

function trashRow(r) {
  const runId = esc(r.runId || "");
  const subject = esc(r.productCode || r.quoteName || (r.products != null ? `${r.products} products` : "—"));
  const purgesIn =
    r.daysRemaining == null
      ? "—"
      : r.daysRemaining === 0
        ? "due any time"
        : `${r.daysRemaining} day${r.daysRemaining === 1 ? "" : "s"}`;
  return (
    `<tr>` +
    `<td><input type="checkbox" class="trash-select" data-runid="${runId}"${r.org === null ? ` disabled title="Its org was not recorded — it cannot be restored from here"` : ""} /></td>` +
    `<td class="hist-when">${esc(histWhen(r.deletedAt))}</td>` +
    `<td>${esc(HIST_KIND[r.kind] || r.kind || "—")}</td>` +
    `<td>${subject}</td>` +
    `<td>${esc(r.scenario || r.method || "—")}</td>` +
    `<td style="text-align:right; white-space:nowrap">${purgesIn}</td></tr>`
  );
}

function wireTrashRowEvents(prefix) {
  const host = $t(prefix + "Trash");
  if (!host) return;
  host.querySelectorAll("input.trash-select").forEach((cb) => {
    cb.onchange = () => updateTrashRestoreButtonState(prefix);
  });
  const selectAll = $t(prefix + "TrashSelectAll");
  if (selectAll) {
    selectAll.checked = false;
    selectAll.onchange = () => {
      host.querySelectorAll("input.trash-select").forEach((cb) => (cb.checked = selectAll.checked));
      updateTrashRestoreButtonState(prefix);
    };
  }
  updateTrashRestoreButtonState(prefix);
}

function updateTrashRestoreButtonState(prefix) {
  const cap = prefix.charAt(0).toUpperCase() + prefix.slice(1);
  const btn = $t("btn" + cap + "TrashRestore");
  if (!btn) return;
  const host = $t(prefix + "Trash");
  const checked = host ? host.querySelectorAll("input.trash-select:checked").length : 0;
  btn.disabled = checked === 0;
  btn.textContent = checked ? `Restore selected (${checked})` : "Restore selected";
}

/** Move every ticked run back out of the Recycle Bin and into History. */
async function trashRestoreSelected(prefix) {
  const host = $t(prefix + "Trash");
  if (!host) return;
  const ids = [...host.querySelectorAll("input.trash-select:checked")].map((cb) => cb.dataset.runid);
  if (!ids.length) return;
  const cap = prefix.charAt(0).toUpperCase() + prefix.slice(1);
  const btn = $t("btn" + cap + "TrashRestore");
  if (btn) btn.disabled = true;
  try {
    const r = await fetch("/api/trash/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ids }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    if (j.refused && j.refused.length) {
      const lines = j.refused.map((x) => `${x.runId}: ${x.reason}`).join("\n");
      alert(`${j.refused.length} report(s) could not be restored:\n\n${lines}`);
    }
  } catch (e) {
    alert(`Restore failed: ${e.message}`);
  }
  await renderTrash(prefix);
}

// ══ Catalog tab — the RLM catalog hierarchy (reference, not a test) ══════
async function renderCatalogs(ids = { host: "csRefCatalogs", count: "csRefCatalogsCount" }) {
  const host = $t(ids.host);
  if (!host) return;
  host.innerHTML = '<p class="muted">Loading…</p>';
  let data;
  try {
    const resp = await fetch("/api/core/catalogs");
    if (!resp.ok) throw new Error((await resp.json()).error || "load failed");
    data = await resp.json();
  } catch (e) {
    host.innerHTML = `<p class="muted">${esc(e.message)}</p>`;
    return;
  }
  const countEl = $t(ids.count);
  if (countEl)
    countEl.textContent = `${data.count} catalogs · ${data.categories} categories · ${data.products} products`;

  // ── No hierarchy is an ANSWER, and it says where the products DID go ──
  //
  // A blank panel cannot be told apart from a broken one: an org with zero ProductCatalog rows first
  // read as a failure to load, and the question it produced was which catalogs had not been read. A
  // hierarchy is OPTIONAL in Revenue Cloud — the Browse Catalogs quote flow walks it, and products
  // priced through a pricebook need none — so zero is a fact about the org, not a gap in the read.
  //
  // The price books themselves live on the PRICING tab, with their entry counts, rather than being
  // mirrored here: they are a different thing that answers the same question, and showing them twice
  // would make this tab claim they are catalogs.
  if (!(data.catalogs || []).length) {
    host.innerHTML =
      '<p class="muted">This org has <b>no ProductCatalog records</b> — nothing was missed.<br>' +
      "A catalog hierarchy (ProductCatalog → ProductCategory → products) is optional: it is what the " +
      "<b>Browse Catalogs</b> quote flow walks, and products priced through a price book need none.</p>" +
      '<p class="muted">This org prices through price books — see <b>Price books</b> for the books and ' +
      "their entry counts, and <b>Products</b> for the catalogue itself.</p>";
    return;
  }

  const rows = (data.catalogs || [])
    .map((c) => {
      const cats = c.categories
        .map(
          (k) =>
            `${esc(k.name)}${k.productCodes.length ? ` <span class="muted">(${k.productCodes.length})</span>` : ""}`,
        )
        .join(", ");
      return (
        `<tr><td><b>${esc(c.name)}</b></td>` +
        `<td><code>${esc(c.code || "—")}</code></td>` +
        `<td>${esc(c.catalogType || "—")}</td>` +
        `<td>${c.categories.length}</td>` +
        `<td>${c.productCodes.length}</td>` +
        `<td class="muted">${cats || "—"}</td></tr>`
      );
    })
    .join("");
  host.innerHTML =
    `<table class="products-table"><thead><tr><th>Catalog</th><th>Code</th><th>Type</th>` +
    `<th>Categories</th><th>Products</th><th>Category breakdown</th></tr></thead>` +
    `<tbody>${rows}</tbody></table>`;
}

// ══════════════════════════════════════════════════════════
// ── Attributes / Structure — read from the CAPTURE, per axis ──
// ══════════════════════════════════════════════════════════
//
// ── What was here, and why it could never have worked ──
//
// Both tabs fetched `/api/core/pcm` — a DECLARED 501 — and expected a
// `{attributes: {[productId]: …}, bundles: {[parentId]: …}}` graph that no capture produces. So each
// rendered the refusal text as its content, on every open, and the route's own stated reason ("no
// consumer yet") was false the whole time: two tabs were fetching it. The route is gone rather than
// built, because the shape it promised does not exist here — a capture holds flat rows per axis, keyed
// business-naturally, and building the graph would have meant a second model of the catalog living in
// the delivery layer.
//
// ── Why these are business views and not axis dumps ──
//
// The sentence that made this necessary was `"No product attributes discovered in this org."` It is
// true of ONE axis — the product ATTACHMENT — and false about an org whose attribute LIBRARY is full,
// because definitions, picklists, values and categories live on other axes entirely. Four facts
// (LIVE · EMPTY · ABSENT · UNKNOWN) had collapsed into one sentence, and the reader concluded the org
// was bare.
//
// So each tab answers its question in business words — what can be configured, what is inside a
// bundle — and states the attachment count from COVERAGE rather than counting it here, so the screen
// and the capture cannot disagree about the same number.

let _covCache = null;
async function fetchCoverage() {
  if (_covCache) return _covCache;
  const resp = await fetch("/api/core/catalog");
  if (!resp.ok) throw new Error((await resp.json()).error || "load failed");
  _covCache = await resp.json();
  return _covCache;
}

/**
 * One axis's captured rows. `fields=*` by default: a purpose-built view knows which columns it means
 * to render, and the route's derived default (identity, meaning, money, window) is the right answer
 * for a generic table and the wrong one here — an attribute's `DataType` is none of those.
 */
async function fetchAxis(axis, fields = "*", limit = 500) {
  const resp = await fetch(
    `/api/core/rows?axis=${encodeURIComponent(axis)}&fields=${encodeURIComponent(fields)}&limit=${limit}`,
  );
  if (!resp.ok) throw new Error((await resp.json()).error || `${axis}: load failed`);
  return resp.json();
}

/**
 * ONE axis of the capture, rendered as a section: a heading, and either its rows or the reason there
 * are none.
 *
 * ── Why this is generic rather than a function per tab ──
 *
 * The capture holds 56 axes and this section had bespoke renderers for four of them, so the other 52
 * were invisible. On the first real org it met, most of the axes that org populates —
 * `relationshipTypes`, `attributeScopes`, `adjustmentSchedules`, `pricingRecipes`, the usage/rating
 * policies — were captured, frozen into every baseline, and unreachable from the UI.
 *
 * That gap matters because of what `compare` does: it unions the axes of the baseline and the current
 * capture (rlm-baseline/compare.ts) and reports a difference on ANY of them. So a regression could
 * name `usageOveragePolicies` while the tool offered nowhere to look at it. A finding an operator
 * cannot inspect is a finding they cannot act on.
 *
 * ── The three outcomes, all stated ──
 *
 * ABSENT (the org lacks the object), EMPTY (readable, no rows) and rows are DIFFERENT answers, and a
 * blank panel collapses all three into "broken". The capture already distinguishes them, so the UI
 * does too — the same PROVEN-or-INERT-with-a-reason rule the gates follow.
 */
async function axisSection(axis, title, opts = {}) {
  let d;
  try {
    d = await fetchAxis(axis, opts.fields || "*", opts.limit || 200);
  } catch (e) {
    return `<div class="axis-section"><h4>${esc(title)}</h4><p class="muted">${esc(e.message)}</p></div>`;
  }

  const head = `<div class="axis-section"><h4>${esc(title)} <span class="muted">${
    d.total ? `(${d.total})` : ""
  }</span></h4>`;

  if (d.state === "ABSENT") {
    return `${head}<p class="muted">This org does not have <code>${esc(d.object)}</code> — the object itself is missing, so nothing was read.</p></div>`;
  }
  if (!d.rows || !d.rows.length) {
    return `${head}<p class="muted">None. <code>${esc(d.object)}</code> is readable and holds no rows — a fact about this org, not a gap in the read.</p></div>`;
  }

  // The capture's own column list, minus the synthetic key: `key` is the comparison identity, useful
  // to the engine and noise to a reader who can already see the columns it was built from.
  const cols = (opts.columns || d.columns || []).filter((c) => c !== "key");
  const rows = d.rows
    .map(
      (r) =>
        `<tr>${cols
          .map((c) => {
            const v = r[c];
            return `<td>${v === null || v === undefined || v === "" ? '<span class="muted">—</span>' : esc(String(v))}</td>`;
          })
          .join("")}</tr>`,
    )
    .join("");

  const more =
    d.total > d.rows.length
      ? `<p class="muted">Showing ${d.rows.length} of ${d.total}.</p>`
      : "";

  return (
    `${head}<div style="overflow-x:auto"><table class="products-table"><thead><tr>` +
    cols.map((c) => `<th>${esc(c)}</th>`).join("") +
    `</tr></thead><tbody>${rows}</tbody></table></div>${more}</div>`
  );
}

/** Several axis sections, in the given order, fetched together. */
async function axisSections(specs) {
  const parts = await Promise.all(specs.map((s) => axisSection(s.axis, s.title, s.opts || {})));
  return parts.join("");
}

// ── The tab caches, invalidated by the ACT that changes the data ──
//
// Each tab caches its payload so switching tabs does not re-hit the server. After a discover writes a
// NEW capture those caches hold the previous one — and a screen rendering yesterday's catalog beside
// today's capture id is a worse failure than a stale button, because it looks like it worked. So the
// invalidation belongs to the act itself, not to a "Refresh" button somebody has to remember.
function invalidateTabCaches() {
  _covCache = null;
  _productsCache = null;
  catalogCache = null;
}
window.invalidateTabCaches = invalidateTabCaches;

// ══════════════════════════════════════════════════════════
// ── Baseline — the only tab in this section that ACTS ──────
// ══════════════════════════════════════════════════════════
//
// Two acts, and they are deliberately not symmetrical. `catalog` is file-to-file: read the org, write a
// capture, freeze what it said — no records, no write gate. `priced` needs a live sweep, because a
// computed price only exists once something priced a real cart. So one is a click and the other is a run
// with cleanup, and the screen says which is which rather than presenting them as a pair.

/**
 * A priced etalon's label IS its price book's name, slugged.
 *
 * Chosen over a currency suffix because the browser cannot form one: `/api/core/filters` serves the
 * book's id, name, standard/active flags and product count, and no currency — the currency lives on the
 * entries and is only final once the sweep resolves it. The name is known BEFORE the run, so the
 * destination file is known before the run, and no label has to be assigned after the fact.
 */
function bookLabel(name) {
  return String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** The ACTIVE books, for the selector. Inactive ones are omitted: pricing through one yields nothing. */
async function fillBookSelector(selId = "csCollectBook") {
  const sel = $t(selId);
  if (!sel) return;
  try {
    // The same order, and so the same default, as the run form's book (`orderPricebooks`): never the standard
    // book first while another active book prices something.
    const books = orderPricebooks(
      ((await (await fetch("/api/core/filters")).json()).pricebooks || []).filter((b) => b.isActive),
    );
    sel.innerHTML = books.length
      ? books
          .map(
            (b) =>
              `<option value="${esc(b.id)}" data-name="${esc(b.name)}">${esc(b.name)}${b.isStandard ? " · standard" : ""} (${b.productCount})</option>`,
          )
          .join("")
      : `<option value="">no active price book in the capture</option>`;
  } catch (e) {
    sel.innerHTML = `<option value="">books unavailable: ${esc(e.message)}</option>`;
  }
}

/** The Baseline tab's log line — shared by both acts so neither invents its own reporting slot. */
function baselineLog(text, logId = "csRefBaselineLog") {
  const log = $t(logId);
  if (!log) return;
  log.classList.remove("hidden");
  log.textContent = text;
}

// ── Collect a PRICED etalon: a real sweep, with cleanup, then a promotion ──
//
// The route runs the same parallel sweep the Bulk tab runs, with `freezeAs` set — so the promotion reads
// the report the sweep just wrote, through the same `freezePricedFromRun` the CLI uses, with every
// refusal it owns. A collection that quietly froze less coverage than it claims is the failure that
// guards against, and it cannot be seen by looking at the result: a thinner etalon still compares GREEN
// against itself.
//
// Cleanup is ON and is not optional here: every record the sweep creates is appended to the ledger
// BEFORE the next call and removed by that recorded Id — never by name. A failed product does not skip
// its cleanup, because the cleanup runs in a `finally` rather than behind a conditional.
async function collectPricedBaseline(ids = { sel: "csCollectBook", btn: "btnCsCollectPrices", log: "csRefBaselineLog", after: () => renderBaselineTab() }) {
  // The ids are parameters so the Reference area of Catalog & Scenarios collects through this same function.
  const log = (text) => baselineLog(text, ids.log);
  const sel = $t(ids.sel);
  const btn = $t(ids.btn);
  const opt = sel?.selectedOptions?.[0];
  const bookId = sel?.value ?? "";
  const bookName = opt?.dataset?.name ?? "";
  // Refused rather than defaulted to the standard book: a collect that quietly priced a different book
  // would still save under the label it was given, which is the one thing a label must never do.
  if (!bookId) {
    log("✗ no price book selected — pick one beside the button.");
    return;
  }
  const label = bookLabel(bookName);
  if (!label) {
    log(
      `✗ the selected book ("${bookName}") does not slug to a usable label. A priced etalon's file is ` +
        "named after its book, so it cannot be saved without one.",
    );
    return;
  }
  const ok = confirm(
    `Collect the priced etalon "${label}" with a fresh run?\n\n` +
      `· prices the sellable catalog through ${bookName}, one quote per product, in parallel\n` +
      `· creates records in the org and DELETES them afterwards by recorded id\n` +
      `· saves the prices as a CANDIDATE: it detects a change in computed prices, it does not say they are right\n` +
      `· replaces "${label}" only if that is a candidate (archived under its frozen date); an approved baseline is never replaced\n\n` +
      `To collect a chosen set of products instead, use a Bulk form's "Save as a candidate baseline".`,
  );
  if (!ok) return;

  const lines = [
    `Collecting "${label}" in ${bookName} — pricing, then saving. Records are cleaned up as it goes.`,
  ];
  const append = (m) => {
    lines.push(m);
    log(lines.join("\n"));
  };
  log(lines[0]);
  if (btn) btn.disabled = true;
  try {
    await ssePost(
      "/api/core/bulk",
      {
        // WHO the etalon's prices are computed as — recorded on the baseline, so a later run under
        // another persona is marked rather than silently compared as if nothing differed.
        ...(window.personaField ? window.personaField() : {}),
        // The width the etalon is meant to have: the whole sellable catalog. The sweep clamps to what the
        // org actually offers, so a high number asks for "all of it" instead of guessing a count — and
        // the clamp is the protection, not this number.
        products: 500,
        // `any` revenue kind, because a PRICE sweep runs no margin check. Filtering to recurring would
        // drop most of the coverage the etalon is supposed to have.
        kind: "any",
        cleanup: true,
        freezeAs: label,
        pricebookId: bookId,
      },
      (ev) => {
        if (ev.type === "log") append(ev.message);
        else if (ev.type === "error") append(`✗ ${ev.message}`);
        else if (ev.type === "done") {
          const r = ev.result || {};
          append(
            `— run ${r.runId ?? ""}: ${r.counts?.passed ?? "?"} passed · ${r.counts?.failed ?? 0} failed`,
          );
          // Records left behind, said even when every product PASSED — the sweep's one outcome that needs a
          // person afterwards, and the summary used to drop it.
          for (const rr of r.recordsRemain || []) {
            append(`✗ ${rr.code}: cleanup did not finish — ${rr.openLines} record(s) remain · npm run cleanup -- <org.json> --run ${rr.runId}`);
          }
          if (ev.froze && !ev.froze.frozen) {
            append(`✗ etalon NOT saved: ${ev.froze.refusal}`);
          }
        }
      },
    );
  } catch (e) {
    append(`✗ ${e.message}`);
  } finally {
    if (btn) btn.disabled = false;
  }
  // A sweep does not change the capture, but the etalon it just promoted IS what this tab lists.
  await ids.after();
}

// ── Save the current capture as a baseline — file to file, never bundled with a read of the org ──
//
// It replaced "Discover catalog" (2026-12-04), which read the org AND replaced the etalon in one press. Discover on
// the catalog line is now the one read; this button only freezes the capture already on disk, after a confirm that
// names the capture, the label and the file it writes.
//
// ── The label is RESOLVED, never typed and never guessed ──
//
// Exactly one catalog etalon on disk → that one, and the confirm says which. Several → REFUSED, because picking
// would replace an etalon nobody chose. None → refused too, and it points at the terminal: naming the FIRST
// etalon is a once-per-epoch decision, and the label is the whole content of it.

/** Which label a save goes into, or why there is none: `{label}` or `{refusal}`. */
function catalogSaveLabel(labels) {
  if (labels.length === 1) return { label: labels[0] };
  return {
    refusal:
      labels.length === 0
        ? "No catalog baseline exists yet, so there is no label to save into. Name the first one from the\n" +
          "terminal — the label is what tells a baseline from a snapshot of unfinished data:\n\n" +
          "  npm run freeze -- <org.json> --label <label>"
        : `${labels.length} catalog baselines exist (${labels.join(", ")}) and this button would have to pick one.\n` +
          `Replacing a baseline nobody chose is worse than doing nothing — use the terminal and name it:\n\n` +
          `  npm run freeze -- <org.json> --label <label> --replace`,
  };
}

async function saveCaptureAsBaseline() {
  let status;
  let cap;
  try {
    [status, cap] = await Promise.all([
      fetch("/api/core/baseline/status").then((r) => r.json()),
      fetch("/api/core/catalog").then((r) => (r.ok ? r.json() : Promise.reject(new Error("no capture on disk — press Discover first")))),
    ]);
  } catch (e) {
    baselineLog(`✗ ${e.message}`);
    return;
  }
  const pick = catalogSaveLabel(status.labels || []);
  if (pick.refusal) {
    baselineLog(pick.refusal);
    return;
  }
  const label = pick.label;
  const scope = cap.scope || {};
  const day = cap.capturedAt ? new Date(cap.capturedAt).toLocaleString("en-US") : "an unrecorded time";
  const ok = confirm(
    `Save the current capture as the catalog baseline "${label}"?\n\n` +
      `· capture ${cap.captureId || "—"}, read from the org on ${day}: ${scope.productCount ?? "?"} products, ${scope.pbeCount ?? "?"} price entries\n` +
      `· writes baselines/${status.org || "<org>"}/catalog/${label}.json in the engagement, from that capture — the org is not read\n` +
      `· the current "${label}" is archived under the date it was frozen, so it stays readable`,
  );
  if (!ok) return;
  await freezeCatalogFromUi(label, { replace: true });
}

/**
 * Freeze the catalog etalon under `label`, and report the engine's own answer verbatim.
 *
 * Every refusal here is `freezeCatalog`'s, in `rlm-run`: an unreadable axis, a key that fell back to an
 * Id, an etalon that already exists under this label. This re-checks NONE of them — a second copy of
 * that list in the browser is exactly how two doors come to disagree about what is safe to freeze, and
 * the disagreement shows up as a bad etalon, which nothing downstream can question.
 */
async function freezeCatalogFromUi(label, opts = {}) {
  if (!label) return;
  if (opts.announceProgress !== false) {
    baselineLog(`Freezing "${label}" from the current capture…`);
  }
  const post = (replace) =>
    fetch("/api/core/baseline/freeze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label, ...(replace ? { replace: true } : {}) }),
    });
  try {
    let resp = await post(Boolean(opts.replace));
    let out = await resp.json();
    // `label-taken` comes back as 409 with the reason. Replacing is offered as a SECOND, explicit act —
    // the previous etalon is archived either way, and the reader is told where it went.
    if (!resp.ok && out.refusal === "label-taken") {
      const ok = confirm(
        `${out.message}\n\nReplace it? The current etalon is archived under the date it was frozen, ` +
          `so it stays readable.`,
      );
      if (!ok) {
        baselineLog(`Not frozen — "${label}" is unchanged.`);
        return;
      }
      resp = await post(true);
      out = await resp.json();
    }
    const lines = [];
    if (out.ok) {
      if (out.archived) lines.push(`Previous etalon archived → ${out.archived}`);
      lines.push(
        `✓ "${out.label}" saved — ${out.axes} axes · ${out.rows} rows, from capture ${out.fromCapture}`,
        `  ${out.file}`,
      );
      // Stated when it happened, never dropped: a forced etalon that read like a clean one would make
      // the decision unfindable afterwards.
      if (out.forced?.length) {
        lines.push(`  ⚠ frozen over ${out.forced.length} blocker(s), now part of the etalon`);
        for (const b of out.forced) lines.push(`    ⚠ ${b}`);
      }
    } else {
      // Said as two halves when a capture WAS written: the reader has to know which half happened.
      lines.push(`✗ the etalon was NOT saved: ${out.message || out.error || "refused"}`);
      if (out.because) lines.push(`  ${out.because}`);
      for (const b of out.blockers ?? []) lines.push(`  ⚠ ${b}`);
    }
    baselineLog(lines.join("\n"));
  } catch (e) {
    baselineLog(`✗ ${e.message}`);
  }
  await renderBaselineTab();
}

// ── Catalog regression — its own block on Catalog & Scenarios (`runCsCatalog`, app-catalog.js) ──
//
// Not a sale scenario, so not in the scenario list (owner, 2026-12-04). The server does the work
// (`POST /api/core/catalog/regression` → rlm-run `runCatalogRegression`): it reads the baseline first, then the
// org, compares, publishes the run in the report format every run uses, and never writes a baseline. Accepting
// what it finds is a re-freeze, a separate act.

async function runCatalogScenario(label, prefix = "api") {
  const btn = $t("btn" + capPrefix(prefix) + "Run");
  const out = $t(prefix + "Result");
  const err = $t(prefix + "Err");
  err.classList.add("hidden");
  showRunActions(prefix, "", "");
  btn.disabled = true;
  const started = Date.now();
  out.innerHTML = `<p class="muted">⏳ Reading the org and comparing with "${esc(label)}" — this takes as long as a discovery. The baseline is not changed.</p>`;
  try {
    const r = await fetch("/api/core/catalog/regression", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      const have = (body.have || []).length ? ` Frozen here: ${body.have.join(", ")}.` : "";
      out.innerHTML = "";
      err.textContent = `${body.error || `HTTP ${r.status}`}${have}`;
      err.classList.remove("hidden");
      return;
    }
    out.innerHTML = renderRegressionResult(body, Date.now() - started);
    showRunActions(prefix, body.reportUrl || "", "");
    if (typeof renderHistory === "function") renderHistory(prefix === "api" ? "api" : "all");
  } catch (e) {
    out.innerHTML = "";
    err.textContent = `The comparison did not answer: ${e.message}`;
    err.classList.remove("hidden");
  } finally {
    btn.disabled = false;
  }
}

const REGRESSION_VERDICT = {
  PASS: { cls: "pass", label: "✓ PASS — the catalog matches the baseline" },
  REGRESSION: { cls: "fail", label: "✗ REGRESSION — the catalog differs from the baseline" },
  NOT_COMPARABLE: { cls: "muted", label: "NOT COMPARABLE — the two sides answer different questions" },
};

function renderRegressionResult(r, ms) {
  const v = REGRESSION_VERDICT[r.verdict] || { cls: "muted", label: r.verdict };
  const c = r.counts || {};
  const axes = Object.entries(r.byAxis || {}).sort(([a], [b]) => a.localeCompare(b));
  const notComparable = Object.keys(r.notComparable || {}).length;
  const notes = [
    ...Object.entries(r.gaps || {}).map(([axis, why]) => `unread axis ${axis}: ${why} — a MISSING there is the read, not the org`),
    ...(r.drift || []).map((d) => `collection drift: ${d}`),
    ...Object.entries(r.partial || {}).map(([axis, why]) => `${axis} compared partially: ${why}`),
  ];
  const finding = (f) => {
    const where = f.field ? `${f.axis}.${f.field}` : f.axis;
    const moved =
      f.baseline !== undefined || f.current !== undefined
        ? ` ${esc(JSON.stringify(f.baseline))} → ${esc(JSON.stringify(f.current))}`
        : "";
    return `<tr><td>${esc(f.severity)}</td><td>${esc(f.status)}</td><td><code>${esc(where)}</code></td><td><code>${esc(f.key)}</code>${moved}</td></tr>`;
  };
  return (
    `<p><span class="${v.cls}">${esc(v.label)}</span> <span class="muted">· baseline "${esc(r.label)}" · fresh capture ` +
    `<code>${esc(r.captureId)}</code> · ${Math.round(ms / 1000)} s</span></p>` +
    `<p class="muted">${r.totalFindings} finding(s) · CRITICAL ${c.critical ?? 0} · WARNING ${c.warning ?? 0} · INFO ${c.info ?? 0} · ` +
    `${r.compared} axes compared, ${notComparable} not comparable</p>` +
    (notes.length ? `<p class="muted">${notes.map(esc).join("<br>")}</p>` : "") +
    (axes.length
      ? `<table class="products-table"><thead><tr><th>Axis</th><th>Findings</th></tr></thead><tbody>` +
        axes
          .map(([axis, by]) => `<tr><td><code>${esc(axis)}</code></td><td>${Object.entries(by).map(([s, n]) => `${esc(s)} ${n}`).join(" · ")}</td></tr>`)
          .join("") +
        `</tbody></table>`
      : "") +
    ((r.findings || []).length
      ? `<p class="muted" style="margin-top:10px">First ${r.findings.length} of ${r.totalFindings} — the report has every one:</p>` +
        `<table class="products-table"><thead><tr><th>Severity</th><th>Status</th><th>Where</th><th>Key · was → now</th></tr></thead><tbody>` +
        r.findings.map(finding).join("") +
        `</tbody></table>`
      : "") +
    `<p class="muted" style="margin-top:10px">The report opens from the buttons beside Run and is listed in History. ` +
    `Accepting these differences is a re-freeze — a separate, explicit act.</p>`
  );
}

async function renderBaselineTab(ids = { collected: "csRefCollected", frozen: "csRefFrozen" }) {
  const collected = $t(ids.collected);
  const frozen = $t(ids.frozen);
  if (!collected || !frozen) return;
  collected.innerHTML = '<p class="muted">Loading…</p>';
  frozen.innerHTML = "";
  let cap, bl;
  try {
    [cap, bl] = await Promise.all([
      fetchCoverage(),
      fetch("/api/core/baseline/status").then((r) => r.json()),
    ]);
  } catch (e) {
    collected.innerHTML = `<p class="muted">${esc(e.message)}</p>`;
    return;
  }
  // The Bulk forms' "Compare with" lists read the same listing; refreshed here because this tab is where a
  // collection lands.
  // The form then redraws what depends on them (the compare field, the catalog comparison's baselines).
  if (typeof window.populatePricedSelects === "function")
    void window.populatePricedSelects().then(() => window.onPricedSelectsFilled && window.onPricedSelectsFilled());
  if (typeof window.fillCsCatalogBaselines === "function") void window.fillCsCatalogBaselines();

  // ── What we collected ──
  //
  // Hidden by default (see index.html), but still RENDERED: these four numbers are the only place the UI
  // states whether an axis was UNREADABLE or whether the capture found integrity problems, so unhiding
  // the slot has to show the current answer rather than an empty div. Integrity and gaps are stated even
  // when zero — "0 problems" is the claim a reader needs, and its absence reads as "nobody checked".
  const totalRows = (cap.surfaces || []).reduce((n, s) => n + s.rows, 0);
  const st = Object.values(cap.states || {});
  const by = (v) => st.filter((x) => x === v).length;
  const integrity = (cap.integrity || []).length;
  const gaps = Object.keys(cap.gaps || {}).length;
  collected.innerHTML =
    `<div style="margin: 4px 0 6px"><b>Collected from the org</b> <span class="muted">capture ` +
    `<code>${esc(cap.captureId || "—")}</code> · ${esc(cap.capturedAt ? cap.capturedAt.slice(0, 10) : "—")} · API v${esc(String(cap.release || "—"))}</span></div>` +
    `<p class="muted">${cap.scope?.productCount ?? "—"} products · ${cap.scope?.pbeCount ?? "—"} price entries · ` +
    `${totalRows} rows · <b>${by("LIVE")}</b> of ${st.length} axes live, ${by("EMPTY")} empty, ${by("ABSENT")} absent` +
    ` · ${integrity} integrity problem(s) · ${gaps} unreadable axis/axes</p>`;

  // ── What is frozen ──
  //
  // The LABEL is not a column. A label is our own invention — we choose it, so it says nothing a reader
  // can check; the CURRENCY is a fact about what was priced, and it is what makes one priced etalon the
  // right yardstick for a run and the other one meaningless. The catalog kind gets no currency on
  // purpose: it holds every price entry the org has, in every currency, so naming one would be false.
  //
  // Provenance (`fromCapture` / `fromRun`) and the money tolerance are not columns either — they live in
  // the file, which `open file` opens, where they also cannot be mistaken for something the table
  // computed. They are NOT dropped from the artifact: a baseline without provenance is not a baseline.
  const rows = (bl.baselines || [])
    .map((b) => {
      // ONE number, and it is the same question for both kinds: how many PRODUCTS the etalon speaks for.
      // Axes and rows describe the FILE; the product count describes the coverage. The two kinds differ
      // legitimately — the catalog holds every product, a priced etalon only those the resolved book can
      // actually sell — so the sweep's own reason rides along as the cell's title rather than being left
      // as an unexplained discrepancy.
      const count = b.scopeProducts ?? b.productCount;
      const size =
        count != null
          ? `${count} products`
          : b.unreadable
            ? `<span class="fail">unreadable</span>`
            : "—";
      // A catalog etalon has no book — it freezes what the org HAS, not what any one book sells — so the
      // cell stays empty there rather than inventing one.
      const scopeOf = b.pricebook || "";
      // ── A priced baseline's STATUS, and here its label IS a column cell ──
      //
      // The label is what a Bulk form's "Compare with" and "Save as a candidate" name, so a reader has to be
      // able to find it in this table. The status beside it is the fact that matters: a candidate detects a
      // change in computed prices; only an approved baseline says what they should be. A catalog baseline
      // has no such status — it records what the org HAS — so its cell is empty.
      const statusOf =
        b.kind === "priced"
          ? `<span class="${b.status === "approved" ? "pass" : "muted"}">${esc(String(b.status || "unrecorded"))}</span> <code>${esc(b.label)}</code>`
          : "";
      return (
        `<tr><td>${esc(b.kind)}${b.currency ? ` · <b>${esc(b.currency)}</b>` : ""}</td>` +
        `<td>${statusOf || "—"}</td>` +
        `<td class="muted">${esc(b.frozenAt ? String(b.frozenAt).slice(0, 10) : "—")}</td>` +
        `<td class="muted"${b.because ? ` title="${esc(b.because)}"` : ""}>${size}</td>` +
        `<td class="muted">${esc(scopeOf) || "—"}</td>` +
        // No per-row collect button: both acts live in the control bar, where the BOOK is chosen. A row
        // button could only re-collect the book that row already covers, which is why a second book
        // would have no way in.
        `<td class="actions">` +
        `<a class="btn btn-outline btn-sm" target="_blank" rel="noopener" ` +
        `href="/api/core/baseline/file?kind=${encodeURIComponent(b.kind)}&label=${encodeURIComponent(b.label)}">open file</a></td></tr>`
      );
    })
    .join("");
  frozen.innerHTML =
    `<div style="margin: 18px 0 6px"><b>Frozen baselines</b> <span class="muted">${(bl.baselines || []).length} on disk</span></div>` +
    ((bl.baselines || []).length
      ? `<table class="products-table"><thead><tr><th>Kind</th><th>Status</th>` +
        `<th>Frozen</th><th>Size</th><th>Book</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
      : // With no row there is nothing to act on, so the empty state carries the command instead of a
        // button: naming the FIRST etalon is a once-per-epoch decision and the label is the whole point
        // of it, which makes it a deliberate act rather than a click.
        `<p class="muted">Nothing frozen for this org yet — the first run has nothing to compare against, ` +
        `which is the normal state of a new org rather than a failure. Name the first etalon from the ` +
        `terminal: <code>npm run freeze -- &lt;org.json&gt; --label &lt;label&gt;</code></p>`);
}
window.renderBaselineTab = renderBaselineTab;

async function renderAttributes(ids = { host: "csRefAttributes", count: "csRefAttributesCount" }) {
  const host = $t(ids.host);
  if (!host) return;
  host.innerHTML = '<p class="muted">Loading…</p>';
  let cats, links, defs, values, cov;
  try {
    [cats, links, defs, values, cov] = await Promise.all([
      fetchAxis("attributeCategories"),
      fetchAxis("attributeCategoryAttrs"),
      fetchAxis("attributeDefinitions"),
      fetchAxis("picklistValues"),
      fetchCoverage(),
    ]);
  } catch (e) {
    host.innerHTML = `<p class="muted">${esc(e.message)}</p>`;
    return;
  }

  // Attachment: the axes that say a PRODUCT uses an attribute. Read from coverage rather than counted
  // here, so the tab and the capture cannot disagree about the same number.
  const attCov = (cov.surfaces || []).find((s) => s.surface === "attributes");
  const attachAxes = [
    "attributes",
    "productAttributes",
    "classAttributes",
    "attributeSetProducts",
  ];
  const attached = (attCov?.axes || [])
    .filter((a) => attachAxes.includes(a.axis))
    .reduce((n, a) => n + (a.rows ?? 0), 0);

  const defByCode = new Map(defs.rows.map((d) => [d.key, d]));
  const byCategory = new Map();
  for (const l of links.rows) {
    const cat = l["AttributeCategory.Code"];
    const def = defByCode.get(l["AttributeDefinition.Code"]);
    if (!cat || !def) continue;
    if (!byCategory.has(cat)) byCategory.set(cat, []);
    byCategory.get(cat).push(def);
  }
  // Values by picklist code, in the org's own Sequence — a picklist's order is part of what it means.
  const valuesByPicklist = new Map();
  for (const v of values.rows) {
    const pl = v["Picklist.Name"];
    if (!pl) continue;
    if (!valuesByPicklist.has(pl)) valuesByPicklist.set(pl, []);
    valuesByPicklist.get(pl).push(v);
  }
  for (const list of valuesByPicklist.values()) {
    list.sort((a, b) => (a.Sequence ?? 0) - (b.Sequence ?? 0));
  }

  const blocks = cats.rows
    .map((c) => {
      const attrs = byCategory.get(c.key) || [];
      const rows = attrs
        .map((d) => {
          const pl = d["Picklist.Name"];
          const vals = pl ? valuesByPicklist.get(pl) || [] : [];
          const shown = vals
            .slice(0, 8)
            .map((v) => {
              const label = v.DisplayValue || v.Name || v.Value || "—";
              return v.IsDefault ? `<b>${esc(label)}</b>` : esc(label);
            })
            .join(" · ");
          const more =
            vals.length > 8 ? ` <span class="muted">+${vals.length - 8} more</span>` : "";
          return (
            `<tr><td>${esc(d.Name || d.DeveloperName || d.key)}` +
            // The `Label` is what a user sees on the screen in Salesforce, and it is often SHORTER than
            // the record's Name. Shown only when it differs from it, or it is noise.
            (d.Label && d.Label !== d.Name ? ` <span class="muted">(${esc(d.Label)})</span>` : "") +
            `</td>` +
            `<td>${esc(d.DataType || "—")}</td>` +
            `<td>${d.IsRequired ? "required" : '<span class="muted">optional</span>'}</td>` +
            `<td>${d.DefaultValue ? esc(String(d.DefaultValue)) : '<span class="muted">—</span>'}</td>` +
            `<td class="muted">${shown || "—"}${more}</td></tr>`
          );
        })
        .join("");
      // ONE table for the whole tab, categories as section ROWS — same reason as Structure below: a
      // table per category sizes its columns to its own content, so Type and Default land at a
      // different x in every block and the eye cannot run down a column. A category with no attribute
      // is still listed: it exists in the org, and an empty one is a fact about the configuration
      // rather than something to hide.
      const body = attrs.length
        ? rows
        : `<tr><td colspan="5" class="muted" style="padding-left: 28px">No attribute is linked to this category.</td></tr>`;
      return (
        `<tr><td colspan="5" style="padding-top: 18px"><b>${esc(c.Name || c.key)}</b> ` +
        `<span class="muted">${esc(c.key)} · ${attrs.length} attribute(s)` +
        (c.Description && c.Description !== c.key ? ` · ${esc(c.Description)}` : "") +
        `</span></td></tr>${body}`
      );
    })
    .join("");

  // Defined but in no category: they exist and appear on no category screen, which is a configuration
  // somebody started and did not finish. Listed separately rather than dropped.
  const grouped = new Set([...byCategory.values()].flat());
  const orphans = defs.rows.filter((d) => !grouped.has(d));
  if ($t(ids.count)) $t(ids.count).textContent = `${defs.total} defined · ${attached} attached`;
  host.innerHTML =
    `<p class="muted"><b>${defs.total}</b> attributes defined in ${cats.total} categories, ` +
    `${values.total} picklist values. <b>${attached} attached to a product.</b>` +
    (attached === 0
      ? " The library exists and nothing references it — no product can be configured this way, and " +
        "attribute-based pricing has nothing to read."
      : "") +
    `</p>` +
    (blocks
      ? `<div style="max-height: 520px; overflow-y: auto">` +
        `<table class="products-table"><thead><tr><th>Attribute</th><th>Type</th><th>Required</th>` +
        `<th>Default</th><th>Allowed values</th></tr></thead><tbody>${blocks}</tbody></table></div>`
      : "") +
    (orphans.length
      ? `<div style="margin: 18px 0 4px"><b>In no category</b> <span class="muted">${orphans.length} attribute(s) — ` +
        `defined but not grouped, so they appear on no category screen</span></div>` +
        `<div style="max-height: 440px; overflow-y: auto">` +
        `<table class="products-table"><thead><tr><th>Attribute</th><th>Type</th><th>Required</th><th>Default</th></tr></thead><tbody>` +
        orphans
          .map(
            (d) =>
              `<tr><td>${esc(d.Name || d.key)}</td><td>${esc(d.DataType || "—")}</td>` +
              `<td>${d.IsRequired ? "required" : '<span class="muted">optional</span>'}</td>` +
              `<td>${d.DefaultValue ? esc(String(d.DefaultValue)) : '<span class="muted">—</span>'}</td></tr>`,
          )
          .join("") +
        `</tbody></table></div>`
      : "");

  // The rest of the attributes surface. An org can populate `attributeScopes` while holding no
  // definitions, so without this the tab reads as "no attribute configuration at all" over an
  // org that has some.
  host.insertAdjacentHTML(
    "beforeend",
    await axisSections([
      { axis: "attributeScopes", title: "Attribute scopes" },
      { axis: "attributeCategories", title: "Attribute categories" },
    ]),
  );
}

// ══════════════════════════════════════════════════════════
// ── Structure — what is inside a bundle ────────────────────
// ══════════════════════════════════════════════════════════

async function renderStructure(ids = { host: "csRefStructure", count: "csRefStructureCount" }) {
  const host = $t(ids.host);
  if (!host) return;
  host.innerHTML = '<p class="muted">Loading…</p>';
  let groups, comps, products;
  try {
    [groups, comps, products] = await Promise.all([
      fetchAxis("componentGroups"),
      fetchAxis("components"),
      fetchTestProducts(),
    ]);
  } catch (e) {
    host.innerHTML = `<p class="muted">${esc(e.message)}</p>`;
    return;
  }
  if (!Array.isArray(products)) {
    // Named rather than trusted: a shape check that says WHAT is wrong beats another "is not iterable"
    // in a panel with no other clue.
    host.innerHTML =
      '<p class="muted">/api/core/products did not return an array — the server is older than this page</p>';
    return;
  }
  const nameOf = new Map(products.map((p) => [p.code, p.name]));
  const label = (code) =>
    code ? `${esc(nameOf.get(code) || code)} <code>${esc(code)}</code>` : '<span class="muted">—</span>';

  // Group the components by parent product, then by their group code. A component with NO group is a
  // real shape in ARM — a bundle can relate a child directly — so it gets its own bucket rather than
  // being dropped, because dropping it would make the bundle look smaller than it is.
  const byParent = new Map();
  for (const c of comps.rows) {
    const parent = c["ParentProduct.ProductCode"];
    if (!parent) continue;
    if (!byParent.has(parent)) byParent.set(parent, new Map());
    const g = c["ProductComponentGroup.Code"] || "";
    const m = byParent.get(parent);
    if (!m.has(g)) m.set(g, []);
    m.get(g).push(c);
  }
  const groupByCode = new Map(groups.rows.map((g) => [g.Code, g]));

  const parents = [...byParent.keys()].sort((a, b) =>
    (nameOf.get(a) || a).localeCompare(nameOf.get(b) || b),
  );
  // ── ONE table, with the bundle and its groups as section ROWS inside it ──
  //
  // A table per bundle sizes its own columns to its own content, so Qty and Min–Max land at a
  // different x in every block and the eye cannot run down a column. One table aligns by construction
  // and drops a repeated header row per bundle.
  const blocks = parents
    .map((parent) => {
      const inner = [...byParent.get(parent).entries()]
        .map(([gcode, kids]) => {
          const g = groupByCode.get(gcode);
          const range =
            g && (g.MinBundleComponents != null || g.MaxBundleComponents != null)
              ? ` <span class="muted">pick ${g.MinBundleComponents ?? "—"}–${g.MaxBundleComponents ?? "—"}</span>`
              : "";
          const title = g
            ? `${esc(g.Name || gcode)}${range}`
            : '<span class="muted">directly on the bundle, no group</span>';
          const rows = kids
            .sort((a, b) => (a.Sequence ?? 0) - (b.Sequence ?? 0))
            .map((c) => {
              const flags = [
                c.IsComponentRequired ? "required" : "",
                c.IsDefaultComponent ? "pre-selected" : "",
                c.DoesBundlePriceIncludeChild ? "price included in bundle" : "",
                c.IsQuantityEditable === false ? "quantity fixed" : "",
              ]
                .filter(Boolean)
                .join(" · ");
              const qtyRange =
                c.MinQuantity != null || c.MaxQuantity != null
                  ? `${c.MinQuantity ?? "—"}–${c.MaxQuantity ?? "—"}`
                  : "—";
              return (
                `<tr><td>${label(c["ChildProduct.ProductCode"])}</td>` +
                `<td class="money">${c.Quantity ?? "—"}</td>` +
                `<td class="money">${qtyRange}</td>` +
                `<td class="muted">${esc(flags || "—")}</td>` +
                `<td class="muted">${esc(c.QuoteVisibility || "—")}</td></tr>`
              );
            })
            .join("");
          return `<tr><td colspan="5" style="padding-left: 28px">${title}</td></tr>` + rows;
        })
        .join("");
      return `<tr><td colspan="5" style="padding-top: 18px"><b>${label(parent)}</b></td></tr>` + inner;
    })
    .join("");

  // Groups with no component are listed separately, because an empty group is a configuration a person
  // made and then did not finish — invisible if we only walk components.
  const usedGroups = new Set(comps.rows.map((c) => c["ProductComponentGroup.Code"]).filter(Boolean));
  const emptyGroups = groups.rows.filter((g) => !usedGroups.has(g.Code));

  $t(ids.count).textContent = `${parents.length} bundles · ${comps.total} components`;
  host.innerHTML =
    `<p class="muted"><b>${parents.length}</b> product(s) are bundles, holding ${comps.total} components ` +
    `in ${groups.total} group(s). The remaining ${products.length - parents.length} of ${products.length} ` +
    `products are sold flat.</p>` +
    (blocks
      ? `<div style="max-height: 520px; overflow-y: auto">` +
        `<table class="products-table"><thead><tr><th>Component</th><th>Qty</th>` +
        `<th>Min–Max</th><th>Rules</th><th>On the quote</th></tr></thead><tbody>${blocks}</tbody></table></div>`
      : '<p class="muted">No bundle structure on this org — every product is sold flat.</p>') +
    (emptyGroups.length
      ? `<div style="margin: 20px 0 4px"><b>Groups with no component</b> <span class="muted">${emptyGroups.length} — ` +
        `a group that holds nothing cannot offer a choice</span></div>` +
        `<table class="products-table"><thead><tr><th>Group</th><th>On product</th><th>Pick</th></tr></thead><tbody>` +
        emptyGroups
          .map(
            (g) =>
              `<tr><td>${esc(g.Name || g.Code)}</td><td>${label(g["ParentProduct.ProductCode"])}</td>` +
              `<td class="muted">${g.MinBundleComponents ?? "—"}–${g.MaxBundleComponents ?? "—"}</td></tr>`,
          )
          .join("") +
        `</tbody></table>`
      : "");

  // `relationshipTypes` is the rest of this surface, and it had no home: captured, frozen
  // into every baseline and compared on every run, with nowhere to look at them. Appended rather than
  // given a tab, because it belongs to the same question this one answers — how products relate.
  host.insertAdjacentHTML(
    "beforeend",
    await axisSections([{ axis: "relationshipTypes", title: "Relationship types" }]),
  );
}

// ── `syncProductsFromOrg` was here and is DELETED, with its button ──
//
// It had ZERO callers: no `on(...)` binding, no `onclick` in the markup, nothing. So the button read as
// an action and did nothing at all, ever — and the one thing the function owned that `runDiscover` did
// not was the `.env` SCOPE guard, which therefore had never executed either. The guard is now in
// `runDiscover` (since 2026-12-04 `discoverScopeAgreed` in app-shell.js); this twin is gone rather than
// wired, because two buttons for one act is how one of them comes to be the dead one.
