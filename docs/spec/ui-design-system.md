# Tool UI — design system (the dashboard look)

**The rule:** every QA tool dashboard we ship (Express/Electron web UI) uses THIS design
language. Copy `assets/tool-ui-core.css` as the base stylesheet and keep its class names —
existing markup then transfers unchanged. Never restyle components ad-hoc; extend by
appending feature sections at the bottom of that stylesheet, composed from its tokens.

**Exact values — hex, px, shadows, transitions — live in `assets/tool-ui-core.css` and
nowhere else.** That file is executable and cannot drift. This document holds only what
CSS cannot express: what the system *is*, the formulas behind the values, and the
frozen/changeable boundary. Do not copy values back into here.

## Identity in one sentence

Apple/macOS aesthetic: Inter on a light-grey canvas, white cards with generous radius and
hairline borders, iOS system colors (`--blue` `--green` `--fail-text` `--new-text`),
segmented-control tabs, frosted-glass sticky header, subtle vertical gradients on inputs
and buttons, and a consistent hover-lift / press-shrink physics.

## The formulas (why the values are what they are)

- **Status color = 10% tint background + the full-strength color as text.** Applies to
  every badge, tinted table row, and progress-log line. Semantic map: green pass ·
  red fail · blue running/active · grey none/unknown · orange new-or-unverified ·
  purple children/bundles.
- **Two badge variants carry a second meaning, and context is what disambiguates.**
  In a results table `badge-pass` / `badge-none` mean *check passed* / *nothing to
  compare*; in the app header the same two mean **connected** / **not connected** to
  an org (the visual counterpart of the connection preflight). Same token, two
  semantics — so a connection badge must never sit inside a results table, and a
  header badge must never be read as a verdict. Documenting this is what makes the
  reuse a contract rather than a coincidence.
- **Interaction physics, identical on every clickable control:** hover raises by 1px and
  strengthens the glow; press shrinks slightly and inverts the shadow inward. A control
  that does not do both feels broken next to the others.
- **Depth comes from layered shadows, never from borders:** a hairline ring + an outer
  soft shadow + an inset top highlight. Buttons and inputs get a top-lighter vertical
  gradient so they read as physically lit from above.
- **Separators are sub-pixel and nearly transparent** (`0.5px` at 5–8% black), never solid
  dark rules. Structure is implied, not drawn.
- **The active segmented tab is white-on-grey with a shadow and heavier weight** — it
  looks lifted out of its track. Inactive tabs carry no background at all.
- **Type scale is narrow and functional:** body → card title → field label → micro-label
  step down in ~2px increments; uppercase + letterspacing is reserved for table headers
  and pill labels. Mono is only for logs, timers, and ids.
- **Numbers align, text doesn't:** money and quantity cells are right-aligned with
  tabular figures so columns compare vertically.

## Layout rules

- One centered content column with generous side padding; cards stack with uniform gaps.
- Header is sticky and frosted (translucent + saturate/blur backdrop), no bottom border —
  the blur provides the separation.
- **Two levels of navigation, never mixed:** top-level sections use the header's text
  tabs (`.section-nav`, active = bold + primary text color); switching modes or sub-views
  inside a card uses the segmented control (`.mode-tabs`). Panels fade in on switch.
- Field pairs sit in a 2-column grid; a field is always label-above-input, never inline.
- Long lists and tables scroll inside their own container — the page body never scrolls
  horizontally.
- **The header's run-context controls are one component.** The active org and `Run as` (the
  persona the next run acts as, 2026-09-24) are both the sandbox switcher — `.sandbox-switcher`,
  `.sandbox-badge`, `.sandbox-panel`, `.sandbox-row*` — side by side, ONE of each for every form.
  A documented usage, zero new classes: the admission criterion's strongest outcome. A per-form
  copy of either is refused for the reason the header holds them — two forms on one screen must
  not be able to act on different orgs or as different users. With personas declared, `Run as`
  is also the ONLY identity control: its dot (`.sandbox-dot` variants) is the selected persona's
  state as the org answered, and the org's own login is its "Org user" row — the header's
  username badge hides its name and dot rather than naming a second identity beside it.

## Electron shell specifics

The header doubles as the window drag region, so every interactive child must opt out of
dragging. When running in Electron, the header needs left padding to clear the traffic
lights and the body needs bottom padding so the fixed app bar never covers the last row
of content. Both are keyed off a `body.electron-app` class — the same stylesheet serves
browser and desktop.

## What may change per project

- Tool name and logo in the header.
- A customer brand accent — **welcome/onboarding screen only**, never inside the working UI.
- New feature sections (tabs, panels, tables), composed from the existing tokens.

Everything else — tokens, type scale, component recipes, interaction physics — is frozen.

## What may ENTER the frozen CSS — the admission criterion

Frozen does not mean unextendable; it means extension follows a rule instead of a
precedent. A class is admitted only when all three hold:

1. **Domain-universal, not app-specific** — every tool in this domain needs it, not one
   feature of one tool. This alone rejects whole families (`autotest-*`, `bulk-*`) that
   belong to a single app's screens.
2. **A variant of an existing primitive** wherever the semantics allow, never a new
   family. Prefer reusing a variant outright — the strongest outcome is a new documented
   *usage* and zero new classes.
3. **Logged with its argument** before it is written, in the workspace decision log.

Beware the shortcut that skips this: *"the system already got extended, so the precedent
exists."* Verify that claim against the stylesheet before accepting it — a freeze is
usually bypassed by an appeal to an exception that never happened, not by an argument.

## Relationship to the report format

The report (`report-format.md`) is a separate, client-facing artifact with its own frozen
CSS and its own primary color and page width. **Never blend the two:** the dashboard does
not adopt report CSS, and the report does not adopt dashboard CSS. They are two design
systems that happen to ship from the same repo.
