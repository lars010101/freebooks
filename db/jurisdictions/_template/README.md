# Add your country

A country is one folder here. Nothing in the app names a country, so adding one means copying this folder and filling it in.

1. Copy `_template` to your two-letter country code, for example `NO`, and put the code in `jurisdiction.json` and `manifest.json`.
2. Fill in the files:

| File | What it holds |
|---|---|
| `coa.json` | The chart of accounts a new company starts with. One account has `default_role` `AP` (what you owe suppliers); `Cash`, `Expense`, `Bank charges`, `FX Gain/Loss`, `Discount received` and `Write-off` are optional. `AR` (what customers owe) and `Sales` are needed for customer invoices. |
| `vat_codes.json` | Tax codes: rate, accounts and boxes in the return. `report_box` is `sales box,VAT box/purchase box,VAT box`; leave a place empty when there is no such box, and use `+` for one amount in several boxes (`5+14`). |
| `jurisdiction.json` | Currency, how amounts are written (`numberLocale`), the tax ID's form, closing accounts, income tax rate, currency revaluation, and what an invoice carries (`invoicing`). |
| `manifest.json` | What the new-company page says: names, tax ID example, tax periods, accounting methods. Keep `"status": "preview"` until someone has filed from it. |
| `filings/*.json` | One file per return: when it is due and, if it can be filed as a file, which box goes where. |
| `account-defaults.json` | Optional: subtype and cash flow category by account number, for accounts that are imported or added by hand. |
| `statements.json` | Optional: the lines of the country's Profit & Loss and Balance Sheet, with the accounts on each. Without it the general statements are used. |
| `emitters/*.js` | Only if a return is filed as a file: the few lines that write the authority's format. |
| `wht_codes.json` | Optional: withholding tax codes. |

3. Check it: `node tests/jurisdiction-packs.mjs`. It names every account, box or rule that doesn't fit.
4. Try it: start freeBooks with a separate database (`FREEBOOKS_DB_PATH`) and create a company in your country. To keep the pack outside this folder meanwhile, set `FREEBOOKS_PACKS_DIR` to the folder that holds it.

Say where each rule comes from (a link and the day you read it, in `source`). The texts are in English; the pack `SE` is the most extensive example, and `docs/jurisdiction-pack.md` describes every field.

An income tax return as a file, like the Swedish INK2, still needs work in the app itself: its calculation follows the Swedish form.
