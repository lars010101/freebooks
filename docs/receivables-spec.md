# Receivables (Kundreskontra) Spec

**Date:** 2026-12-02 · **Status:** Approved 2026-12-02 (all §12 recommendations accepted). Phase 0 built 2026-12-02. Stage 1 (§3, §4.6, the tables) stage 2 (§4.1–4.4), stage 3 (§4.5) and stage 4 (§5, §6, §8) built 2026-12-27; stage 5 (§7), stage 6 (§11) and bad debts (§9) built 2026-12-28; see the box below.

> **Changes 2026-12-27.** (1) Receivables is opt-in per company: Settings → Bookkeeping → Customer invoices, off by default. (2) Overpayments and refunds, and the cash method for sales, are part of this phase. (3) Credit notes share the invoices' number series. (4) What a country asks of an invoice is in its pack (`invoicing`, `jurisdiction-pack.md`), not in general code. (5) The tables are migration 025 (not 007). (6) One standard invoice layout; logo, texts and payment details can be changed, there is no designer.
>
> Stages: 1 settings, tables, Customers · 2 invoices · 3 the document · 4 payments and credit notes · 5 bank matching · 6 Aging, Control and checks.
>
> Stage 2 as built: an invoice is a line's quantity × price less discount, rounded per line; VAT is worked out per code on the sum of its lines. A line without an amount is a line of text; a negative line is a deduction. Vouchers are numbered in journal `AR`, made when invoices are turned on. Issuing runs in one transaction with the number, the voucher and the lock. Each country has a level: checked, not checked, not possible (`jurisdiction-pack.md`).>
> Stage 3 as built: issuing also writes the finished document (HTML with its styles, logo and QR code inside) to `invoice_documents`, in the same transaction, and nothing changes it afterwards; an invoice issued before this gets its document when it is first opened. It is in the country's language to customers at home and in English to customers abroad, where legal texts keep the law's own words too. Read for Sweden: mervärdesskattelagen (2023:200) 17 kap. 24–29 §§ and aktiebolagslagen 28 kap. 5 § (registered office); for Singapore: IRAS's list for a tax invoice. The payment QR code is off until turned on, since not every bank app reads it, and only on invoices to customers at home: UsingQR revision 2 in Sweden (SEK only), PayNow by UEN in Singapore (SGD only, fixed amount). No page numbers: the browser prints the pages; the number is called OCR only to customers at home when a bankgiro or plusgiro is filled in; a long invoice repeats its number at the top of each.
>
> Stage 4 as built: `receipts.js` books everything that settles an invoice, and each voucher line on the receivables account names its invoice (`voucher_lines.invoice_id`, migration 028), so what is open on any day can be read from the books (`invoices_open_at`). What a customer pays too much is a row of its own in `invoices` (`doc_type` 'overpayment', without a number), open until it is used or paid back; its payment can't be undone while it is used. A credit note takes customer, currency, rate, receivables account and VAT codes from its invoice, can't be more than what is left to credit, and is taken off the invoice in the same transaction as it is issued. Only a person issues one. Small differences go to the account with Default "Write-off" (3740 in the Swedish chart for new companies), without VAT. Foreign invoices are revalued one by one. On the cash method an overpayment is booked without revenue or VAT until it is used. A payment made before the year-end booking can't be undone after it, for bills too.
>
> Stage 6 as built: Aging is Payables' own table with the customers' documents (`buildAging`, `invoice.aging`), and both pages show their reports through `report-embed.js`. Credit counts negative and is never late. Control (`ar_control`) compares what is open on the invoices with the account, not the account with itself: invoices in the company's currency count with their open amount, foreign ones with what their voucher lines carry. It also shows what is booked on the account without an invoice. Balances brought in with a SIE file have no invoices, so a difference they explain is a warning. Integrity has it as "AR Subledger vs GL", only where invoices have been issued; the Close Checklist gets it through its Integrity step, which leads to Control when that is all that fails.
>
> Stage 5 as built (`bank-receipts.js`): a match is a plan, not lines. It holds the same body `payment.record` or `invoice.credit.refund` takes; the voucher shown in the Inbox comes from a dry run, and approving runs the plan with `receipts.js` in one transaction with the suggestion. It is refused if what is open has changed since. The OCR is looked for before the user's own bank rules, the number, the name and the amount after them. An OCR of fewer than five digits, or a number without a word for invoice before it, also needs the amount or the name. A text that names a customer is never matched to another one, and two equally good customers give no suggestion. Suggestions still waiting count as paid when the next line is matched. A shortfall up to the write-off limit's fixed amount is written off in the same voucher; one within its percentage is left open unless `~` says otherwise; larger ones are part payments (no discount or fee is guessed at, unlike for bills). More than what is open becomes the customer's credit, but only when the OCR or the number says which invoice it is. An outgoing line pays back a credit when it is the whole of it and the text names the customer or the credit note.

**Scope:** Customer invoicing and the customer ledger, built by mirroring Payables (bills, credit notes, payments, refunds, OCR, cash method, bank matching, year end, Aging, Control). Closes issue #110 (roadmap P3-1).
**Depends on:** `ap-credit-notes-spec.md`, `cash-method-spec.md`, `bank-match-bill-settlement-spec.md`, `payables-ux-spec.md`, `ia-spec.md` (keys).
**Consumers (new):** `api/src/invoices.js`, `api/src/pages/receivables*.js`, `api/src/pages/invoice-edit.js`, migration 025, `db/macros.sql` (`ar_control`), `reports/render.js` (AR Aging, AR Control, invoice print view). **Changed:** `api/src/vat.js` (§2), `api/src/settlement.js`, `api/src/bank.js` (incoming lines), `api/src/journal.js` (approve hook), `api/src/period-close.js`, `api/src/partners.js`, `api/src/nav-registry.js` (`g r`), SE pack (`vat_codes.json`, `coa.json`).

---

## 0. What's different from Payables

Most of AR is AP inverted (debit ↔ credit, payables ↔ receivables, expense ↔ revenue, out ↔ in). Five things are not:

1. **freeBooks issues the document.** A bill arrives; an invoice is made here. So AR needs invoice numbering, the legally required invoice content, an invoice you can print or save as PDF, and the company's own details (address, VAT number, bankgiro, F-tax).
2. **An issued invoice can't be voided.** It has been sent and carries a number from a gapless series; the correction is a credit note (Mervärdesskattelagen 17 kap; BFL verifikationer). Only a draft can be deleted.
3. **freeBooks generates the OCR,** so bank matching of incoming payments can be exact.
4. **Bad debts change VAT.** A confirmed customer loss (konstaterad kundförlust) reduces output VAT; a small unpaid difference does not.
5. **The agent has less to do.** There's nothing to extract; it may draft invoices on request (§10).

## 1. What exists today

Verified in code, 2026-12-02:

- `partners` already has `is_customer`, `default_revenue_account`, `default_ar_account` (`db/schema.sql`), and `partner.list` filters `partner_type: 'customer'`. Partner proposals in Inbox already suggest customers.
- `payments` already has `direction` and `invoice_id`.
- `g r` is reserved for Receivables (`nav-registry.js`); the old stub page was removed 2026-08-05 (PR #86).
- `companies` has `tax_id`; the SE pack's contact attributes are address, postnr, postort, contact name/phone/email. No company bankgiro, VAT number or F-tax field.
- SE account plan has 1510 Kundfordringar, 2611–2614 output VAT, 3010/3040 sales, 3740 öresutjämning. No 1515/6351 (bad debts), no export/EU sales accounts.
- No email sending, no PDF library (only `pdf-parse` for reading).

## 2. Prerequisite: the VAT return must split sales from purchases — built 2026-12-02 (Phase 0)

`generateVatReturn` grouped by VAT code and put each code in one `report_box` (SE25 → "05,10"), so purchase VAT under SE25 landed in the sales boxes, netted against sales VAT; the payable total was right, the boxes were not. Several SE boxes were also wrong (12 % and 6 % sales nets belong in 05, not 06/07; reverse-charge VAT in 30/31, not 21/23; SE0 in 08, which is rental income under voluntary VAT). No real company was affected: `example_se` and `example_sg` have no VAT codes (VAT booked straight to accounts).

As built:

- **Direction from the account, no new column.** A VAT-coded line on the code's output account is a sale, on its input account a purchase; a zero-rate line (which now keeps its code on the revenue/expense line, since there is no VAT line to carry it) is a sale on a Revenue account, else a purchase. Amounts are the stored signed `vat_amount_home` / `net_amount_home`, so reversals and credit notes net as before.
- **`report_box` format:** `<sales net>,<sales VAT>/<purchase net>,<purchase VAT>`, blank = not reported (`vat.js` `parseReportBox`). Reverse charge needs no special case: its input line carries the net and input VAT, its output line the self-assessed VAT. A value without "/" (a user's own, pre-007) reads as sales boxes, with purchase VAT shown as UNASSIGNED until edited. The VAT code editor's column header explains the format.
- **SE codes:** SE25 `05,10/,48`, SE12 `05,11/,48`, SE6 `05,12/,48`, SE0 now "Exempt / other sales" `42/`; reverse charge SERC (EU services) `,30/21,48`, SERCG (EU goods) `,30/20,48`, SERC12 (EU goods 12 %) `,31/20,48`, SERCX (non-EU services) `,30/22,48`; sales SEEUG `35/`, SEEUS `39/`, SEEXP `36/`, SEEXS `40/`, each sales code with its invoice text in the pack (`invoice_text`) for §4.4.
- **SG codes** (GST F5, **not verified against IRAS**): SG9 `1,6/5,7`, SG0 `2/5`, SGEX `3/`, SGRC `,6/14,7`.
- **Return output:** one entry per box with its amount and the codes behind it, plus sales VAT, purchase VAT and payable (sales − purchase). The report page and CSV show it per box.
- **Migration 007** updates codes still holding the old pack value (a user's own value is left alone), updates old pack descriptions, and adds the new codes to companies that already have that pack's codes. Journal lines are untouched.
- Tests: `api/test/vat-return-boxes.test.js`.

## 3. Customers

Receivables → **Customers** tab, the Vendors tab mirrored over `partners` with `is_customer`. One partner can be both. Columns: name, org/VAT number (required for EU reverse-charge sales), address (street, postal code, city, state/province, country; which parts show, which are required and how they are written follow the partner's country, `api/src/addresses.js`; one entered whole before 2026-12-27 stays as it is), email, payment terms (days), currency, default revenue account, default AR account (1510), default VAT code, notes. Duplicate check on name/org number as for vendors (warns).

## 4. Invoices

### 4.1 Data

A new `invoices` table and `invoice_lines` subledger (recommended, §12.1), mirroring `bills`/`bill_lines`: `invoice_id`, `invoice_number`, `doc_type` (`invoice` / `credit_note`), `credits_invoice_id`, `partner_id`, `partner_name`, `date`, `due_date`, `currency`, `fx_rate`, `amount`, `amount_home`, `net_amount`, `vat_amount`, `ar_account`, `status` (`draft` / `issued` / `paid` / `credited` / `deleted` for drafts only), `amount_paid`, `ocr`, `our_reference`, `your_reference`, `booked_at`, `cash_lines`, `issued_at`, `issued_by`. Lines: description, quantity, unit, unit price, discount %, revenue account, VAT code, cost/profit center.

### 4.2 Lifecycle

- **Draft:** free to edit or delete; no number.
- **Issue** (`w` on the form, "Issue invoice"): validates the legal content (§4.4), takes the next number in the series, generates the OCR, books DR receivables / CR revenue / CR output VAT (cash method: books nothing, §8), and locks the invoice.
- **After issue:** only the references and the due date may change. `x` opens a credit note for it (no Void choice, §0.2).
- **Paid / credited** when settled by payments and credit notes.

### 4.3 Numbering and OCR

- One series per company, gapless, strictly increasing, assigned at issue (`invoice_sequences`, like `journal_sequences`). Start number set in Settings → Invoicing. Credit notes share the series (common practice; a separate series is allowed by law but adds nothing here).
- OCR = invoice number + a length digit + a Luhn check digit (Bankgirot "hård kontroll" format), validated by `paydetails.checkPaymentReference`.

### 4.4 Required content (ML 17 kap 24 §)

Issue refuses when anything is missing: date, number, company name, address and VAT number; customer name and address; customer VAT number for EU reverse-charge sales; per line a description, quantity and price; VAT rate and amount per rate (in SEK if invoiced in another currency); total; the legal text for exempt/reverse-charge codes; "Godkänd för F-skatt" when the company has F-tax (setting).

### 4.5 The invoice document

A print view of the issued invoice (company details, customer, lines, VAT summary, total, due date, bankgiro/IBAN, OCR) at its own route, styled for A4. Saved as PDF with the browser's print (recommended, §12.3); a server-side PDF and email sending come later (§13). The document is attached to the invoice's journal entry as its verification.

### 4.6 Company invoice settings

Settings → Invoicing: VAT number, F-tax yes/no, bankgiro, plusgiro, IBAN/BIC (checked as for vendors), default payment terms, start number, late-payment interest text, footer text, logo (an attachment).

## 5. Customer payments

Mirror of `bill.payment.record` / `settlement.js`, direction `in`:

- **Record payment** (`P`): DR bank / CR receivables, partial or full; foreign currency with FX gain/loss at the booking rate (same as bills).
- **Overpayment:** the excess stays on the customer as unapplied credit (AR balance goes negative) and is applied to a later invoice or refunded, exactly like an open supplier credit note (recommended, §12.4).
- **Small difference** (öresavrundning, within the write-off threshold): written off to 3740, no VAT.
- **Void payment:** reverses the batch, restores the balance.

## 6. Credit notes

Mirror of `ap-credit-notes-spec.md`: a credit note references the invoice it credits, takes the next number, books the invoice entry negated (VAT signed negative, so the VAT return nets), and is applied to that invoice automatically when it's open; applied credit to other invoices (`P` on the credit note) and refunds work as for suppliers. Partial credit by line or amount.

## 7. Bank matching (incoming lines)

Tier 2 for positive bank lines against open invoices, the bill matcher mirrored: OCR first (exact, since freeBooks issued it), then invoice number in the text, then amount (exact, discount, fee, partial) and 1:N; foreign invoices in the FX band with corroboration. The approve hook settles the invoice. Outgoing lines can match customer refunds. The guards from today's matcher fix apply.

## 8. Cash method

`cash-method-spec.md` applied to sales: issuing books nothing; each payment books its share of revenue and output VAT at the payment date (VAT in the payment's period); credit applied is a settlement; at year end open invoices are booked as receivables with their VAT (`invoice.book_open`, the same Close Checklist step lists invoices too).

## 9. Reminders and bad debts

- **Overdue list** on the Invoices tab (status chip), and a **payment reminder** print view (påminnelse) for an overdue invoice. Reminder fee (max SEK 60 by law, only if agreed in writing) and late interest (reference rate + 8 %) are added as a new invoice when wanted; Phase 2.
- **Bad debt, as built 2026-12-28** (`invoice.bad_debt`, `W` on an open invoice): needs a date and what shows the loss; the dialog has the country’s conditions and the voucher. Accounts, conditions and whether VAT is taken back are in the pack (`invoicing.badDebt`). The VAT is worked out per code from the invoice less its credit notes, for the unpaid share; a foreign invoice leaves at its booking rate. Cash method: never booked, so it is only closed; after the year-end booking it is as with the invoice method. The part written off can’t be credited too. Money afterwards (`invoice.bad_debt.recover`, `P`) is a payment of its own (method `recovered`): bank / 3950 and output VAT; the invoice stays settled. Payment reminders with fees are not built. The plan was:
- **Bad debt** (`write_off` with kind *Confirmed customer loss*): books the unpaid remainder to 6351 Konstaterade kundförluster and reverses its share of output VAT (ML 15 kap 1 §), dated when the loss is confirmed (bankruptcy, failed collection). Doubtful debts (1515 / 6352 provision) are a manual journal entry; no VAT change. New SE accounts: 1515, 1519, 6351, 6352.

## 10. Agent and Inbox

- The agent may **draft** an invoice through the API (`invoice.draft.save`, e.g. from a chat request); drafts appear in Inbox for review, and `w` on an agent draft reads "Approve & issue", as for bills. The agent never issues.
- Payments received come in through bank matching as today.
- No document extraction for sales.

## 11. Pages, reports, keys

- **Receivables** (`/:company/receivables`, `g r`, sidebar under Payables): tabs Invoices · Customers · Aging · Control, mirroring Payables.
- **Invoice edit** (`/:company/invoice/:id`): the bill editor's layout and keys. `n` new invoice; `w` issue (shows the print preview with the number it will get, then issues on confirm); `W` save as draft (§12.7); `x` credit; `P` record payment / apply credit; `o` open the print view.
- **Reports:** AR Aging (by customer, buckets as AP), AR Control (receivables in the GL vs open booked invoices, unbooked line for cash method; mirror of `ap_control`), customer statement (print view per customer).
- **Close Checklist:** "AR Control balances" engine item; cash method step covers invoices.
- `?` overlay and `ia-spec.md` updated with the Receivables keys.

## 12. Decisions (2026-12-02)

All recommendations accepted: separate tables; credit only after issue; browser print to PDF; overpayments as open customer credit; one number series; VAT direction fix first; human drafts for invoices (`w` issues after preview, `W` saves a draft).

1. **Data model:** separate `invoices` / `invoice_lines` tables (**recommended**: AR differs at issue, numbering and VAT; column names like `ap_account` and `vendor_ref` would be wrong on a sales invoice), or one documents table with a direction column (less code at first, more branches everywhere after).
2. **Issued invoices:** credit only, no void (**recommended**, legal), or allow void of an issued invoice that was never sent.
3. **Invoice document:** browser print to PDF in v1 (**recommended**, no new dependency), or a server-side PDF library now.
4. **Overpayments:** unapplied credit on the customer's ledger (**recommended**, mirrors supplier credit), or post to 2420 Förskott från kunder.
5. **Credit note numbering:** same series as invoices (**recommended**), or a separate series.
6. **VAT direction fix (§2) first, as its own release** (**recommended**), or folded into Phase 1.
7. **Drafts you make yourself:** bills have none (only agent drafts, decided 2026-11-30). For invoices **allow them** (**recommended**): an invoice is composed and checked before it takes a number, and Fortnox, Bokio and Xero all keep unsent drafts. `w` issues after a preview, `W` saves a draft. Or: no human drafts, `w` issues directly, as for bills.

## 13. Phases

- **Phase 0 (built 2026-12-02):** VAT direction split, corrected boxes, sales and reverse-charge VAT codes (§2).
- **Phase 1:** customers, company invoice settings, invoices (draft, issue, numbering, OCR, required content, print view), payments (partial, FX, small differences, void), credit notes, bank matching of incoming lines, AR Aging, AR Control, Receivables page and keys.
- **Phase 2:** overpayments and refunds, cash method for sales, reminders with fee and interest, bad debts with VAT, customer statements, agent drafts.
- **Later (not planned):** email sending, server-side PDF, recurring invoices, an article/product register, periodic summary (periodisk sammanställning) for EU sales, ROT/RUT, e-invoicing (Peppol).

## Sources

Titles only; links to be added when each rule is checked during the build.

- Skatteverket, Fakturering (krav på fakturans innehåll, ML 17 kap 24 §)
- Skatteverket, Momsdeklarationens rutor (05–12, 35–42, 48)
- Skatteverket, Kundförluster och moms (ML 15 kap 1 §)
- Bankgirot, OCR-referenskontroll (längd- och kontrollsiffra)
- Räntelagen (1975:635) 6 § and Lag (1981:739) om ersättning för inkassokostnader (påminnelseavgift SEK 60).
