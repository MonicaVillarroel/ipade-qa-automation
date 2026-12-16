// ══════════════════════════════════════════════════════════
// ── Where you were: the section and sub-tab, across a reload ──
// ══════════════════════════════════════════════════════════
//
// A refresh dropped the reader back on the first tab every time, so reloading behaved like restarting the
// tool. Not a nicety: this page is reloaded constantly while the code behind it is being changed, and
// losing your place on every reload makes whichever section you are working on the most expensive one to
// reach.
//
// ── Why this is its own file ──
//
// It belongs beside `app-shell.js` and is deliberately NOT in it. `app-shell.js` INITIALISES the app at
// load — it fetches, it sets an interval, it checks the onboarding state — so a test that executes it in
// order to exercise thirty lines of storage logic boots the whole UI and then never exits. Stubbing
// timers and `fetch` would work, and would grow a list of stubs forever.
//
// This file has NO side effects at load: functions and one constant. So a gate can execute it, which is
// exactly what the validation below needs to be provable rather than merely written.
//
// ── Why storage and not the URL hash ──
//
// The hash is the first instinct and it is wrong here. This UI has no routing at all, so a hash would
// become a second source of truth beside the `active` class — and a stale bookmark would then silently
// override the landing section. Storage is read ONCE, at landing, and is advisory.
//
// ── Why the section list is a PARAMETER ──
//
// Which sections exist is `app-shell.js`'s business. Passing them in keeps this file ignorant of the UI's
// shape and, the part that matters, makes the validation impossible to skip: there is no read that does
// not take the list to check against.

const PLACE_KEY = "rlm.place";

/**
 * Remember the section, and optionally the sub-tab within it.
 *
 * Never throws. Storage refuses writes in private mode, and a reload must not break because the tool
 * cannot remember where it was — forgetting is an acceptable failure, a dead page is not.
 */
function placeRemember(validSections, section, subtab) {
  try {
    const prev = placeRead(validSections);
    const place = { section: section ?? prev.section, subtab: { ...prev.subtab } };
    if (section && subtab) place.subtab[section] = subtab;
    localStorage.setItem(PLACE_KEY, JSON.stringify(place));
  } catch {
    /* storage unavailable — the tool works, it just forgets */
  }
}

/**
 * What was remembered, VALIDATED against the sections that exist today.
 *
 * The validation is the whole reason this is a function rather than a `JSON.parse` at the call site. A
 * remembered section that no longer exists hides EVERY panel and leaves a blank page with no nav
 * highlight: no error, no console message, nothing a reader of the code or a parse check would see.
 *
 * And it is not hypothetical. A tab removed from this UI is a tab that may still be sitting in somebody's
 * storage, and the reader who meets the blank page is precisely the one who used that tab most.
 *
 * Sub-tabs are NOT validated here, because this file does not know them. `switchSection` checks that the
 * remembered one still exists IN THE DOM before using it, which is a stronger check than a list.
 */
function placeRead(validSections) {
  try {
    const raw = JSON.parse(localStorage.getItem(PLACE_KEY) || "{}");
    return {
      section: validSections.includes(raw.section) ? raw.section : null,
      subtab: raw.subtab && typeof raw.subtab === "object" ? raw.subtab : {},
    };
  } catch {
    return { section: null, subtab: {} };
  }
}

/** The section to land on: where you were, else the default. */
function placeLanding(validSections, fallback) {
  return placeRead(validSections).section ?? fallback;
}

window.placeRemember = placeRemember;
window.placeRead = placeRead;
window.placeLanding = placeLanding;
