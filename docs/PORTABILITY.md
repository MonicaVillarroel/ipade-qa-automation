# Portability — what `base/` may not assume

Normative. `base/` is Zone A: it must run against **any** authenticated Revenue Cloud org with no
edits. [`MODULE-MAP.md`](MODULE-MAP.md) says which module may import which; this says what any of
them may believe about the org on the other end.

---

## Universality is lost three ways, and only two are gated

| # | how it is lost | gated by |
|---|---|---|
| a | `base/` **names** an org or a client | the boundary test inside `npm test`, for the words the client lists; the export's word check adds the org's name, Id, address and usernames |
| b | `base/` holds a **value measured on one org** | nothing automatic: review |
| c | `base/` **assumes a shape of org** | **nothing** |

### What (a) is and is not gated for

`scripts/lib/client-boundary.contract.test.mjs` searches every tracked text file of `kit/`, `base/` and
`scripts/` for the words the engagement lists as its own (`clientWords` in `custom/<client>/engagement.json`),
without regard to case, and refuses an import of an action or a literal `custom/<client>/` path. It plants a
word and asserts that it is seen. `npm run template:export` searches the whole exported tree for the same
words plus the client's folder name and each org's name, alias, Id, address and usernames.

Two gaps, stated rather than left to be discovered:

- **A client's fact written without one of its words passes.** A product's name, a page's label, a
  custom field's API name: nothing recognises them unless the client lists them (`extraWords` in
  `custom/<client>/template-export.json`, read by the export only).
- **With no client there is nothing to search for.** In the template the only engagement is the example,
  whose two words are placeholders that match nothing: the test running clean there means the mechanism
  works (it sees its planted word), not that a check of names happened.

### What (b) is not gated for

Nothing automatic finds a value measured on one org: a custom field's API name in `base/`, a timeout, a
retry count, a threshold, a page size, an expected set of CSV columns. Each can be a measurement of one org
wearing the clothes of a constant, and no pattern distinguishes those from ordinary engineering defaults.
Only review catches them, which is why they are named here.

### (c) is the real risk, because reading the code does not reveal it

A shape assumption is invisible in review: the code is correct, the tests pass, the gates are green,
and it is all true of the one org it was written against. It surfaces only when a second org
answers differently.

Measured, on the second org this platform met: `covers all: false` under `strategy: all`, and a
canonical key that rendered with an empty component. No gate reddened. `keys:verify` printed ✓
throughout.

Measured again, on the UI side, and this instance is worth reading as the pattern rather than as one
bug: a step drove the catalog act correctly on the org it was written against and could not reach it
on the next one. Not one wrong value — three wrong SHAPES in one act (where the control lives,
what the click raises, what kind of control the chooser is), each one of which had been true of
exactly one org. The step reported *"no such button on the Quote page"*, which reads as the org
missing an out-of-the-box control, and every gate was green because no gate has an opinion about
what a page looks like.

Two lessons travelled out of it. **A one-shot click cannot distinguish "not there yet" from "not
there at all"** — so the refusal must name the causes it cannot tell apart, or the report accuses
the org of the tool's own race. And **a platform's own end-to-end suite is evidence about shape**
that costs nothing to read: it named the price-book dialog and the radio chooser before either had
been seen here.

**One org does not prove universality — it proves the code works on itself.**

Hard rule #4 (the B-seam) says an interface is extracted after **two real implementations**. The
same rule applies on this axis: **an org-shape assumption counts as verified after two real orgs.**

---

## What `base/` may not assume

| assumption | why it is false | what to do instead |
|---|---|---|
| **the object exists** | an org may not have it, or the running user may not see it | three states only — `LIVE` / `EMPTY` / `ABSENT`. `ABSENT` is a fact to report, never a zero to compare |
| **`IsSandbox` distinguishes non-prod** | a demo org answers `false` while carrying a `TrialExpirationDate` | the write gate takes **either** signal, and pairs it with `writesAllowed` + a stated reason |
| **scope covers the catalog** | `coversAllProducts` can be `false` even under `strategy: "all"` — the org decides | read `coversAllProducts`; a comparison over partial scope must say so |
| **a canonical key is unique** | two rows can render the same key | treat a collision as a finding, not a merge |
| **every key component is non-empty** | a null path component renders `""`, so the key stays plausible while being weaker than designed | `npm run keys:verify` — and read what it says it did NOT check |
| **the release is a specific one** | orgs sit on different releases | the per-release contract in `rlm-platform`; never a literal |
| **a field is readable because `describe` returned it** | `describe` returns what the running user may see; FLS-hidden fields read as null and assertions over them pass vacuously | `npm run fields:verify` |
| **a record-page action is on the page** | a page's action list is that page's own configuration. Measured on one org: of three quote record pages, one carries the catalog action, one carries only `Delete`, and one declares no actions at all — so *which page is assigned* decides whether an out-of-the-box control exists at all. An action can also be visibility-ruled (a rule on `Status` measured) or pushed into the ▾ overflow when its position exceeds the page's action budget | WAIT for it, never click once; and when it never appears, refuse naming all four causes rather than "no such button" |
| **a control keeps its shape across orgs** | the same act renders as different controls. Measured: the catalog chooser is a combobox on one org and a radio datatable followed by `Next` on another — a different control AND a different number of acts | try each shape in turn and LOG which one answered; a shape nobody can name in the report is a shape nobody can reproduce |
| **a click opens what it is named after** | the platform may interject. Measured against the foundation's own flow: the catalog action can raise a price-book dialog first, which must be answered before anything else renders | race the expected outcome against the interjection; never a fixed sleep, or the org that does not interject pays for the one that does |
| **a family of objects shares a field** | the attribute objects all carry a `Code` — except `AttributePicklist`, which has only `Name`. The registry keyed it on `Code` by family resemblance; `describe` on two orgs said no, and every picklist had been keyed `""` | a key path is written against `describe`, never against a sibling object; `npm run keys:verify` on every new org BEFORE the first freeze |
| **a lookup that exists at one API version exists at the next** | three lookups on the usage/rating objects present at 67.0 are absent at 68.0 — measured on one org at both versions, confirmed at 68.0 on a second. The connection uses the highest version the org serves, so an org UPGRADE breaks registry paths verified the day before | declare the window on the path (`AxisDef.pathReleases`, with the measurement behind it) so the gate separates a declared absence from a defect — and read `keys:verify` after every release anyway: on the second org it found that one of the three windows had never been declared |
| **a record keeps the name that was typed** | org automation can rewrite it — measured: a new Opportunity renamed to a prefix, the typed name, its record type and a date, so an equality lookup never found the record a UI save made | find a UI save by a name CONTAINING the run-unique one, LIKE wildcards escaped (`nameContainsQuery`); compare read-backs with `compareName`. Cleanup never depends on names — it deletes by recorded Id |
| **a create form needs the fields a step types** | a form's required fields are its page LAYOUT, assigned per profile and record type. Measured: a UI step filled the four fields one org's form required; a second org's form for the scenario's record type required fourteen, among them a dependent picklist chain and a Contact lookup, and the save failed. An API insert ignores the layout, so the API door passed with a record the UI could not save | read the form under the acting user at run time (`create-form.ts`) and give every required field a source — STEP, DECLARED, DEFAULTED, ARBITRARY (marked), PREREQUISITE (created, ledgered, deletable), NOT_OFFERED — or refuse by name before anything exists. Both doors apply the one plan |
| **a child is created from its parent's related list** | whether a related list carries `New`, and whether the list is on the layout at all, is the parent layout's choice. Measured on one org: the Account's Opportunities list had no `New`, and the Opportunity layout carried no Quotes list | try the parent route, then the object's list view (`openChildForm`), log which was taken, link the parent in the lookup by the name the org SHOWS, and word the link check for the route |
| **a caption or a name identifies one control** | text containment walks into neighbours: a list caption matched sibling related lists whose names only contained it; a record-type radio's name is the type followed by its description, and a type whose name ENDED with the wanted one came first; a form label matched a list-view column behind the modal | a related list by its exact accessible name; a radio by the start of its name, unique (`selectRadio({ leading })`); a labelled control inside the open modal (`formScope`) |
| **the running user's default record type is the right one** | a default is per profile, and one org's default for the org user was refused by a validation rule the scenario does not model | the scenario names the type; one resolver (`ctx.recordTypes`) serves both doors, and both read `RecordTypeId` back |
| **the user who writes can delete what it wrote** | object permissions and delete-guard triggers are per org. Measured: a trigger refused Account deletes to anyone without one permission set, and the run found out at cleanup | `write:verify` reads `deletable` for every standard cleanup object and names every before-delete trigger BEFORE the first create, and refuses when one is not deletable |
| **an Account can be deleted once our records are gone** | deleting an Account cascades its Draft Orders, including ones the run did not create | the Order tripwire in `cleanupRun` asks the org what hangs off the Account first, and fails closed |
| **the session check is somebody else's job** | a shape of SESSION, not of org: the docs said "verified by whoever warmed it", the warming code said "the driver checks", and the check had no caller — a run printed `fresh` about a cookie nobody had tried | a check that is not on the code path is not a check. `openAuthenticatedSession` proves the session at open |
| **a tab caption is standard** | a record page's tabs are its own configuration; two orgs named the line-editor tab differently, and one of those names is the default in `base/` — which makes that default a guess, not a standard | reach the control without the tab where the platform allows it (a fresh load opens the org's own active tab), and keep the caption a scenario key for when it cannot |
| **the org has an active standard price book** | an org that sells through named books may keep its standard book switched off. Measured on two orgs: active on one, inactive on the other — and on the second every run stopped while resolving its context, before anything was created | the scenario names its book (`context.pricebook`, resolved by `Name`, exactly one active match or a refusal listing the active books); the standard book is only the default when nothing is named |

---

## PROVEN or INERT applies to portability checks too

A portability check must never print `✓` for coverage it did not exercise. `keys:verify` today
prints a tick per axis plus `N paths checked · M axes ABSENT here`; what it does not yet say is
**which axes it could not exercise on this org, and why**. Until it does, its ✓ means "the paths I
could reach resolve", not "the keys are sound".

Same rule as every gate here: a check that cannot state what it skipped is a check that reports
"clean" and "did not run" with the same symbol.

---

## Org-shape matrix

A template carries no orgs, so its rows are **platform-level** findings carried back from orgs the tool
has been pointed at — what `describe`, `keys:verify` or `LoginHistory` showed — written without the org's
name. An org's own configuration (its layouts, automation, catalog) is a fact about that client and stays
in the engagement's `ENGAGEMENT.md`.

| org | release | shape finding | date |
|---|---|---|---|
| an engagement's sandbox | 67.0 | `AttributePicklist` has no `Code` field (`Name, Description, Status, DataType, UnitOfMeasureId`); `BusinessBrand` is not a relationship on `Product2` | 2026-09-22 |
| a sibling sandbox of the same production org | 68.0 | `RatingFrequencyPolicy` has no `UsageResourceId` / `ProductId` and `UsageResource` has no `UsageResourceBillingPolicyId`; all three present when the SAME org is described at 67.0 — a version change, not a permission or user difference | 2026-09-22 |
| the template's lab org (a trial org, `IsSandbox false`) | 68.0 | `keys:verify`: 190 paths, the three 68.0 lookups absent as declared, 0 BROKEN once the third window was declared; all ten standard cleanup objects deletable by the org user; one active before-delete trigger on `Account` | 2026-10-09 |
| an engagement's sandbox | 67.0 | twelve tool processes after the last CLI login added zero `LoginHistory` rows; `npm run ui:sessions`: 5 contexts on ONE cookie session, 50 concurrent navigations, 0 evictions | 2026-09-22 |
| an engagement's sandbox (seen there, NOT here) | — | a third shape of the catalog browser: no `Save Quote`; each `Add` writes its line to the quote at once, `Close` ends it and may ask to confirm leaving; the browser is an outer dialog holding the controls and an inner one holding only a title. Carried in with the code that handles it and covered here by tests on a stand-in browser only — ONE org has shown it, so by the rule above it is an assumption, not yet verified | 2026-10-13 |
| two sandboxes of one engagement | — | the standard `Pricebook2` is active on one and inactive on the other (switched off by a person); deals on both run through named books | 2026-10-20 |

What travels and what does not:

- **The lessons travel.** "Coverage is a measurement, not a given" is true of every org, so it is
  written above and stays in the template.
- **The measurements do not.** A count from one catalog, a picklist from one org, a release number
  — those are Zone B facts. They belong in `custom/{engagement}/`, which is itself the registry of
  which orgs this platform has actually met.

When a second org contradicts something in the table above, the fix is to widen the rule in this
file — not to special-case the org in `base/`.
