// ══════════════════════════════════════════════════════════
// ── Catalog & Scenarios — ONE form to start a scenario with its inputs chosen first ──
// ══════════════════════════════════════════════════════════
//
// The owner's decision of 2026-12-04 (docs/REDESIGN.md §10.7): the four old forms (API Single, API Bulk, UI Test,
// UI Bulk) become this one. Its base is UI Bulk's picker. There is no separate bulk: ONE ticked product runs as
// the single run of the chosen door, SEVERAL run as the sweep of that door. The old tabs were removed the same
// day, once this form asked for everything they did (attributes, watch, addresses, locations, parallel).
//
// Nothing here is a second picker STATE or a second run path. Reused, by the prefix `cs`:
//   picker        `newPickerState`, `pickerSelectedRows`, `wirePickerButtons`, `pickerSweepFields`,
//                 `buildBulkUnits` (app-bulk.js); `matchingProductRows`, `pbeForBook`, `populateCatalogSelect`,
//                 `populatePricebookSelect`, `pricebooksForCatalog` (app-tests.js). Only the DRAWING is this
//                 tab's own (`renderCsTable`): a sortable table, where the old forms keep their checkbox rows.
//   one product   `streamApiRun` → POST /api/core/run  ·  `streamUiRun` → POST /api/ui/run (app-tests.js)
//   several       `streamSweep` → POST /api/core/bulk or /api/ui/bulk (app-bulk.js)
//   Stop          `stopSingleRun` / `stopSweep` → POST /api/core/run/stop
//   attributes    `renderAttributePanel`, `collectAttributeValues` (one product); `attributeRowsHtml` and
//                 `wireAttributeControls` in a row's own panel (several)
//   account       `wireExistingAccountPicker("cs")`; baselines `populatePricedSelects`, `etalonFields("cs")`
//   Reference     `renderCatalogs`, `loadProdDetail`, `renderAttributes`, `renderStructure`, `loadPricing`,
//                 `renderBaselineTab`, `fillBookSelector`, `collectPricedBaseline`, `saveCaptureAsBaseline`:
//                 everything the old Products & Baselines tab showed (removed 2026-12-04)
//   catalog comparison  its own block, `runCatalogScenario(label, "csCat")` (app-tests.js)
//
// LOADED AFTER app-tests.js and app-bulk.js, which define all of the above.

const _csPick = newPickerState();
// The per-row attribute picks and the one-product panel's picks are ONE store, so a value set in either is
// the value sent.
_csPick.attrPicks = attrPicksFor("cs");
let _csDoor = "api";
let _csFields = { product: [], pricebookEntry: [] };
let _csInited = false;
let _csRunning = null; // "single" | "sweep" while a run is in flight
let _csSort = { key: "", dir: 1 }; // "" = the capture's order
let _csTotal = 0;
const _csDefaults = { book: "", currency: "" };

// The attribute panel of app-tests.js asks which products this form has chosen: every ticked product, so the
// one panel serves one product and several alike (owner, 2026-12-04).
_chosenCodesOf.cs = () => [...new Set(pickerSelectedRows(_csPick).map(({ p }) => p.code))];

/**
 * The attribute picks Run sends: none unless "Choose manually" is on, and only those of products ticked now
 * (a pick made for a product since unticked is stale).
 */
function csAttributeValues(sel) {
  if (!attributeModeIsManual("cs")) return {};
  const ticked = new Set(sel.map(({ p }) => p.code));
  const out = {};
  for (const [code, m] of _csPick.attrPicks) {
    if (!ticked.has(code)) continue;
    for (const [attrCode, value] of m) if (value) out[`${code}|${attrCode}`] = value;
  }
  return out;
}

const csEl = (id) => document.getElementById(id);
const csVal = (id) => (csEl(id) ? csEl(id).value : "");

/** The engagement's fields offered as quick filters (`picker-fields.json`, "filter": true). */
const csFilterFields = () => (_csFields.product || []).filter((f) => f.filter);
/** The engagement's fields shown as their own column: the filter fields. The others go into a tooltip. */
const csColumnFields = () => csFilterFields();

/** Every narrowing control of the form, in `matchingProductRows`'s words. */
function csFilterOpts() {
  const extra = {};
  for (const f of csFilterFields()) extra[f.field] = csVal("csExtra-" + f.field);
  return {
    catalog: csVal("csCatalog"),
    category: csVal("csCategory"),
    pricebook: csVal("csPricebook"),
    currency: csVal("csCurrency"),
    text: csVal("csFilter"),
    shape: csVal("csShape"),
    sellingModel: csVal("csSellingModel"),
    disqualified: csVal("csDisq"),
    extra,
    // A legacy entry priced 0 with no selling model is not offered: no run sells through it.
    dropUnsold: true,
  };
}

/** Is any filter away from its default? (The book and currency count when changed from the form's defaults.) */
function csFiltersSet() {
  const o = csFilterOpts();
  return !!(
    o.catalog ||
    o.category ||
    o.text.trim() ||
    o.shape ||
    o.sellingModel ||
    o.disqualified ||
    Object.values(o.extra).some(Boolean) ||
    (_csDefaults.book && o.pricebook !== _csDefaults.book) ||
    o.currency !== _csDefaults.currency
  );
}

/** Fill a select with options, keeping the current value when it survives. */
function csFillSelect(el, allLabel, options) {
  if (!el) return;
  const prev = el.value;
  el.innerHTML =
    `<option value="">${esc(allLabel)}</option>` +
    options.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join("");
  if ([...el.options].some((o) => o.value === prev)) el.value = prev;
}

/** The currencies the chosen book prices in (within the chosen catalog), for the Currency select. */
function csCurrenciesFor(products, catalogId, bookId) {
  const seen = new Map();
  for (const p of products) {
    if (p.isActive === false) continue;
    if (catalogId && !(p.catalogIds || []).includes(catalogId)) continue;
    for (const e of validPbes(p, { dropUnsold: true })) {
      if (bookId && e.pricebookId !== bookId) continue;
      if (e.currency) seen.set(e.currency, (seen.get(e.currency) || 0) + 1);
    }
  }
  return [...seen.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
}

// ── The table ──────────────────────────────────────────────

/** Rows in the chosen order: by code, name or price, either way; else the capture's order. */
function csSorted(rows) {
  const { key, dir } = _csSort;
  if (!key) return rows;
  const val = (r) => (key === "price" ? Number(r.pbe.unitPrice) || 0 : String(key === "code" ? r.p.code : r.p.name || "").toLowerCase());
  return rows.slice().sort((a, b) => {
    const x = val(a);
    const y = val(b);
    return (x < y ? -1 : x > y ? 1 : 0) * dir;
  });
}

/** Ticked rows first, each part keeping its order: a tick made under a filter is not lost among 900 rows after it. */
function csPickedFirst(rows, picked) {
  return [...rows.filter((r) => picked.has(r.pbe.pbeId)), ...rows.filter((r) => !picked.has(r.pbe.pbeId))];
}

// "Show selected only": the ticked rows alone, wherever the filters are.
let _csOnlyPicked = false;

/** The tooltip on a price: the entry's book, and the engagement's fields that are not columns (Cost, Floor price). */
function csPriceTitle(p, pbe) {
  const parts = [pbe.pricebook ? `book: ${pbe.pricebook}` : ""];
  const cols = new Set(csColumnFields().map((f) => f.field));
  for (const f of _csFields.product || []) {
    if (cols.has(f.field)) continue;
    const v = p.extra ? p.extra[f.field] : null;
    if (v != null && v !== "") parts.push(`${f.label}: ${v}`);
  }
  for (const f of _csFields.pricebookEntry || []) {
    const v = pbe.extra ? pbe.extra[f.field] : null;
    if (v != null && v !== "") parts.push(`${f.label}: ${v}`);
  }
  return parts.filter(Boolean).join(" · ");
}

/** Show the Group column only once it can mean something: two or more ticked, or a group already given. */
const csGroupsVisible = () => _csPick.picked.size > 1 || _csPick.groups.size > 0;

function renderCsTable() {
  const host = csEl("csPicker");
  if (!host) return;
  const st = _csPick;
  if (!st.rows.length) {
    host.innerHTML = `<div class="muted" style="padding:10px">No products match these filters</div>`;
    syncCsState();
    return;
  }
  const groups = csGroupsVisible();
  const cols = csColumnFields();
  const arrow = (k) => (_csSort.key === k ? (_csSort.dir > 0 ? " ▲" : " ▼") : "");
  const sortTh = (k, label, cls = "") =>
    `<th class="cs-sort ${cls}" data-sort="${k}" title="Sort by ${label.toLowerCase()}">${esc(label)}${arrow(k)}</th>`;
  const head =
    `<tr><th class="cs-tick"></th>` +
    sortTh("code", "Code") +
    sortTh("name", "Product", "cs-name-h") +
    `<th>Category</th><th>Model</th>` +
    sortTh("price", "Price", "cs-num") +
    cols.map((f) => `<th>${esc(f.label)}</th>`).join("") +
    (groups ? `<th>Group</th>` : "") +
    `<th class="cs-notes">Notes</th></tr>`;
  const body = csPickedFirst(csSorted(st.rows), st.picked)
    .map(({ p, pbe }) => {
      const picked = st.picked.has(pbe.pbeId);
      const cats = (p.categories || []).map((c) => c.name).join(" / ");
      const price = pbe.unitPrice != null ? `${pbe.currency || ""} ${pbe.unitPrice}`.trim() : "—";
      const notes = [
        p.componentCount > 0 ? `bundle · ${p.componentCount} components` : "",
        p.disqualified
          ? `<span class="cs-disq">disqualified${p.disqualifiedReason ? ": " + esc(p.disqualifiedReason) : ""}</span>`
          : "",
      ]
        .filter(Boolean)
        .join("<br>");
      const groupCell = groups
        ? `<td class="cs-group">` +
          (picked
            ? `<input type="text" class="bulk-group-input" data-pbe="${esc(pbe.pbeId)}" placeholder="own quote" ` +
              `value="${esc(st.groups.get(pbe.pbeId) || "")}" title="Same text as another ticked row → one multi-line quote. Blank → its own quote." />` +
              ""
            : "") +
          `</td>`
        : "";
      return (
        `<tr class="${picked ? "cs-picked" : ""}" data-pbe="${esc(pbe.pbeId)}">` +
        `<td class="cs-tick"><input type="checkbox" data-pbe="${esc(pbe.pbeId)}"${picked ? " checked" : ""} /></td>` +
        `<td class="cs-code"><code>${esc(p.code)}</code></td>` +
        `<td class="cs-name" title="${esc(p.name)}">${esc(p.name)}</td>` +
        `<td class="cs-q cs-cat" title="${esc(cats)}">${esc(cats || "—")}</td>` +
        `<td class="cs-q">${esc(pbe.sellingModelType || "—")}</td>` +
        `<td class="cs-q cs-num" title="${esc(csPriceTitle(p, pbe))}">${esc(price)}</td>` +
        cols
          .map((f) => {
            const v = p.extra ? p.extra[f.field] : null;
            return `<td class="cs-q">${v == null || v === "" ? "—" : esc(String(v))}</td>`;
          })
          .join("") +
        groupCell +
        `<td class="cs-q cs-notes">${notes}</td></tr>`
      );
    })
    .join("");
  host.innerHTML = `<table class="products-table cs-table"><thead>${head}</thead><tbody>${body}</tbody></table>`;

  // A click anywhere on a row ticks it, as on the old rows; the Group field and the buttons keep their clicks.
  host.querySelectorAll("tbody tr[data-pbe]").forEach((tr) => {
    tr.onclick = (e) => {
      if (e.target.closest("input.bulk-group-input, button")) return;
      const id = tr.dataset.pbe;
      const cb = tr.querySelector('input[type="checkbox"]');
      const on = e.target === cb ? cb.checked : !st.picked.has(id);
      if (on) st.picked.add(id);
      else {
        st.picked.delete(id);
        st.groups.delete(id);
        st.attrExpanded.delete(id);
      }
      // Under "Show selected only" an unticked row leaves the list; the last one ends the mode.
      if (_csOnlyPicked && !on) {
        if (!st.picked.size) _csOnlyPicked = false;
        void refreshCsPicker();
        return;
      }
      renderCsTable();
    };
  });
  host.querySelectorAll("input.bulk-group-input").forEach((gi) => {
    gi.oninput = () => {
      const v = gi.value.trim();
      if (v) st.groups.set(gi.dataset.pbe, v);
      else st.groups.delete(gi.dataset.pbe);
      syncCsState();
    };
  });
  host.querySelectorAll("th[data-sort]").forEach((th) => {
    th.onclick = () => {
      const k = th.dataset.sort;
      _csSort = _csSort.key === k ? (_csSort.dir > 0 ? { key: k, dir: -1 } : { key: "", dir: 1 }) : { key: k, dir: 1 };
      renderCsTable();
    };
  });
  syncCsState();
}

/** (Re)fill the selects that depend on another one, then narrow the list. Called on every change. */
async function refreshCsPicker() {
  let products;
  let filters;
  try {
    [products, filters] = await Promise.all([fetchTestProducts(), fetchTestFilters()]);
  } catch (e) {
    const host = csEl("csPicker");
    if (host) host.innerHTML = `<div class="muted" style="padding:10px">${esc(e.message)}</div>`;
    return;
  }
  const catalogEl = csEl("csCatalog");
  if (catalogEl && !catalogEl.dataset.filled) {
    populateCatalogSelect(catalogEl, filters.catalogs, products);
    catalogEl.dataset.filled = "1";
  }
  const catalogId = csVal("csCatalog");

  // Categories of the chosen catalog only.
  const cats = (filters.categories || []).filter((c) => !catalogId || c.catalogId === catalogId);
  csFillSelect(
    csEl("csCategory"),
    "All categories",
    cats.map((c) => ({ value: c.code, label: `${c.name} (${c.productCount})` })),
  );

  // The book: NOT the standard one by default (owner, 2026-12-04) — see `orderPricebooks`.
  const pbEl = csEl("csPricebook");
  if (pbEl && pbEl.dataset.forCatalog !== catalogId) {
    populatePricebookSelect(pbEl, pricebooksForCatalog(products, filters.pricebooks, catalogId));
    pbEl.dataset.forCatalog = catalogId;
    if (!_csDefaults.book && !catalogId) _csDefaults.book = pbEl.value;
  }
  const bookId = csVal("csPricebook");

  // The currency: the book's own when it prices in it, until a person chooses another.
  const curEl = csEl("csCurrency");
  if (curEl) {
    const key = catalogId + "|" + bookId;
    const currencies = csCurrenciesFor(products, catalogId, bookId);
    if (curEl.dataset.forBook !== key) {
      csFillSelect(curEl, "All currencies", currencies.map((c) => ({ value: c, label: c })));
      const book = (filters.pricebooks || []).find((b) => b.id === bookId);
      if (!curEl.dataset.touched) curEl.value = book && currencies.includes(book.currency) ? book.currency : currencies.length === 1 ? currencies[0] : "";
      curEl.dataset.forBook = key;
      if (!_csDefaults.currency && bookId === _csDefaults.book && !catalogId) _csDefaults.currency = curEl.value;
    }
  }

  // Selling models and the engagement's filters: from every product, once.
  const smEl = csEl("csSellingModel");
  if (smEl && !smEl.dataset.filled) {
    const models = new Set();
    products.forEach((p) => (p.pbes || []).forEach((e) => e.sellingModelType && models.add(e.sellingModelType)));
    csFillSelect(smEl, "Any", [...models].sort().map((m) => ({ value: m, label: m })));
    smEl.dataset.filled = "1";
  }
  for (const f of csFilterFields()) {
    const el = csEl("csExtra-" + f.field);
    if (!el || el.dataset.filled) continue;
    const counts = new Map();
    for (const p of products) {
      const v = p.extra ? p.extra[f.field] : null;
      const k = v == null || v === "" ? PICKER_NONE : String(v);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    csFillSelect(
      el,
      "Any",
      [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([v, n]) => ({ value: v, label: `${v === PICKER_NONE ? "(empty)" : v} (${n})` })),
    );
    el.dataset.filled = "1";
  }

  if (_csOnlyPicked && !_csPick.picked.size) _csOnlyPicked = false;
  _csPick.rows = _csOnlyPicked ? pickerSelectedRows(_csPick) : matchingProductRows(products, csFilterOpts());
  _csTotal = products.length;
  renderCsTable();
}

/** Every filter back to Any, the book and the currency back to the form's defaults. */
function resetCsFilters() {
  ["csFilter", "csCatalog", "csCategory", "csShape", "csSellingModel", "csDisq"].forEach((id) => csEl(id) && (csEl(id).value = ""));
  csFilterFields().forEach((f) => csEl("csExtra-" + f.field) && (csEl("csExtra-" + f.field).value = ""));
  const pb = csEl("csPricebook");
  if (pb) delete pb.dataset.forCatalog;
  if (pb) pb.value = "";
  const cur = csEl("csCurrency");
  if (cur) {
    delete cur.dataset.touched;
    delete cur.dataset.forBook;
  }
  // `populatePricebookSelect` keeps a surviving value; with none it takes the first, the default.
  void refreshCsPicker();
}

/** One select per engagement filter field, appended to the filter grid. */
function buildCsExtraFilters() {
  const grid = csEl("csFilters");
  if (!grid) return;
  grid.querySelectorAll(".cs-extra").forEach((n) => n.remove());
  for (const f of csFilterFields()) {
    const wrap = document.createElement("div");
    wrap.className = "ui-test-field cs-extra";
    wrap.innerHTML =
      `<label>${esc(f.label)}</label>` +
      `<select class="config-input config-select" id="csExtra-${esc(f.field)}"><option value="">Any</option></select>`;
    grid.appendChild(wrap);
    wrap.querySelector("select").onchange = refreshCsPicker;
  }
}

/** What Run will do with the current choices: the door, single or sweep, and the route. */
function csPlan() {
  const sel = pickerSelectedRows(_csPick);
  // The catalog comparison is its own block below the form (`runCsCatalog`), never a branch of this plan.
  const compare = Object.keys(etalonFields("cs")).length > 0;
  // Only the sweep compares with a priced baseline or saves one, so one product with either asked is a
  // one-product sweep — the old UI Bulk with one tick did the same.
  const sweep = sel.length > 1 || (sel.length === 1 && compare);
  const api = _csDoor === "api";
  const route = sweep ? (api ? "/api/core/bulk" : "/api/ui/bulk") : api ? "/api/core/run" : "/api/ui/run";
  const what = sweep
    ? `${api ? "an API sweep" : "a screen sweep"}, one quote per product or group` +
      (sel.length === 1 ? " (a sweep, because only a sweep compares or saves a baseline)" : "")
    : `one quote through ${api ? "the API" : "the screen"}`;
  return { sel, sweep, api, route, what };
}

/** The scenario as the server describes it, or null. */
function csScenario() {
  const name = csVal("csScenario");
  return ((_scenariosCache || {}).scenarios || []).find((s) => s.name === name) || null;
}

/** Why Run must not start with these choices, or "". */
function csRefusal(plan) {
  if (!plan.sel.length) return "Tick a product";
  if (plan.sweep) {
    const mixed = mixedCurrencyRefusal(plan.sel);
    if (mixed) return mixed;
    const sc = csScenario();
    // The API sweep prices: a non-pricing scenario would pass every product and price nothing.
    if (plan.api && sc && sc.prices === false) {
      return `"${sc.name}" does not price, and the API sweep only prices. Choose a pricing scenario, or the Screen door.`;
    }
  }
  if (!plan.api && csEl("csCreateNewAccount") && !csEl("csCreateNewAccount").checked && !existingAccountIdFor("cs")) {
    return 'Search for and select an existing Account first (or tick "Create a new Account").';
  }
  return "";
}

/** "3 selected → 3 quotes", "2 selected → 1 quote in group A", "4 selected → 2 quotes (group A ×3)". */
function csSelectionSummary(sel) {
  if (!sel.length) return "";
  const units = buildBulkUnits(sel, _csPick.groups);
  const grouped = units.filter((u) => u.group);
  const word = units.length === 1 ? "quote" : "quotes";
  const shown = new Set(_csPick.rows.map((r) => r.pbe.pbeId));
  const hidden = sel.filter((r) => !shown.has(r.pbe.pbeId)).length;
  const tail =
    units.length === 1 && grouped.length === 1
      ? ` in group ${grouped[0].group}`
      : grouped.length
        ? ` (${grouped.map((u) => `group ${u.group} ×${u.rows.length}`).join(", ")})`
        : "";
  return `${sel.length} selected → ${units.length} ${word}${tail}` + (hidden ? ` · ${hidden} hidden by the filters` : "");
}

function syncCsState() {
  const plan = csPlan();
  const badge = csEl("csSelCount");
  if (badge) {
    const currencies = [...new Set(plan.sel.map((r) => r.pbe.currency || "(none)"))];
    badge.textContent = csSelectionSummary(plan.sel) + (currencies.length > 1 ? ` · ⚠ ${currencies.join(" + ")}` : "");
    badge.classList.toggle("hidden", !plan.sel.length);
  }
  const shown = csEl("csPickHint");
  if (shown) shown.textContent = _csOnlyPicked ? `${_csPick.rows.length} selected shown, filters set aside` : `${_csPick.rows.length} of ${_csTotal} shown`;
  const only = csEl("btnCsOnlyPicked");
  if (only) {
    only.classList.toggle("hidden", !plan.sel.length && !_csOnlyPicked);
    only.textContent = _csOnlyPicked ? "Show all products" : "Show selected only";
    only.setAttribute("aria-pressed", String(_csOnlyPicked));
  }
  const groups = csGroupsVisible();
  showField("csGroupHint", groups);
  showField("btnCsUngroupAll", _csPick.groups.size > 0);
  showField("csReset", csFiltersSet());
  csSyncAttributes(plan);
  csSyncInputs(plan);
  // The run row: ONE line, saying exactly what Run will do, or why it will not.
  const refusal = csRefusal(plan);
  const will = csEl("csRunWill");
  if (will && !_csRunning) {
    will.innerHTML = refusal
      ? esc(refusal)
      : `Run → ${esc(plan.what)} · <code>POST ${esc(plan.route)}</code>`;
    will.classList.toggle("fail", !!refusal && plan.sel.length > 0);
  }
  const run = csEl("btnCsRun");
  if (run && !_csRunning) run.disabled = !plan.sel.length;
}

/** Does any of these products (each `{attributes}` as /api/core/product-attributes answers) have one a run can set? */
function csAnyConfigurable(perProduct) {
  return perProduct.some((d) => ((d && d.attributes) || []).some((a) => !a.readOnly));
}

/**
 * The Attributes block, shown while a product is ticked. "Choose manually" is offered only when a ticked product
 * has an attribute a run can set; otherwise one quiet line says the ticked products have none, with no radio.
 * Drawn again only when the ticked set or the mode changed, so a pick being edited is not redrawn under the hand.
 */
let _csAttrKey = "";
function csSyncAttributes(plan) {
  const codes = _chosenCodesOf.cs();
  showField("csAttrField", codes.length > 0);
  const hint = csEl("csAttrHint");
  if (hint && !csEl("csAttrModes").classList.contains("hidden")) {
    const manual = attributeModeIsManual("cs");
    hint.textContent = !manual
      ? "the tool picks each product's attribute values"
      : _csDoor === "api"
        ? "API door: the picks are recorded in the report, not written to the record"
        : "Screen door: the picks are set in the product's Configure panel";
  }
  const key = (attributeModeIsManual("cs") ? "m:" : "d:") + codes.join(",");
  if (key === _csAttrKey) return;
  _csAttrKey = key;
  if (!codes.length) return;
  void Promise.all(codes.map(fetchProductAttributes)).then((perProduct) => {
    if (key !== _csAttrKey) return; // the ticked set changed while the attributes were read
    const configurable = csAnyConfigurable(perProduct);
    showField("csAttrModes", configurable);
    showField("csAttrNone", !configurable);
    if (!configurable) {
      // No radio, and the mode back to the tool's defaults, so nothing manual is sent. The key follows the mode.
      const def = document.querySelector('input[name="csAttrMode"][value="default"]');
      if (def) def.checked = true;
      _csAttrKey = "d:" + codes.join(",");
      showField("csAttributesPanel", false);
      if (hint) hint.textContent = "";
      csEl("csAttrNone").textContent =
        codes.length === 1
          ? "The ticked product has no attribute a run can set."
          : `None of the ${codes.length} ticked products has an attribute a run can set.`;
      return;
    }
    if (hint && !hint.textContent) hint.textContent = "the tool picks each product's attribute values";
    csPaintAttributePanel(plan);
  });
}

function csPaintAttributePanel(plan) {
  void renderAttributePanel("cs").then(() => {
    // The panel names a product by its code; add the name beside it.
    const names = new Map(plan.sel.map(({ p }) => [p.code, p.name]));
    document.querySelectorAll("#csAttributesPanel .attr-product > b").forEach((b) => {
      const name = names.get(b.textContent);
      if (name && !b.dataset.named) {
        b.dataset.named = "1";
        b.insertAdjacentHTML("beforeend", ` <span class="cs-attr-name">${esc(name)}</span>`);
      }
    });
  });
}

/**
 * Which of the quote's inputs Run will read, and only those are shown:
 *   one quote (either door)   quote name, quote address, how many locations, which addresses
 *   API sweep                 addresses for the accounts, how many locations (the first N of the pool), parallel
 *   Screen sweep              none of them: the scenario's own
 * The quote address is drawn only when the engagement supplies fixture addresses: with none, its one option was
 * "no fixtures in this engagement", and nothing is sent for it (`csQuoteAddressBody`).
 */
function csSyncInputs(plan) {
  const single = !plan.sweep;
  const apiSweep = plan.sweep && plan.api;
  showField("csQuoteNameField", single);
  showField("csQuoteAddrField", single && csHasFixtureAddresses());
  showField("csAddressesField", apiSweep);
  showField("csParallelField", apiSweep);
  const loc = _locationsCache || { sets: [], pool: [] };
  if (!single) {
    // A sweep takes the first N sites of the pool for every quote: one named site is a single run's choice.
    const which = csEl("csLocations");
    if (which && which.value !== "") which.value = "";
  }
  resolveLocations("cs", loc);
  if (!single) showField("csLocField", false);
  if (plan.sweep && !plan.api) {
    showField("csCountField", false);
    _resolvedLocations.cs = {};
  }
  csSyncParallelHint();
}

/** Does the engagement supply fixture addresses (the locations pool)? Before they are read: no. */
function csHasFixtureAddresses() {
  return ((_locationsCache && _locationsCache.pool) || []).length > 0;
}

/** The quote's address as a run sends it: only while its field is on the form, else nothing at all. */
function csQuoteAddressBody(fieldShown, resolved) {
  return fieldShown && resolved && resolved.quoteAddress ? { quoteAddress: resolved.quoteAddress } : {};
}

/** How many quotes of an API sweep run at once: the field, held to the ceiling the server enforces. */
function csBatchValue() {
  const n = Math.floor(Number(csVal("csParallel")));
  return Number.isFinite(n) && n > 0 ? Math.min(n, bulkParallelCeiling()) : 1;
}
function csSyncParallelHint() {
  const hint = csEl("csParallelHint");
  if (!hint) return;
  // The hint exists only with its field: while "Run in parallel" is not on the form, it says nothing anywhere.
  const field = csEl("csParallelField");
  if (field && field.classList.contains("hidden")) {
    hint.textContent = "";
    return;
  }
  const n =Math.floor(Number(csVal("csParallel")));
  const max = bulkParallelCeiling();
  const over = Number.isFinite(n) && n > max;
  hint.textContent = over
    ? `${n} is above the ceiling of ${max} quotes at once; the run will use ${max}`
    : `one quote at a time by default; up to ${max} at once`;
  hint.classList.toggle("fail", over);
}

function setCsDoor(door) {
  _csDoor = door === "ui" ? "ui" : "api";
  document.querySelectorAll("#csDoor .subtab").forEach((b) => b.classList.toggle("active", b.dataset.csdoor === _csDoor));
  // The account choice and Watch exist on the Screen door only: the API door creates its own Account and
  // drives no browser.
  const screen = _csDoor === "ui";
  // Watch stays on the form on both doors: on the API door it is off and says why.
  const watch = csEl("csWatch");
  if (watch) {
    watch.disabled = !screen;
    if (!screen) watch.checked = false;
  }
  if (csEl("csWatchField")) csEl("csWatchField").classList.toggle("cs-off", !screen);
  if (csEl("csWatchHint"))
    csEl("csWatchHint").textContent = screen
      ? "opens a visible browser per quote (untick for headless)"
      : "Screen door only: the API door opens no browser";
  showField("csAccountField", screen);
  const toggle = csEl("csCreateNewAccount");
  showField("csExistingAccountField", screen && toggle && !toggle.checked);
  void showQuoteNameFormat("cs");
  syncCsState();
}

/** The scenario's one-line description under its select, plus what it asks of the products. */
function syncCsScenarioHint() {
  const el = csEl("csScenarioHint");
  if (!el) return;
  // The description is on the scenario's own row; the hint keeps only what it asks of the products.
  const sc = csScenario();
  const parts = [];
  if (sc && (sc.productCount || 0) > 1) parts.push(`wants ${sc.productCount} products on one quote: tick them and group them`);
  if (sc && sc.prices === false) parts.push("does not price");
  el.textContent = parts.filter(Boolean).join(" · ");
}

/** Clear what the previous run left: both progress lists, the result, the error, the log. */
function csResetRunView() {
  ["csProgress", "csSteps"].forEach((id) => {
    const el = csEl(id);
    if (el) {
      el.innerHTML = "";
      el.classList.add("hidden");
    }
  });
  const track = csEl("csProgressBarTrack");
  if (track) track.classList.add("hidden");
  const fill = csEl("csProgressBarFill");
  if (fill) fill.classList.remove("fail");
  const err = csEl("csErr");
  if (err) err.classList.add("hidden");
  if (csEl("csResult")) csEl("csResult").innerHTML = "";
  if (csEl("csGate")) csEl("csGate").innerHTML = "";
}

async function runCs() {
  const plan = csPlan();
  const refusal = csRefusal(plan);
  if (refusal) {
    syncCsState();
    return;
  }
  csResetRunView();
  const cleanup = !!(csEl("csCleanup") && csEl("csCleanup").checked);
  const scenario = csVal("csScenario") || undefined;
  const persona = window.personaField ? window.personaField() : {};
  const existing =
    !plan.api && csEl("csCreateNewAccount") && !csEl("csCreateNewAccount").checked
      ? { uiOptions: { accountMode: "existing", existingAccountId: existingAccountIdFor("cs") } }
      : {};
  const watch = !plan.api && !!(csEl("csWatch") && csEl("csWatch").checked);
  _csRunning = plan.sweep ? "sweep" : "single";
  const will = csEl("csRunWill");
  if (will) will.textContent = `Running ${plan.what}…`;
  try {
    if (!plan.sweep) {
      const av = csAttributeValues(plan.sel);
      // The sites and the quote's address as last resolved and SHOWN on the form, as the old single forms sent
      // them: an empty list is "zero sites", an absent key is "the scenario decides".
      const loc = _resolvedLocations.cs || {};
      const qaddr = _resolvedQuoteAddr.cs || {};
      const body = {
        ...persona,
        ...runLines([plan.sel[0].pbe.pbeId], 1),
        ...(Array.isArray(loc.sites) ? { sites: loc.sites } : {}),
        ...csQuoteAddressBody(!csEl("csQuoteAddrField").classList.contains("hidden"), qaddr),
        scenario,
        cleanup,
        ...(Object.keys(av).length ? { attributeValues: av } : {}),
        ...(plan.api ? {} : { watch, ...existing }),
      };
      if (plan.api) await streamApiRun("cs", body, { cleanup });
      else await streamUiRun("cs", body, { cleanup, resultId: "csResult" });
    } else {
      const log = csEl("csLog");
      const wrap = csEl("csLogWrap");
      if (wrap) wrap.classList.remove("hidden");
      const units = buildBulkUnits(plan.sel, _csPick.groups);
      if (log) log.textContent = `${units.length} quote(s) from ${plan.sel.length} product(s)…\n`;
      showRunActions("cs", "", "");
      bulkProgressReset("cs");
      const picks = pickerSweepFields(_csPick, plan.sel);
      delete picks.attributeValues;
      const av = csAttributeValues(plan.sel);
      const body = {
        ...persona,
        ...picks,
        ...(Object.keys(av).length ? { attributeValues: av } : {}),
        scenario,
        cleanup,
        ...etalonFields("cs"),
        // The API sweep, as the old API Bulk sent it: `any` revenue kind (a price sweep runs no margin check),
        // the width typed on the form, the sites for every quote and the address file for the accounts.
        ...(plan.api
          ? { kind: "any", batch: csBatchValue(), ...(_resolvedLocations.cs || {}), addresses: csVal("csAddresses") || undefined }
          : { watch, ...existing }),
      };
      await streamSweep("cs", plan.route, body, {
        log,
        err: csEl("csErr"),
        resultId: "csResult",
        cleanupId: "csCleanup",
        historyPrefix: "all",
      });
    }
  } finally {
    _csRunning = null;
    syncCsState();
  }
}

// ── The scenario list: sale scenarios by a readable title ──

/** A scenario's title: its own when it carries one, else its id made readable ("quote-with-one-line" → "Quote with one line"). */
function scenarioTitle(s) {
  if (s && typeof s.title === "string" && s.title.trim()) return s.title.trim();
  const words = String((s && s.name) || "").replace(/[-_]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "(unnamed scenario)";
}

/** The scenarios the sale form offers: those that run a standard sale step (`sale` from the server). */
function saleScenarios(list) {
  return (list || []).filter((s) => s && s.sale !== false);
}

/** One radio row per sale scenario; the chosen name goes into the hidden #csScenario the run functions read. */
function renderCsScenarios(data) {
  const host = csEl("csScenarioList");
  const input = csEl("csScenario");
  if (!host || !input) return;
  const list = saleScenarios(data.scenarios);
  if (!list.length) {
    input.value = "";
    host.innerHTML = `<span class="muted">base standard steps (no engagement scenarios loaded)</span>`;
    return;
  }
  if (!list.some((s) => s.name === input.value)) {
    // The first scenario that prices is the default: a non-pricing one cannot run through the API sweep.
    input.value = (list.find((s) => s.prices !== false) || list[0]).name;
  }
  host.innerHTML = list
    .map(
      (s) =>
        `<label class="cs-scenario-opt">` +
        `<input type="radio" name="csScenarioPick" value="${esc(s.name)}"${s.name === input.value ? " checked" : ""} />` +
        `<span class="cs-scenario-text"><b>${esc(scenarioTitle(s))}</b>` +
        (s.what ? ` <span class="cs-scenario-what">${esc(s.what)}</span>` : "") +
        ` <code class="cs-scenario-id muted">${esc(s.name)}</code></span></label>`,
    )
    .join("");
  host.querySelectorAll('input[name="csScenarioPick"]').forEach((r) =>
    r.addEventListener("change", () => {
      input.value = r.value;
      syncCsScenarioHint();
      void showQuoteNameFormat("cs");
      syncCsState();
    }),
  );
}

// ── The catalog comparison: its own block, its own Run ──
async function fillCsCatalogBaselines() {
  const sel = csEl("csCatBaseline");
  if (!sel) return;
  let labels = [];
  try {
    labels = (await (await fetch("/api/core/baseline/status")).json()).labels || [];
  } catch {
    labels = [];
  }
  const keep = sel.value;
  sel.innerHTML = labels.map((l) => `<option value="${esc(l)}">${esc(l)}</option>`).join("");
  if (labels.includes(keep)) sel.value = keep;
  // With no catalog baseline there is nothing to compare with: the block says where one is saved, and no Run.
  showField("csCatRunRow", labels.length > 0);
  showField("csCatNone", labels.length === 0);
}

async function runCsCatalog() {
  const label = csVal("csCatBaseline");
  if (!label) return;
  await runCatalogScenario(label, "csCat");
}

function stopCs() {
  if (_csRunning === "sweep") return stopSweep("cs", csEl("csLog"));
  return stopSingleRun("cs");
}

// ── The catalog line and the scope warning ──
async function paintCsCatalogLine() {
  const line = csEl("csCatalogLine");
  const warn = csEl("csScopeWarn");
  let cap;
  try {
    const r = await fetch("/api/core/catalog");
    if (!r.ok) throw new Error("no capture");
    cap = await r.json();
  } catch {
    if (line) line.textContent = "No catalog has been read from this org yet — press Discover.";
    return;
  }
  const at = cap.capturedAt ? new Date(cap.capturedAt) : null;
  const day = at ? at.toLocaleString("en-US", { month: "short", day: "numeric" }) : "—";
  const scope = cap.scope || {};
  const n = (v) => (v == null ? "—" : Number(v).toLocaleString("en-US"));
  if (line) {
    line.innerHTML = `Catalog read <b>${esc(day)}</b> · ${n(scope.productCount)} products · ${n(scope.pbeCount)} price entries`;
    line.title =
      (at ? `Read from the org on ${at.toLocaleString("en-US")}` : "") +
      (scope.strategy ? ` · scope: ${scope.strategy}` : "") +
      (cap.captureId ? ` · capture ${cap.captureId}` : "");
  }
  // A capture whose scope fell through to its fallback did not read the catalog it was meant to: say so above
  // the list, which is then not the real catalog.
  const fell = Object.entries(scope.fellThrough || {});
  const notes = [];
  if (fell.length) {
    notes.push(
      `⚠ The capture's scope fell through to its fallback (${fell.map(([k, why]) => `${k}: ${why}`).join("; ")}), ` +
        `so this list is NOT the real catalog. Fix the scope and press Discover.`,
    );
  }
  if (scope.truncated) notes.push("⚠ A cap cut the capture short: some products are missing from this list.");
  if (warn) {
    warn.textContent = notes.join(" ");
    warn.classList.toggle("hidden", !notes.length);
  }
}

// ── Reference: what the old Products & Baselines tab showed, as six sub-tabs ──
const CS_BASELINE_IDS = { collected: "csRefCollected", frozen: "csRefFrozen" };
const _csRefLoaded = new Set();
let _csRefTab = "catalogs";

async function renderCsRefPane(tab) {
  _csRefLoaded.add(tab);
  if (tab === "catalogs") return renderCatalogs({ host: "csRefCatalogs", count: "csRefCatalogsCount" });
  if (tab === "products") return loadProdDetail({ host: "csRefProducts", count: "csRefProductsCount" });
  if (tab === "attributes") return renderAttributes({ host: "csRefAttributes", count: "csRefAttributesCount" });
  if (tab === "structure") return renderStructure({ host: "csRefStructure", count: "csRefStructureCount" });
  if (tab === "pricebooks") return loadPricing({ host: "csRefPricebooks", count: "csRefPricebooksCount" });
  if (tab === "baselines") {
    void fillBookSelector("csCollectBook");
    return renderBaselineTab(CS_BASELINE_IDS);
  }
}

function switchCsRef(tab) {
  _csRefTab = tab;
  document.querySelectorAll("#csRefTabs .subtab").forEach((b) => b.classList.toggle("active", b.dataset.csref === tab));
  document.querySelectorAll("[data-csref-pane]").forEach((p) => p.classList.toggle("hidden", p.dataset.csrefPane !== tab));
  if (!_csRefLoaded.has(tab)) void renderCsRefPane(tab);
}

// ── After Discover: the lists of the new capture, without a page reload ──
window.onCatalogDiscovered = async () => {
  invalidateTabCaches();
  _filtersCache = null;
  ["csCatalog", "csSellingModel"].forEach((id) => csEl(id) && delete csEl(id).dataset.filled);
  csFilterFields().forEach((f) => csEl("csExtra-" + f.field) && delete csEl("csExtra-" + f.field).dataset.filled);
  if (csEl("csPricebook")) delete csEl("csPricebook").dataset.forCatalog;
  if (csEl("csCurrency")) delete csEl("csCurrency").dataset.forBook;
  await paintCsCatalogLine();
  await refreshCsPicker();
  // The Reference parts describe the old capture now: each is drawn again when it is next shown.
  _csRefLoaded.clear();
  if (csEl("csReference") && csEl("csReference").open) void renderCsRefPane(_csRefTab);
};

/**
 * The baseline fold: "Compare with" is drawn only when a priced baseline exists (its one option was "Do not
 * compare"); without it the fold is named by what is left, saving a candidate. Called after every refill.
 */
function csSyncBaselineFold() {
  const sel = csEl("csCompareWith");
  if (!sel) return;
  const canCompare = sel.options.length > 1;
  if (!canCompare) sel.value = "";
  showField("csCompareField", canCompare);
  const summary = csEl("csBaselineSummary");
  if (summary) summary.textContent = canCompare ? "Baseline: compare or save" : "Baseline: save as a candidate";
  syncCsState();
}
window.onPricedSelectsFilled = csSyncBaselineFold;

async function initCsForm() {
  if (_csInited || !csEl("csPicker")) return;
  _csInited = true;
  try {
    _csFields = await (await fetch("/api/core/picker-fields")).json();
  } catch {
    _csFields = { product: [], pricebookEntry: [] };
  }
  buildCsExtraFilters();
  void populatePricedSelects().then(csSyncBaselineFold);
  void paintCsCatalogLine();
  wireExistingAccountPicker("cs");
  wireAttributePicker("cs");
  try {
    renderCsScenarios(await fetchScenarios());
  } catch {
    /* the list keeps its Loading… line, which is visibly not a choice */
  }
  syncCsScenarioHint();
  void fillCsCatalogBaselines();
  if (csEl("btnCsCatRun")) csEl("btnCsCatRun").onclick = runCsCatalog;

  // The quote's inputs, through the resolvers of the old single forms (they go by the prefix `cs`).
  void loadBulkCaps().then(csSyncParallelHint);
  try {
    const loc = await fetchLocations();
    populateSiteCountSelect(csEl("csSiteCount"), loc);
    populateLocationSelect(csEl("csLocations"), loc);
    populateQuoteAddrSelect(csEl("csQuoteAddr"), loc);
    resolveQuoteAddr("cs", loc);
    const sets = (loc.sets || []).filter((s) => s.siteCount > 0 && s.path);
    const addr = csEl("csAddresses");
    if (addr) {
      addr.innerHTML =
        `<option value="">The scenario's own address — the SAME one for every quote</option>` +
        sets.map((s) => `<option value="${esc(s.path)}">${esc(s.file)} — ${s.siteCount} addresses</option>`).join("");
      const biggest = sets.slice().sort((a, b) => b.siteCount - a.siteCount)[0];
      if (biggest) addr.value = biggest.path;
    }
    ["csSiteCount", "csLocations"].forEach((id) => csEl(id) && csEl(id).addEventListener("change", syncCsState));
    if (csEl("csAddress")) csEl("csAddress").addEventListener("input", syncCsState);
    ["csQuoteAddr", "csQuoteAddrCustom"].forEach((id) => {
      if (csEl(id)) csEl(id).addEventListener(id === "csQuoteAddr" ? "change" : "input", () => resolveQuoteAddr("cs", loc));
    });
  } catch {
    /* the selects keep their Loading… option, which is visibly not a choice */
  }
  if (csEl("csParallel")) csEl("csParallel").addEventListener("change", csSyncParallelHint);
  document.querySelectorAll('input[name="csAttrMode"]').forEach((r) => r.addEventListener("change", syncCsState));
  void showQuoteNameFormat("cs");

  document.querySelectorAll("#csDoor .subtab").forEach((b) => (b.onclick = () => setCsDoor(b.dataset.csdoor)));
  ["csCatalog", "csCategory", "csPricebook", "csShape", "csSellingModel", "csDisq"].forEach((id) => {
    if (csEl(id)) csEl(id).onchange = refreshCsPicker;
  });
  if (csEl("csCurrency"))
    csEl("csCurrency").onchange = () => {
      csEl("csCurrency").dataset.touched = "1";
      refreshCsPicker();
    };
  if (csEl("csFilter")) csEl("csFilter").oninput = refreshCsPicker;
  if (csEl("csReset"))
    csEl("csReset").onclick = (e) => {
      e.preventDefault();
      resetCsFilters();
    };
  ["csCompareWith"].forEach((id) => csEl(id) && csEl(id).addEventListener("change", syncCsState));
  if (csEl("csCreateNewAccount")) csEl("csCreateNewAccount").addEventListener("change", () => setCsDoor(_csDoor));
  if (csEl("csFreezeAs")) csEl("csFreezeAs").addEventListener("input", syncCsState);
  wirePickerButtons("cs", _csPick, () => {
    // Clear selection under "Show selected only" leaves nothing to show: back to the filtered list.
    if (_csOnlyPicked && !_csPick.picked.size) {
      _csOnlyPicked = false;
      void refreshCsPicker();
    } else renderCsTable();
  });
  if (csEl("btnCsOnlyPicked"))
    csEl("btnCsOnlyPicked").onclick = () => {
      _csOnlyPicked = !_csOnlyPicked && _csPick.picked.size > 0;
      void refreshCsPicker();
    };
  csEl("btnCsRun").onclick = runCs;
  csEl("btnCsStop").onclick = stopCs;

  document.querySelectorAll("#csRefTabs .subtab").forEach((b) => (b.onclick = () => switchCsRef(b.dataset.csref)));
  const ref = csEl("csReference");
  if (ref) ref.addEventListener("toggle", () => ref.open && switchCsRef(_csRefTab));
  if (csEl("btnCsCollectPrices")) {
    csEl("btnCsCollectPrices").onclick = () =>
      collectPricedBaseline({
        sel: "csCollectBook",
        btn: "btnCsCollectPrices",
        log: "csRefBaselineLog",
        after: () => renderBaselineTab(CS_BASELINE_IDS),
      });
  }
  if (csEl("btnCsSaveCapture")) csEl("btnCsSaveCapture").onclick = saveCaptureAsBaseline;

  setCsDoor("api");
  await refreshCsPicker();
}

window.onCatalogSection = () => {
  void initCsForm();
  updateStatusOrg();
  if (typeof window.paintDiscoverAge === "function") void window.paintDiscoverAge();
};

// The section may be the one the page lands on, before this script defined its hook.
document.addEventListener("DOMContentLoaded", () => {
  if (!csEl("section-catalog")?.classList.contains("hidden")) window.onCatalogSection();
});
