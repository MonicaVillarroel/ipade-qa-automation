# Actions: a contract from a quote, and its status (sample)

In [contract.ts](contract.ts). A sample learned on another Revenue Cloud org, walked there by hand as the connected
admin. Only the standard Contract page is kept; whatever an org builds around contracts (its own forms, agreement
documents, signature or activation steps) is not part of the sample.

| Action | Does |
|---|---|
| `createContract(run, { quoteId, menuItem, saveButton, section? })` | Quote → more actions → `menuItem` → the form → `saveButton`. Ledgers the contract. Returns it and the form's values. |
| `setContractStatus(run, { contractId, status })` | Contract → *Edit* → *Status* → *Save*, as a user changes it by hand; returns whether the org saved it and its refusal. |
| `contractState`, `openContract`, `contractAssetsTab` | The contract's data (standard fields); its page and buttons; its Assets tab. |

## Placeholders

- How a contract is made from a quote is often an org's own build, so `createContract` takes its labels as
  parameters. Example (invented): an org might offer a menu item `<Your contract action>` that opens a guided form
  with a section `<Your terms section>` and a button `<Your form's save button>`. Walk your org's and pass its labels.
- The new contract is found by the standard `Contract.SourceQuoteId`; check that your org fills it.
- `ContractRow` holds standard fields only; add your org's own when a test needs them.

## Found on the org it was learned on

- The standard edit dialog's own buttons are `button[name="SaveEdit"]` and `CancelEdit`; the "We hit a snag" popover
  covers a Cancel found by its role. A validation rule's words stand under the Status field, on the line after the
  value chosen: `setContractStatus` reads them there.
- Whether a status may be set by hand is the org's own rule. Example (invented): an org might refuse Status =
  Activated by hand with "<Your validation message>" and accept Status = Signed on a contract nobody signed. What
  a status change by hand should do is a question for your org's owner, not something a test decides.
- A form that fills dates from the quote may give a UTC day, which in a time zone west of UTC is the next day in the
  evening: compare dates as the org holds them, and see [assets.md](assets.md) for the date the Amend dialog offers.
- **Cleanup**: a contract, its files and an order on it deleted by Id with nothing left.
