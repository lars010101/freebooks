# Cash Method (Kontantmetoden) Spec

**Date:** 2026-12-02 · **Status:** Approved 2026-12-02 (all §10 recommendations accepted). Phase 1 built 2026-12-02: setting with the switching rule (`company.attr.save` accounting_method, fiscal year from `companies.fy_start`), deferred booking (`createBill`, `bills.booked_at` / `cash_lines`, migration 006), proportional payment booking (`settlement.js` `cashShareLines`, single and multi-bill), bank matching (one home-currency bill per outgoing line; other shapes against an unbooked bill fall through), approve-time settlement, write-off without a journal, year-end `bill.book_open` with dry run and the `period.close` guard, AP Control rewritten to a per-document net of tagged AP lines plus an unbooked line. Tests: `api/test/cash-method.test.js`. Phase 2 built 2026-12-02: credit notes (§7), 1:N bank matching across unbooked and booked bills. Also built 2026-12-02: bank matching of foreign-currency unbooked bills (full balance when matched as full, otherwise the bank amount at the day's rate; the bill-currency amount rides on the proposal as cash_settled_foreign), and the year-end steps in Calendar → Close Checklist ("Book open invoices" with the dry-run preview, "Close the year"), offered only for a period spanning a year that has ended.
**Scope:** Let a company keep its books by the cash method (kontantmetoden / bokslutsmetoden) as a company setting, off by default (invoice method stays the default, decided 2026-12-01). Payables first; customer invoices follow the same rules (built 2026-12-27, `receivables-spec.md`).
**Depends on:** `docs/ap-credit-notes-spec.md` (credit notes, §7 here), `bank-match-bill-settlement-spec.md` (settlement on bank-match approval, §5 here), the existing `companies.accounting_method` column.
**Consumers:** `api/src/bills.js` (`createBill`, `postDraftBill`, settlement, void, write-off, `applyCredit`), `api/src/settlement.js`, `api/src/bank.js` (Tier 2), `api/src/period-close.js` (year-end step), `db/macros.sql` (`ap_control`), `api/src/pages/settings.js` (the setting), `api/src/pages/bill-edit.js`, `api/src/pages/payables-bills.js`, `reports/render.js` (Aging, AP Control), `api/src/agent-loop.js` (unchanged, see §8).

---

## 0. The rules (Sweden)

From Skatteverket and BFN (sources at the end):

1. **Who may use it.** Companies whose net turnover is normally at most SEK 3 million a year. VAT-exempt sales and exports count toward the limit. For VAT, Skatteverket decides whether the method may be used; a company that goes over the limit during a year contacts Skatteverket about switching to the invoice method.
2. **During the year,** a purchase or sale is booked when it is paid, at the payment date. VAT is reported in the period of the payment.
3. **At the end of the fiscal year,** unpaid supplier and customer invoices are booked anyway, as payables and receivables with their VAT, and that VAT goes into the last VAT period of the year.
4. **The next year,** paying such an invoice settles the payable booked at year end. It is not booked as a cost again.

## 1. What exists today

Verified in code, 2026-12-02:

- `companies.accounting_method VARCHAR DEFAULT 'accrual' NOT NULL` (`db/schema.sql:24`); set at setup (`setup.js:85`, `company.accounting_method || 'accrual'`); jurisdiction packs declare `default_accounting_method: "accrual"`.
- **Not exposed in Settings.** No page reads or edits it.
- **One behaviour depends on it:** bank matching skips Tier 2 (open-bill matching) when the method is `'cash'` (`bank.js`, `if (accountingMethod !== 'cash')`). Nothing else does: bills post to payables on approval in either method, so a "cash" company today gets invoice-method books plus weaker bank matching.

## 2. The setting

- Settings → Company gets **Accounting method**: *Invoice method (faktureringsmetoden)* or *Cash method (kontantmetoden)*. Default: invoice method. Stored in the existing `accounting_method` column (`'accrual'` / `'cash'`).
- Next to it, a one-line note on eligibility (turnover normally ≤ SEK 3 million; Skatteverket decides for VAT). freeBooks doesn't check turnover.
- **Changing it** is allowed only at a fiscal-year boundary: the change takes effect from the first day of a fiscal year with no posted bills or payments yet (§10.1). Switching mid-year would leave some documents booked one way and some the other within one year.

## 3. Bills under the cash method

A bill still goes through draft → approve, but **approving it books nothing**. It enters the supplier ledger (Bills list, Aging) as an open, unbooked bill. The journal entry is written when it is paid.

- **New status value:** none. The bill's status is `posted` (approved, in the ledger) as today. A new column `bills.booked_at` records when its cost was booked: `NULL` for an unbooked cash-method bill; the posting date for an invoice-method bill (set at approval); the fiscal-year-end date for a cash-method bill booked at year end (§6).
- **Approval** (`createBill` / `postDraftBill`) builds the journal lines exactly as today (same validation, VAT, reverse charge, WHT, centers, FX) but, in a cash company, **does not insert them**. It stores the built lines on the bill (`bills.cash_lines`, JSON) so the payment and the year-end step book exactly what approval validated. The `bill_lines` subledger rows are written as today.
- **Void** of an unbooked bill: no reversal needed (nothing was booked); the bill becomes `void`. Allowed while nothing is paid, as today.
- **Write-off** of an unbooked bill's remainder: the remainder is a part of the bill never paid, so under the cash method nothing is booked for it; the bill is marked settled (`method = 'write_off'`, no journal).
- **Duplicate check, payment details, OCR, credit-note links:** unchanged.

## 4. Paying a bill (cash method)

`payment.record` (New Payment) and bank-match settlement on approval (`applyBillSettlement` path) gain a cash-method branch for **unbooked** bills:

- The payment books the bill's cost in proportion to what is paid: share = paid ÷ bill total. Each stored line from `cash_lines` is booked at `share × amount` (expense lines DR, VAT lines DR with their VAT amounts, WHT lines CR, centers kept), against **CR bank** for the amount paid, dated the payment date. Rounding: the last payment that settles the bill books the remainder, so the shares add up to the bill exactly.
- **Foreign currency:** booked at the payment date's rate (the cost is what was paid). No FX gain/loss arises on an unbooked bill.
- **VAT** lands in the payment's VAT period with no special handling: the VAT return reads the journal.
- **Year-end-booked bills** (`booked_at` set by §6) are paid exactly as under the invoice method today: DR payables (tagged to the bill) / CR bank, FX gain/loss at the booking rate.
- **Voiding a payment** reverses its journal batch (as today) and restores `amount_paid`; for an unbooked bill that also un-books its share.

## 5. Bank matching (cash method)

Today Tier 2 is switched off for cash companies. Under this spec it is switched back on:

- Open bills (unbooked or year-end-booked) are candidates as for the invoice method, including OCR-first matching.
- For an **unbooked** bill, the proposed journal lines are the cost lines of §4 (expense + VAT, CR bank), tagged with the bill; approving the proposal settles the bill (same approve-time hook as `bank-match-bill-settlement-spec.md`).
- For a **year-end-booked** bill, the proposal is the invoice-method AP line, unchanged.

## 6. Year-end booking

A new step in year-end close (`period.close`, `api/src/period-close.js`), run before the closing entry for a cash-method company:

- For every bill that is approved, unbooked and still open at the fiscal-year-end date, book its **remaining** cost (the unpaid share of `cash_lines`) as an invoice-method entry dated the last day of the fiscal year: DR expense / DR VAT / CR payables, tagged with the bill. Set `booked_at` to that date and `booked_share` to the share booked.
- The entries land in the last VAT period of the year, as the rules require (§0.3).
- Reopening the year (if supported) reverses these entries and clears `booked_at`.
- From then on the bill behaves like an invoice-method bill with an opening balance: Aging and AP Control include it, and its payment settles payables (§4).
- A preview ("These N bills, total X, will be booked at year end") is shown in the close step before it runs.

## 7. Credit notes (cash method) — built 2026-12-02 (phase 2)

**Rule: applying credit is a settlement.** Changed from this spec's first draft ("applying to an unbooked bill books nothing; the bill's later payments book its cost net"), because re-basing every later payment's share whenever credit lands part-way through a bill's payments is fragile. Instead, when credit is applied (`bill.credit.apply`, auto-apply on post) each side books for the applied amount:

| Side | Not booked yet | Booked (year end) |
|---|---|---|
| Bill | its cost share (expense, VAT) as debits | DR payables, tagged to the bill |
| Credit note | its mirrored share as credits (expense, VAT negative) | CR payables, tagged to the credit note |

For matching lines the shares cancel (VAT nets to zero); over each document's life its bookings add up to its total exactly, so the overall cost is bill − credit, as the first draft intended. Unbooked sides use the application date's rate; an FX line balances any difference.

- Approving a credit note books nothing, like a bill (lines stored mirrored).
- A **refund** of an unbooked credit note books its share against the bank at the refund's rate (no AP line, no FX line).
- At **year end**, an open credit note is booked mirrored: its remaining share as credits, the open credit as a DR on payables (`bill.book_open`, which `period.close` checks for credit notes too).

## 8. What doesn't change

- The agent: extraction, drafts and Inbox approval are the same in both methods; approval simply books nothing in a cash company.
- Journal entries posted directly, bank lines matched to accounts (Tier 1/3/4), FX revaluation of bank accounts, VAT return generation, SIE export, statements: all read the journal and need no branch.

## 9. Reports

- **Aging:** lists all open bills in both methods (booked or not), so you still see what you owe.
- **AP Control:** compares payables in the GL with the bills that have been booked (`booked_at` not null). Unbooked cash-method bills are listed separately as "Not yet booked (cash method)" with their total, so the report stays OK during the year.
- **Balance sheet:** during the year a cash company shows no supplier payables (correct for the method); after year-end booking it shows them.

## 10. Decisions (2026-12-02)

1. **Switching method:** only from the first day of a fiscal year with nothing posted yet; no conversion step.
2. **Partial payments:** each payment books its proportional share of the bill's cost and VAT; the payment that settles the bill books the remainder.
3. **Accounts and centers on partial payments:** every share keeps each line's account, VAT code and cost/profit center.
4. **Year-end step:** a separate "Book open invoices" action with a preview; `period.close` refuses to close a cash-method company's year until it has run.

## 11. Phases

- **Phase 1:** setting (§2), bills and payments (§3–§4), bank matching (§5), year-end booking (§6), Aging and AP Control (§9). Tests: approve books nothing; full and partial payment book pro-rata cost and VAT in the payment period; foreign-currency payment at payment rate; void payment un-books; year-end books the open remainder in the last VAT period; next-year payment settles payables; AP Control OK through the year.
- **Phase 2:** credit notes under the cash method (§7), method switching beyond the fiscal-year boundary if wanted (§10.1), Receivables (same rules, when AR is built).

## Sources

- Skatteverket, När ska jag deklarera moms? (bokslutsmetoden, VAT when paid, unpaid invoices at year end): https://www.skatteverket.se/foretag/moms/deklareramoms/narskajagdeklareramoms.html
- Skatteverket, Bokföring, bokslut och deklaration (SKV 282, 2026): https://www.skatteverket.se/download/18.9567cda19bf6c0027216f6/1770379535285/bokforing-bokslut-och-deklaration-skv282utgava09.pdf
- FAR Online, omsättningsgräns för bokslutsmetoden (exports and exempt sales count toward the limit): https://www.faronline.se/nyheter/2022/april/fortydligande-om-omsattningsgrans-for-redovisning-enligt-bokslutsmetoden/
- BFN, BFNAR 2006:1 Grundläggande bokföring (kontantmetoden): https://www.bfn.se/wp-content/uploads/2020/06/bfnar06-1-grund.pdf
- Fortnox, Kontantmetoden eller faktureringsmetoden (open invoices booked at year end): https://www.fortnox.se/fortnox-foretagsguide/bokforing/kontantmetoden-eller-faktureringsmetoden-vad-ar-skillnaden
