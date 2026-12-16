# TEMPLATE-101 — notes (EXAMPLE of a test's NOTES.md; a made-up story of a made-up client)

Copy the shape: the scenario list under the six questions of `CLAUDE.md` rule 3, shown in the first message;
what was read in the org; what the walk showed; how it was judged; the coverage table; cases from review;
the versions. `npm run test:new` writes the empty form of the first, sixth and seventh. The values below
are invented.

Story: `~/Projects/<client>-analysis/stories/TEMPLATE-101/story.md`. Parent: TEMPLATE-90. Related: TEMPLATE-102
(adding the found product to the quote; in development).

## Scenarios

Every question is answered by at least one scenario or by one line saying why it does not apply (CLAUDE.md
rule 3; where to look for each: kit/PLAYBOOK.md, section 3).

| Question | Scenario | Expected, and whose expectation |
|---|---|---|
| Straight path | S1: the seller opens the product browser from a quote, chooses the catalog, searches an active product by its name | it is listed, one row of exactly that name. AC1 (the story) |
| Refusal | S2: the seller searches an INACTIVE product of the same catalog by its name | it is not offered: no row of that name. AC2 (the story). No message is expected: the org refuses by not listing, and the page was read for one (there is none) |
| Edges | S3: two names that collide. The search word is a product's whole name, which another product's name begins with (the pair is found by a query; with no such pair in the catalog S3 is "not tested, because…", never assumed) | the product of exactly the searched name is listed and told apart from the other. AC1 says "by its name". That the longer name is listed too is nobody's requirement (see Judged) |
| Edges | E1: an empty search. E2: a word of 255 characters. E3: a wildcard character, `%` and `*` | the page shows no error; the inactive product is not offered through any of them (AC2, however it is searched); and after them the active product is still found (AC1). The box is the standard component with no rule or limit of its own (read in the org), so the edges are the search's own, not a field's |
| Failure on the way | F1: the same search twice. F2: leaving the browser and coming back, then the search again. (Nothing is saved in what this story covers, so there is no refused save and no required field: those belong to TEMPLATE-102) | the product is found each time, and the repeated search returns the same rows. AC1 holds every time, not only the first |
| Control | S4: S1 and S2 are run in ONE session on ONE catalog, so each is the other's control; and after the edges the straight path is run again | an active product of the catalog IS listed where the inactive one is not: "not listed" cannot pass because the catalog shows nothing, and "listed" cannot pass because the browser lists everything. Owner: the test's own soundness (rule 3) |
| Regression | S5: the seller leaves the browser without adding anything | the quote holds the very lines it held before: the same Ids, products, quantities and prices, none changed since (compared row by row, not counted). Owner: browsing is not adding; the quote's lines worked before this story (TEMPLATE-90) |

Variants (each one is walked): one catalog, one active and one inactive product, each the only product of its
name; the seller persona only. The org of the example has one currency and one type of quote, so there is no
second variant to walk; a second catalog would be one.

Out of the task: adding the product to the quote (TEMPLATE-102, in development: not tested, not reported);
the same as the connected admin (the criteria are a seller's: said under "Not tested").

Both criteria name a seller, so the test runs as the seller persona (`"persona": "salesRep"` in `test.json`;
Login As). The samples are chosen through the catalog's own relationship (a product is in a catalog by a
category), never as "any active product" beside "any catalog".

## Read in the org before the walk (2026-02-02, read-only)

- `npm run org:find -- catalog`: two catalogs; products belong to a catalog through categories.
- `Product2.IsActive` is the only field that takes a product off sale here; no validation rule and no flow
  on Quote or QuoteLineItem mentions the product browser. This is where "refusal" and "edges" were looked
  for: there is no rule that refuses with a message, and no limit on the search box.
- The product browser is the standard one (no custom component on the quote's page).

## The walk (2026-02-03, 2026-02-17 and 2026-02-24, as the seller: `--persona salesRep`)

| Tried | Result |
|---|---|
| Quote Q-000123 → Browse Catalogs | the browser opens with the heading "Browse Products" |
| catalog "Main" → search the active product's name → Enter (S1) | listed, one row of exactly that name |
| the inactive product's name (S2) | not listed; two other products whose names contain the word are |
| a product's whole name that another name begins with (S3) | both are listed; the row of exactly the searched name is there once |
| nothing, then 255 letters, then `%`, then `*` (E1 to E3) | the default list; "No products found"; the same for both characters; no error message; the inactive product in none |
| the active product's name twice; close, open again, search (F1, F2) | listed each time, the same rows |
| close the browser without adding (S5) | the quote's page again; its two lines are there, the same two rows by query (Id, product, quantity, price, last change) |

The action `browse-catalog` was written from this walk; its note has what the page looks like.

## Judged

- AC1 PASS, AC2 PASS. The edges (E1 to E3), the on-the-way cases (F1, F2) and the regression check (S5) PASS.
- INFO, said once: the search matches parts of names. Read the project again with this in hand
  (searched "search", "product browser" in the story and the meetings): nobody expects an exact match.

## Coverage

| Question | Answered by | In the script |
|---|---|---|
| Straight path | S1 | step "AC1 — as the seller, the active product … is found" |
| Refusal | S2 | step "AC2 — the inactive product … is not offered" |
| Edges | S3, E1, E2, E3 | steps "Edge — … is also the beginning of …" (or its "not tested, because" row) and "Edges — an empty search, a very long word, a wildcard character" |
| Failure on the way | F1, F2 | step "On the way — the same search twice, then leaving the browser and coming back" |
| Control | S4 | S1 and S2 in one session, on one catalog chosen by one query; the straight path again after the edges |
| Regression | S5 | steps "Regression, before: …" and "Leave the product browser without adding anything; the quote's lines are read again" |

## Cases from review

A case a reviewer found missing: who, when, the case, the version that covers it.

| Who, when | The case | Covered by version |
|---|---|---|
| the reviewer of the first report, 2026-02-09 | the inactive sample was not in the catalog that was searched, so "not listed" proved nothing; and the browser ran as the admin while the criteria name a seller | 2 (runs 20260210-090500-55cc66, 20260210-090500-77dd88) |
| the owner, 2026-02-16 | nothing showed that browsing leaves the quote alone | 3 (S5) |
| a reviewer of the notes, 2026-02-23 | "the story promises nothing" is no reason to leave the edges out, and saving nothing does not remove a repeated search or leaving and returning; S3's names did not have to collide; S5 counted lines, so a replaced line would have passed | 4 (E1 to E3, F1, F2; the pair chosen by a query; S5 by Id and values) |

## Versions

| Version | Date | What changed, by whose decision | Proof runs | Video |
|---|---|---|---|---|
| 1 | 2026-02-03 | first script, from the walk | 20260203-113000-11aa22, 20260203-113000-33bb44 (`test:prove --parallel`) | 1 min 40 s |
| 2 | 2026-02-10 | the products are chosen through the catalog with a uniqueness check, and the browser runs as the seller (a case from review: a sample outside the catalog proved nothing) | 20260210-090500-55cc66, 20260210-090500-77dd88 | 1 min 45 s (one more query; the same steps) |
| 3 | 2026-02-17 | the regression case S5: the quote's lines are counted before the browser and after it (the owner's decision) | 20260217-141000-99ee00, 20260217-141000-aaff11 | 1 min 50 s (one read step and one check more) |
| 4 | 2026-02-24 | cases from review: the edges and the on-the-way cases are real searches (E1 to E3, F1, F2); S3's pair is found by a query or said as not tested; S5 compares the lines by Id and values. Walked again on 2026-02-24 before the script was changed | 20260224-100500-bb0022, 20260224-100500-cc1133 | 3 min 10 s (eight more searches, one close and reopen) |
