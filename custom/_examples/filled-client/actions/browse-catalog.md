# browse-catalog (EXAMPLE of an action's note; a made-up client)

Copy the shape: every action has a note beside it with these four parts. It is what the next session reads
instead of learning the page again (`CLAUDE.md`, rules 1 and 19).

`openCatalog(run, quoteId)`, `searchCatalog(run, { catalog, name, expectListed? })`, `closeCatalog(run)` in
[browse-catalog.ts](browse-catalog.ts).

## How

- The quote's record page is opened by address; **Browse Catalogs** is a button of the page's header.
- The browser is a modal with the heading "Browse Products", a **Catalog** combobox, a search box
  "Search for products" and a list. Enter starts the search.
- A product is a list item whose checkbox carries the product's name; the row shows the name and a price, no
  product code.

## Why it is written this way

- By address, not through the app's navigation: a run must not depend on the app the session used last.
- The product is matched by its exact name, so the caller chooses a name that is unique in the catalog, by a
  query. A name shared by two products proves nothing about either.
- `searchCatalog` judges nothing: it returns what the page shows. The test makes the check and names the
  owner of the expectation.

## Found on the org it was walked on

(Example entries. A real note says the date, the run and what was seen.)

- 2026-02-03, walk `20260203-101500-ab12cd`: the list needs a moment after Enter; `run.settled()` waits for
  the page's own calls, and no fixed pause was needed.
- The same day: a product that is inactive is not listed, whatever the search says.

## Limits

- English labels. A translated org needs the labels of its own language.
- It does not add a product. Adding, and what the page answers when the org refuses, is in
  `../../sample-actions/catalog.ts`.
