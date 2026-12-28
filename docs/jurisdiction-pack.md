# freebooks — Jurisdiction Pack Spec

**Date:** 2026-07-29 · **Status:** RATIFIED (owner, Slack thread 2026-07-29) · **Supersedes:** nothing; extends `reports-dashboard-spec.md` §5/§6 and roadmap (deleted 2026-10-03, see git history) §0m item 5

**Amended 2026-07-30 (owner):** SE årsredovisning production + submission removed from scope — Gredor (open source, free, SIE-driven) owns it. §4 annual-report descriptors and §7 migration items 4–5 are **descoped**; the SE integration contract is the SIE 4 export (`report?type=sie`, must keep the 8999 `#RES` line for Gredor). The SRU/INK2 path (§§1–3, §7 items 1–3) remains fully in scope — Gredor does not do tax returns.

---

## 0. Purpose

freebooks serves multiple jurisdictions without per-country application code. Every country-specific concern lives in a **jurisdiction pack** — a directory of declarative files under `db/jurisdictions/<CC>/`. Adding a country means adding a directory; the app discovers it by scan (the `fxProviders/` and `report-registry.js` precedent: directory-scanned registries, no central switch).

**Data-first, code as escape hatch.** Account-mappable filings and statutory reports are pure data. New *file-format families* (XBRL, XML) or conditional business logic that isn't field arithmetic land as small shared modules behind the same registry — a contributor adding a country whose format is already supported writes **zero** application code.

## 1. Pack layout

```
db/jurisdictions/
  SE/
    coa.json                  # chart of accounts (existing)
    vat_codes.json            # tax codes (existing)
    jurisdiction.json         # manifest (this spec)
    filings/
      ink2.json               # income-tax filing descriptor (was sru_ink2.json)
      annual-report.json      # K2/K3 statutory report descriptor — DESCOPED 2026-07-30 (Gredor owns SE AR)
  SG/
    coa.json
    vat_codes.json
    jurisdiction.json
    filings/
      annual-report.json      # DESCOPED 2026-07-30 (no live need; SE precedent is Gredor)
```

`setup.init` and the company-creation flow already scan `JURISDICTIONS_DIR`; the scan is extended to load + validate the manifest and descriptors (§6).

**Default accounts in `coa.json`** (2026-12-25): an account may carry `default_role` (`AP`, `FX Gain/Loss`, `Cash`, `Bank charges`, `Write-off`, `Discount received`, `Expense`, `AR` for what customers owe, `Sales`), each on one account at most; `AP` is required. New companies start with these; they are changed in Accounting → Chart of Accounts, column Default.

## 2. `jurisdiction.json` — the manifest

```json
{
  "schema": 1,
  "code": "SE",
  "name": "Sweden",
  "currency": "SEK",
  "reportingStandards": ["K2", "K3"],
  "defaultReportingStandard": "K2",
  "taxIdFormat": "^\\d{6}-\\d{4}$",
  "taxIdSruPrefix": "16",
  "taxAttributes": [
    { "key": "loss_cf", "label": "Outnyttjat underskott", "type": "amount",
      "perYear": true, "rollforward": "closing_to_opening", "default": 0 },
    { "key": "audited", "label": "Årsredovisningen har varit föremål för revision", "type": "bool",
      "perYear": true, "default": false },
    { "key": "consultant", "label": "Uppdragstagare har biträtt vid årsredovisningen", "type": "bool",
      "perYear": true, "default": false }
  ],
  "contactAttributes": [
    { "key": "address", "label": "Adress" },
    { "key": "postnr", "label": "Postnummer" },
    { "key": "postort", "label": "Postort" },
    { "key": "contact_name", "label": "Kontaktperson" },
    { "key": "contact_phone", "label": "Telefon" },
    { "key": "contact_email", "label": "E-post" }
  ]
}
```

**Also in the manifest** (2026-12-26): `numberLocale` (how amounts are written, a locale such as `sv-SE`; `en-SG` when absent) and `taxIdCheck` (`{ "digits": 10, "luhn": true }`: the tax ID must be right before a file is made; no check when absent). In `manifest.json`: `accounting_method_names`, `accounting_method_note` and `reporting_standard_names`, the country's own words shown in Settings. A company must name an installed pack; there is no default country.

**`invoicing`** (2026-12-27, optional) says what a customer invoice from this country carries. Without it: a VAT number, a bank account number, IBAN and BIC. With it, `coa.json` must name the `AR` and `Sales` accounts.
- `support`: how far freeBooks covers the country's invoice rules. `level` is `checked`, `unchecked` (the default: usable, but Settings → Invoicing tells the user to check the rules) or `blocked` (customer invoices can't be turned on: approved software or e-invoices are required by law). `note` is shown with it: the limits, or why it is blocked. Say `checked` only after reading the law's list of invoice content.
- `requires`: what must be filled in before an invoice can be issued: `company_address`, `company_tax_id`, `company_vat_number` (only for VAT-registered companies), `company_registered_office`, `customer_address`, `customer_tax_id`. A VAT code in `vat_codes.json` with `"customer_vat_number": true` needs the customer's VAT number too.
- `paymentReference`: `"ocr"` for the number with a length digit and a check digit (Bankgirot); without it the invoice number is the reference. `defaultVatCode`: the code on a new line when the customer has none.
- `vatNumber`: `label`, `format` with `formatHint`, and `fromTaxId` (`{ "digits": 10, "prefix": "SE", "suffix": "01" }`) where the number follows from the tax ID; it is then suggested when customer invoices are turned on.
- `paymentMethods`: the ways to be paid, in order: `bankgiro`, `plusgiro`, `iban`, `bic`, `bank_account`, `paynow`. `paymentQr`: the QR code that can be turned on, `usingqr` or `paynow` (`api/src/payment-qr.js`).
- `language`: the printed invoice's language to customers at home (`locales/<language>.json`); English when absent, and to customers abroad. `title` {en, …}: what an invoice with VAT is called where the law fixes it (Singapore: Tax Invoice).
- `homeCurrency`: on an invoice in another currency, `vat` prints the VAT in the company's currency, `all` (the default) also the totals without and with it.
- `registeredOffice`: asks for the town of the board: `hint`, and `taxIdStartsWith` for the companies that must print it. `notVatRegisteredText` {en, …}: why there is no VAT when the company isn't registered.
- In `vat_codes.json`, `invoice_text` {en, …} is the reason printed where a sales code charges no VAT; every such code needs one.
- `badDebt`: writing off an invoice the customer can’t pay: `account` (expense) and `recoveredAccount` (income) in `coa.json`, added to a company that lacks them when first used; `vat`: the VAT is taken back (then with `source`); `conditions` {en, …} shown in the dialog. Left out: not offered.
- `statements`: yes/no settings that print a sentence, such as Sweden's F-tax: `key`, `label`, `hint`, `text` {en, sv}.

**`taxAttributes`** declares the per-fiscal-year tax facts the books cannot derive (carryforwards, flags). They are stored in **one JSON column** `periods.tax_attrs` keyed by attribute key — a new country's attributes need no schema migration. The Periods settings grid renders columns from the descriptor (FB.list; `amount`/`bool`/`text` editors); company-level defaults live in `company.attr` (`tax.<key>`), the period row overrides.

`rollforward: "closing_to_opening"` marks a carryforward: the filing engine computes the year's closing value and **proposes** it as next year's opening (warning until the prior year is `tax_filed_at`-stamped; the *filed* artifact is the audit chain — the opening always traces to what the authority received, not to a recomputation).

## 3. Filing descriptors (`filings/*.json`)

One file per authority filing. Example — `SE/filings/ink2.json` (shape):

```json
{
  "schema": 1,
  "id": "ink2",
  "name": "Inkomstdeklaration 2 (SRU)",
  "authority": "Skatteverket",
  "emitter": "sruLines",
  "downloads": [{ "label": "blanketter.sru", "path": "sru/ink2?period={period}" }],
  "version": "{form}",
  "forms": { "newEdition": "P4", "parts": [{ "through": 4, "code": "P1" }, …] },
  "blanketts": ["INK2", "INK2R", "INK2S"],
  "fields": {
    "7261": { "blankett": "INK2R", "accounts": ["1630", "1680"], "kind": "asset" },
    "7302": { "blankett": "INK2R", "accounts": ["2091", "2098", "2099"], "kind": "equity" },
    "7417": { "accounts": ["8310", "8314"], "kind": "income" },
    "7550": { "op": "sign_split_loss", "source": "book_result" },
    "7450": { "op": "sign_split_profit", "source": "book_result" },
    "7754": { "accounts": ["8314"], "kind": "income" },
    "7763": { "op": "tax_attr", "attr": "loss_cf" },
    "7770": { "op": "loss_closing" },
    "7114": { "op": "copy", "source": "7770" },
    "7104": { "op": "copy", "source": "7670" },
    "8041": { "op": "flag", "attr": "consultant", "emitWhen": false, "value": "X" },
    "8045": { "op": "flag", "attr": "audited", "emitWhen": false, "value": "X" }
  }
}
```

As built 2026-08-01: each field carries `blankett` (engine stays emitter-agnostic); `tax_attr` resolution = query-param override → `periods.tax_attrs` → warning+0; `emitZero:true` forces emission of 0 (7763); 7011/7012 engine-injected per blanket.

**INK2 since 2026-12-25:** rows take account *ranges*, not lists: `ranges`; `netRanges` (plus/minus rows: only the row the net falls on); `choice` (ranges that follow an answer kept in `periods.tax_attrs.ink2`); `unclosedResult` (results not yet moved to equity). `input` marks a tax adjustment that can be entered (1 raises, −1 lowers the taxable result, 0 is information), with `label` {en, sv}, `hint` {en, sv}, `remind` ranges and `min`. `final_surplus`/`final_deficit` replace `loss_closing`: the taxable result after older losses goes on one of them, never both. `order` is the order of the lines in the file. `review` gives the review page (`pages/tax-return.js`) the names of the parts, the headings, and the name of each row that has no `label`, from the agency's field list: go through them when `years.to` is raised. A download with `page` instead of `path` is a page of ours. The example above shows the shape before this.

**Any fiscal year (2026-12-27):** `forms` gives the form's code: the year the fiscal year ends in and a part by its last month (`2025P3` for one ending 31 August 2025). A new edition comes with P4 and holds through the next P3, so `years` counts editions: `to: 2026` covers years ending through August 2027.

**Each year:** compare Skatteverket's new INK2R/INK2S/INK2 field lists ("Nyheter from beskattningsperiod ÅÅÅÅP4") and BAS's INK2 table (bas.se → Kontoplaner → SRU) with this file, change the rows that differ, then raise `years.to`. Until then that year's file is refused. The pack linter checks that no account is on two rows and that the pack's own accounts all have one.

**Since 2026-12-26:**
- `vat_codes.json`: `+` puts one amount in several boxes (`"1,6/5+14,7"`). On a reverse-charge code the sales net box gets the purchase's value.
- `due`: `endOfMonth: true` with `fy_end_plus_months` (the last day of that month), and `date_in_later_year` (`yearsAfter`, `month`, `day`).
- `imported_vat` (2026-12-28): how the VAT return reads vouchers imported from another program, which have no VAT codes (`api/src/vat-imported.js`). The company's own codes say which account is which; `codes` (`{ "2610": { "code": "SE25", "side": "sales" } }`) settles accounts that no code uses, or several do; `range` is where VAT accounts lie, so one without a box is named; `settlement` are the accounts VAT is moved to when a period is settled.
- `closing.vatSettlement` (2026-12-28): the year-end step that empties the VAT accounts: `range` [from, to], `receivableAccount` (VAT to get back) and `payableAccount` (VAT to pay). Left out: no such step.
- `closing.incomeTax.rates`: `percent`, or `bands` (`[{ "upTo": 10000, "percent": 4.25 }, …, { "percent": 17 }]`); `roundIncomeTo` (10) and `roundTaxTo` (1), both rounded down; `note` {en, sv} is shown with the suggestion.
- `alsoReport` in a VAT return (`boxes`, `text` {en, sv}): said with the file when one of the boxes has an amount.
- `period_kind: "sales_list"` (2026-12-28), with `list`: the EU sales list (`api/src/sales-list.js`). `boxes` says which box of the VAT return the `goods`, `triangular` and `services` codes fill; `goodsMonthlyFor` for how many quarters after goods it stays monthly; `countries` and `prefixes` which VAT numbers are right; `service` and `name` where it is sent and what the file is called. Its reminders come only for periods with such sales. The emitter exports `emitSalesList({ orgNumber, period, contact, rows })` and `contactProblem(contact)`.
- Codes added to a pack reach existing companies through Accounting → Tax Codes ("In the country pack but not here"), which also adds the accounts they need. Changing a code that companies already have takes a migration.

**Kinds (computed by the engine):** `asset` (DR−CR at period end), `equity`/`liability` (CR−DR at end), `cost` (DR−CR within period), `income` (CR−DR within period). Whole-unit rounding, half-up on absolute value; zero/absent fields omitted unless the descriptor says otherwise.

**Ops (closed vocabulary — never arbitrary code in JSON):** `sum_fields`, `copy`, `sign_split_profit`/`sign_split_loss` (book result by sign), `abs`, `subtract`, `tax_attr` (read period tax attribute), `loss_closing` (opening + tax result, loss branch), `profit_closing`, `flag` (constant emitted when a tax attribute matches), `constant`.

**Emitters** (since 2026-12-26) live in the pack that uses them, `<CC>/emitters/<name>.js`: `SE/emitters/sruLines.js` (INK2) and `eskd.js` (VAT file). The core finds them through `packEmitter(code, name)`. An emitter only writes; what goes in the file and whether it may be filed is decided by the core. A VAT emitter exports `emitVatFile({ orgNumber, end, boxes, payable })`, `extension`, `contentType` and `encoding`; `_template/emitters/vatCsv.js` is the example. A format that two countries share is moved to a shared place when that happens.

**What the core still knows of Sweden:** the calculation and dialog of INK2 (`filings.js`, Calendar) and the SIE format. Another country's income tax file needs work there.

**Pack code has full access to the books.** Packs are reviewed and shipped with freeBooks; `FREEBOOKS_PACKS_DIR` (another folder of packs) is for developing one.

## 4. Annual-report descriptors (`filings/annual-report.json`) — DESCOPED 2026-07-30

**SE årsredovisning production + submission is owned by Gredor (open source, free), fed by the freebooks SIE 4 export — this section is retained as design reference only; no build is planned.** The `report?type=ar` K2 composite that predated the descope was removed 2026-12-07 (unlinked, and it misplaced accounts without a subtype). The `annual-report.json` descriptors stay: the Calendar's filing list reads their due rules and the Facts panel. If a future jurisdiction has no Gredor-equivalent, this design is the starting point.

The statutory report composite (Bolagsverket årsredovisning, ACRA FS, …): sections, line structure, comparatives. Shape:

```json
{
  "schema": 1,
  "id": "annual-report",
  "name": "Årsredovisning",
  "authority": "Bolagsverket",
  "variants": {
    "K2": {
      "statements": [
        { "id": "rr", "title": "Resultaträkning", "kind": "pl",
          "lines": [
            { "label": "Nettoomsättning", "subtypes": ["Revenue"] },
            { "label": "Övriga externa kostnader", "accounts": ["6570"], "sign": -1 },
            { "label": "Ränteintäkter", "subtypes": ["Financial Items"] }
          ] },
        { "id": "br", "title": "Balansräkning", "kind": "bs", "comparatives": 1, "lines": [] }
      ],
      "notes": [
        { "id": "principer", "title": "Not 1 — Redovisningsprinciper", "template": "K2_TEMPLATE" }
      ]
    }
  }
}
```

`variants` keyed by the company's `reporting_standard`. Lines reference accounts or account **subtypes** (the pack's own COA vocabulary — subtypes are already the report-section unit in the macros). The renderer (`api/src/report-composite.js`) produces the print-ready page; comparatives come from the prior period automatically.

## 4b. Profit & Loss and Balance Sheet (`statements.json`, optional) — built 2026-12-27

The statements in the country's own form, for the screen, comparisons, Profit & Loss by center and CSV (`reports/statement-layout.js`). Without the file a country gets the general statements, grouped by account subtype. `pl` and `bs` are lists of lines, top to bottom; each line is one of:

- `heading` {en, sv}, with `level` 1 or 2: shown when something stands under it.
- `id`, `label` {en, sv}, `ranges` ["3000-3799"]: the accounts with those numbers, then their total. Accounts are placed by the first four digits of the number, not by type or subtype. Left out when nothing is on it.
- `sum`: a list of ids, or `"above"` for everything so far (a result). `final` marks the last line.
- `rest`: accounts that fit no line, so that nothing is ever left out of the totals. One in `pl`, one per side in `bs`.

In `bs` lines have a `side`, `asset` or `credit`, and one has `unclosedResult`: the result not yet closed goes there. In the P&L costs are minus, so every result is the sum of what stands above it. The CSV file has the line's `id` in `line`, the same in every language. The pack linter checks that ranges don't overlap and that every account of `coa.json` has a line. Sweden's follows K2 (BFNAR 2016:10, chapter 4), with gross profit and the result before and after depreciation added. It is a report for the bookkeeping; the annual report itself still comes from Gredor.

## 4c. Subtype and cash flow category by account number (`account-defaults.json`, optional) — built 2026-12-27

`coa.json` has both for the accounts a new company starts with. This file has them for every other number, so that accounts from a SIE file or added by hand get them too (`api/src/account-defaults.js`). `cashFlow` is a list of `category` and `ranges`, for balance-sheet accounts; `subtype` a list of `subtype`, account `type` and `ranges`. The first line that holds the number decides, so exceptions go first. Only blanks are filled in: Accounting → Chart of Accounts offers it for accounts already there. The linter checks that `coa.json` has the same categories.

## 5. What stays code

- Emitters, in the pack's `emitters/`.
- Conditional business logic that is not field arithmetic (e.g., Swedish loss-utilization *spärr* rules) — as engine *op* implementations, reviewed like any code.
- The pack linter (§6).

## 6. Pack validation (CI gate)

`tests/jurisdiction-packs.mjs` loads every `db/jurisdictions/*/` and asserts: manifest parses + `schema` known; every `accounts:[...]` reference in every descriptor exists in the pack's `coa.json`; every `subtypes:[...]` reference exists in the pack COA's subtype vocabulary; referenced emitters exist; `reportingStandards` non-empty; tax attribute keys unique. A broken pack fails the build with the file and key named. Runs in the existing contract-test harness (P1-2 pattern).

## 7. Migration from the 2026-07-29 state

1. Manifests for SE + SG (wrap the existing coa/vat packs).
2. `api/src/sru.js` → split into engine (`filings.js`) + `emitters/sruLines.js` + `SE/filings/ink2.json`. Routes unchanged (`/api/:company/sru/ink2`, `/sru/info`). **The golden test (`tests/sru-golden-2024.mjs`) is the acceptance contract — it must stay byte-identical green.**
   - ✅ DONE 2026-08-01 — engine `api/src/filings.js`, emitter `api/src/emitters/sruLines.js`, descriptor `db/jurisdictions/SE/filings/ink2.json` live; `api/src/sru.js` + `db/jurisdictions/SE/sru_ink2.json` deleted; routes rewired in `reports.js`; pack linter extended with an emitter-existence check.
3. `periods.tax_attrs` JSON column (idempotent ALTER, house style); Periods grid columns from the manifest; `ink2.js` descriptor constants (8041/8045) become `flag` ops on the declared attributes; `loss_cf` query param remains as an explicit override, period value is the default.
   - ✅ DONE 2026-08-01 — scope = `tax_attrs` column (pre-existing) + `flag` ops + `loss_cf` period-default; Periods-grid columns deferred per roadmap (deleted 2026-10-03, see git history) §0q API-first; company.attr defaults + rollforward proposal (§2) not yet built.
4. ~~K2 `annual-report.json` + composite renderer~~ — **CANCELLED 2026-07-30** (Gredor owns SE årsredovisning production/submission via the SIE 4 export; `report?type=ar` viewer removed 2026-12-07).
5. ~~SG `annual-report.json` as the seam-proof second pack~~ — **DESCOPED 2026-07-30** (no live SG need; resurrect if a jurisdiction without a Gredor-equivalent appears).

## 8. Contributor contract

The step-by-step guide is `db/jurisdictions/_template/README.md`; `api/test/new-country.test.js` follows it with a made-up country.

> To add a country: create `db/jurisdictions/<CC>/` with `coa.json`, `vat_codes.json`, `jurisdiction.json`, and one descriptor per statutory filing/report. Run the pack linter. A return filed as a file also needs an emitter in the pack; no application code, except for income tax returns (§3).
