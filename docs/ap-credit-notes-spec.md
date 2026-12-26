# Supplier Credit Notes Spec (Payables)

**Date:** 2026-12-01 · **Status:** Phase 0 (§1) and Phase 1 built 2026-12-01: schema (migration `004_bill_credit_notes.js`), mirrored posting in `createBill`, `bill.credit.apply` + auto-apply on post, AP Control and Aging branches, Bills list / bill page / Inbox, agent extraction. Tests: `api/test/credit-notes.test.js`, `tests/bill-extraction.test.mjs` 13c, `tests/keys-regressions-ux.mjs` §14. Phase 2 (§6 refunds) built 2026-12-02: `bill.credit.refund` (DR bank / CR AP tagged to the credit note, FX difference at the refund rate, payment row direction 'in', method 'refund', undone with payment.void), bank matching of an incoming line equal to one credit note's open credit (home currency; corroboration picks among several), approve-time settlement, "Record refund" on the credit-note page. Cash method (§10.1) needs its own spec.
**Scope:** Record a supplier credit note (kreditfaktura), post it, and apply it against the bill or bills it reduces, so the bill's balance, Aging, AP Control and the VAT return are all right without a manual journal entry. Built so Receivables can reuse the same allocation engine for customer credit notes later (§9).
**Depends on:** §1 (VAT sign fix, a prerequisite found while writing this spec; built). `bank-match-bill-settlement-spec.md` (the `applyBillSettlement` helper and the `payments`-row settlement pattern, reused). Cash method as a company setting (§10.1).
**Consumers:** `api/src/bills.js` (`createBill`, `postDraftBill`, `voidBill`, `voidBillPayment`, `getAgingReport`, new `applyCredit`), `api/src/settlement.js` (`applyBillSettlement`), `api/src/journal.js` (`reverseEntry`), `api/src/vat.js` (`generateVatReturn`), `db/macros.sql` (`ap_control`), `db/schema.sql` (`bills`), `api/src/agent-loop.js` (bill extraction), `api/src/pages/bill-edit.js`, `api/src/pages/payables-bills.js`, `reports/render.js` (AP Aging), `api/src/action-catalog.js`.

---

## 0. The gap, verified

Read in code, not inferred:

1. **A bill must be positive.** `validateBill` rejects `amount <= 0` (`api/src/validation.js:135`). There is no document type other than a bill.
2. **The app already tells users to post a credit note that doesn't exist.** `voidBill` refuses a part-paid bill with "post a credit note (DR AP account / CR …)" (`api/src/bills.js:681`); the Payables list says the same (`payables-bills.js:685`, `:691`); the `bill.void` catalog entry repeats it (`action-catalog.js:217`).
3. **Today's workaround leaves the subledger wrong.** A manual journal entry DR AP / CR expense / CR VAT fixes the GL, but nothing ties it to the bill: `bills.amount_paid` is unchanged, so the bill stays open in the Bills list and Aging (both read `amount - amount_paid` on `status = 'posted'`, `bills.js` `getAgingReport`). AP Control's subledger side sums debits tagged with the bill's `bill_id` (`db/macros.sql` `ap_control`), so an untagged manual entry shows as a GL/subledger difference.
4. **Write-off is the only non-cash way to reduce a bill**, capped by the write-off threshold (`bills.js` `writeOffBill`). It's for rounding residue, not credits.

## 1. Prerequisite: reversals double their VAT in the VAT return (existing bug)

**Verified 2026-12-01 on a throwaway server:** a 1,000 SEK bill with SE25 VAT (250), posted then voided, gives a VAT return of **500 SEK** input VAT and 2,000 SEK net for SE25. It should be zero.

Cause, traced end to end:

- `generateVatReturn` sums `vat_amount_home` and `net_amount_home` per VAT code with no regard to debit/credit side (`api/src/vat.js:28-47`). The design assumes those amounts are **signed**: positive adds to the box, negative subtracts. The bank-match discount path already relies on this (`vat_adjust`, `journal.js:100-112`: "vat_amount may be negative so vat.js nets it").
- `reverseEntry` swaps `debit`/`credit` but copies `vat_amount`, `vat_amount_home`, `net_amount`, `net_amount_home` **unchanged** (`api/src/journal.js:731-758`). A reversal therefore adds the same VAT again instead of cancelling it.

Affected: every `journal.reverse` of an entry with VAT lines. That covers bill void (`voidBill` calls it), journal-entry reversal, and voiding a bank-match payment that carried a `vat_adjust` discount line. Any VAT return whose period contains such a reversal, or the original, is overstated.

**Built 2026-12-01:** `reverseEntry` negates the four fields; migration `db/migrations/003_signed_vat_on_reversals.sql` flipped existing reversal rows; `api/test/vat-reversal-sign.test.js` covers void and journal reversal. On the production copy, 18 reversal rows with amounts existed, all in test company `test23`; the real companies had none (and no VAT-coded lines at all), so no filed return was affected and step 3 below was not needed.

**Fix (must land before credit notes, which use the same convention):**

1. `reverseEntry`: negate `vat_amount`, `vat_amount_home`, `net_amount`, `net_amount_home` on reversal rows.
2. **Data repair for existing rows:** reversal rows already in the database carry positive amounts. Negate them where `source = 'reversal'` and the amount has the same sign as the line it reverses. **This touches the production database** (see the production-DB caution: verify on a copy first, with before/after VAT-return totals per period and a row count). Needs your go-ahead.
3. **Filed returns:** list the VAT periods whose return changes after the repair, so you can see whether any filed momsdeklaration needs correcting with Skatteverket. freeBooks doesn't own filed snapshots (the filing is the record), so this is a report, not an automatic change.
4. Regression test: post, void, VAT return = 0 for that code; reverse a journal entry with VAT, same.

**Related finding, fixed 2026-12-01:** journal-entry VAT lines carried `net_amount = 0` (`journal.js` `expandJournalVatLines`), while bill VAT lines carry the net. SE codes report net into a base box and VAT into a VAT box (SE25 → `05,10`, `db/jurisdictions/SE/vat_codes.json`), so anything posted as a journal entry (manual entries, bank-match and other journal proposals) reached the VAT box but not the base box. The VAT unification spec always meant journal VAT lines to mirror bills (the p2-4a-vat-unify spec §3); the 0 was an implementation slip. Now the standard VAT line, and the RC input line, carry the net. No data repair: the real companies had no VAT-coded entries. Journal proposals saved before the fix keep net 0 on their VAT lines until re-proposed (none with VAT existed in the real companies).

**The convention, stated once (applies everywhere after this):** on a line with a `vat_code`, `vat_amount*` and `net_amount*` are signed by their effect on the VAT box: positive increases it, negative decreases it. A reversal negates. A credit note's VAT lines are negative.

## 2. Model

A credit note is a **row in `bills` with a document type**, not a new table. Reasons: it lives on the same AP account, belongs to the same vendor, appears in the same lists and Aging, and every existing path that settles, voids and reconciles bills keys on `bills.bill_id`. A separate table would duplicate all of that.

New columns on `bills`:

| Column | Type | Meaning |
|---|---|---|
| `doc_type` | `VARCHAR NOT NULL DEFAULT 'bill'` | `'bill'` or `'credit_note'` |
| `credits_bill_id` | `VARCHAR NULL` | The bill this credit note corrects, when known. Informational and the default allocation target; it does not restrict allocation. |

Existing columns keep their meaning, with amounts stored **positive** on credit notes (the same as bills):

- `amount` / `amount_home`: the credited total (gross, including VAT), positive.
- `amount_paid`: on a credit note, the amount **allocated** so far (to bills, or refunded, §6). Open credit = `amount - amount_paid`, as for bills.
- `status`: `draft` → `posted` → (allocations move `amount_paid`) → `void`. Same status set as bills; no new statuses. (Bills stopped tracking `paid` vs `posted` as a distinction on 2026-09-15; `amount_paid` carries it.)

Sign appears only where it must: the journal lines (§3), and display and totals in lists, Aging and AP Control, where a credit note's open balance counts as negative (§5).

Migration: `ALTER TABLE bills ADD COLUMN IF NOT EXISTS doc_type VARCHAR DEFAULT 'bill'` plus a backfill `UPDATE … SET doc_type = 'bill' WHERE doc_type IS NULL`, then `credits_bill_id`. Additive; existing rows become bills. Verify on a copy of the production file first (row counts before/after).

## 3. Posting

`createBill` builds the journal for a bill as: one DR per expense line (net), grouped VAT lines per code (DR input VAT; RC as a DR input / CR output pair), WHT credit lines, and one CR to AP for the total (`bills.js:172` onward). A credit note posts **the mirror**, through the same function with a `doc_type` switch, not a copy of it:

| Line | Bill | Credit note |
|---|---|---|
| Expense, per line | DR net | **CR** net |
| Input VAT, per standard code | DR VAT, `vat_amount` +VAT | **CR** VAT, `vat_amount` **−VAT**, `net_amount` −net |
| Reverse charge, per RC code | DR input / CR output, both +VAT | **CR** input / **DR** output, both **−VAT** |
| WHT payable, per code | CR WHT | **DR** WHT |
| AP | CR total | **DR** total, `bill_id` = the credit note's own id |

Everything else is shared: validation (positive line amounts, accounts, period lock, covering period), VAT code lookup, supplier-stated VAT override and tolerance warning, cost and profit centers, FX resolution, AP journal reference (`AP/2026/…`), the `bill_lines` subledger rows, attachments.

**Currency and rate.** A credit note has its own date and its own rate (resolved like a bill's). When it is allocated to a bill booked at a different rate, the difference is a realised FX gain/loss, booked at allocation time with the same `buildAllocationLines` booking-rate method settlement uses (`settlement.js:91`). Allocation requires the same currency and the same AP account on both documents (§4).

**`bill.draft.post` and agent drafts** work unchanged: a draft credit note is approved and posted exactly like a draft bill (`w` "Approve & post" on the bill page, `y` in Inbox and the Bills list).

## 4. Allocation (applying a credit to bills)

New action **`bill.credit.apply`** `{ creditNoteId, allocations: [{ billId, amount }] }` (role `data_entry`, mutating, idempotent). Amounts in the documents' shared currency.

Rules:

- The credit note is `posted`; each target is a `posted` bill (`doc_type = 'bill'`) with an open balance.
- Same partner (`partner_id`, or `partner_name` when ids are null), same currency, same `ap_account` as the credit note.
- Each allocation ≤ the bill's open balance; the total ≤ the credit note's open credit.
- Atomic: all allocations or none.

What it writes, per allocation, as **one journal batch** for the whole call:

- DR AP, `bill_id` = target bill, amount at the bill's booking rate.
- CR AP, `bill_id` = the credit note, amount at the credit note's booking rate.
- An FX gain/loss line for the difference, when the two booking rates differ (same account and rules as settlement).

The AP lines net to zero in the GL (or to the FX difference). What they do is move the subledger tags, so AP Control's per-document view stays traceable through journal lines, the same as payments.

Then `applyBillSettlement` per document, all sharing the batch's `batch_id`:

- Target bill: `amount_paid += allocation`; `payments` row with `method = 'credit_note'`, `reference` = the credit note's `vendor_ref`.
- Credit note: `amount_paid += allocation`; `payments` row with `method = 'credit_note'`, `reference` = the bill's `vendor_ref`.

**Undo:** voiding an allocation uses the existing payment-void path unchanged. `voidBillPayment` already treats a `batch_id` shared by several `payments` rows as one multi-document settlement: it reverses the batch with `journal.reverse` and restores `amount_paid` on every sibling (`bills.js:1120` onward). Both the bill and the credit note are rows in `bills`, so both are restored.

**Auto-apply on post.** When a credit note with `credits_bill_id` is posted and that bill is open, apply `min(open credit, bill balance)` to it in the same operation. Anything left stays as open credit. This covers the common case (the supplier credits one invoice) with no second step.

## 5. Where credit notes show up

- **Bills list and bill page, `x` on a posted bill asks "Void or Credit?"** (decided 2026-12-01). Void: the entry was wrong; cancels the whole bill (only while nothing is paid). Credit: the supplier sent a credit note; opens a new credit note pre-filled from the bill (below). On a paid or part-paid bill, `x` offers Credit only. The dialog names the difference in one line each.
- **Bills list:** credit notes are rows with a "Credit note" badge; Amount and Balance display negative. The status filter includes them. Enter opens the credit note page. `x` on a posted credit note with nothing allocated voids it; with allocations, it says to void the allocations first (same rule as part-paid bills). **`P` on a credit note with open credit applies it** (decided 2026-12-01): `P` settles a balance on a bill, and using up credit is the same idea.
- **Bill page:** the same page with a document-type field (Bill / Credit note) on new documents, and a "Original bill" picker (open bills of that vendor). On a posted bill, **Credit** (from `x`, above, or a "Credit this bill" button) opens a new credit note pre-filled with the bill's vendor, currency, AP account, lines and `credits_bill_id`; you edit the lines down to what's credited. On a posted credit note with open credit, **Apply credit** (`P`, or a button) picks bills and amounts (§4).
- **Aging:** a credit note's open credit appears under its vendor as a negative amount in the bucket of its own date. A vendor's total nets bills and credits. Fully allocated credit notes drop out, like paid bills.
- **AP Control:** the subledger side becomes, per document, bill: `amount_home − Σ AP debits tagged to it`; credit note: `−(amount_home − Σ AP credits tagged to it)`. The macro gains a `doc_type` branch; the GL side is unchanged. Bills/Posted/Paid drill-through counts include credit notes, labelled.
- **Bank → Payments:** allocations appear as `credit_note` rows (method column), like write-offs, voidable from there.
- **VAT return:** correct by the §1 convention, with no special case: credit-note VAT lines carry negative amounts and reduce their box.

**On the form (2026-12-26):** a new document's heading is the choice (New Bill ▾ / New Credit Note). A credit note's amounts and VAT are typed and shown in Credit, as they are booked; it has no Due field (`due_date` = its date) but a **Original bill** field with the supplier's open bills (`credits_bill_id`, applied on post). Choosing one copies its lines when none are typed.

## 6. Refunds (phase 2, built 2026-12-02)

A supplier sometimes refunds open credit in cash instead of offsetting it. Record it as an **incoming payment against the credit note**: DR bank / CR AP (`bill_id` = credit note), `applyBillSettlement` with `direction = 'in'`, `method = 'manual'` or `'bank_match'`. New Payment gains a direction for this; bank matching (Tier 2) gains open credits as candidates for incoming lines from that vendor. Not in phase 1; until then a refund is a manual journal entry and the credit stays open.

## 7. Agent (bill extraction)

The extraction prompt already returns structured bill data (`agent-loop.js`). Phase 1 adds:

- `doc_type`: the model marks a document as a credit note when it says so (Kreditfaktura, Credit note, Gutschrift) or its total is negative. Amounts are returned positive with `doc_type = 'credit_note'`.
- `credits_invoice_number`: the invoice number the credit note refers to, when printed. Resolved to `credits_bill_id` by vendor + `vendor_ref`; unresolved stays null (the human picks in Inbox).
- The draft lands in Inbox as a credit-note proposal (badge, negative display), approved with `y` like a bill. Approval posts and auto-applies (§4).
- Duplicate check (`_checkDuplicate`, `agent-loop.js:1039`) includes `doc_type` in its key, so a credit note with the same number and total as an invoice isn't taken for a duplicate.

## 8. Validation and guard rails

- Line amounts on a credit note are positive (the type carries the sign). A negative line on either document type is rejected.
- A credit note can't be allocated to another credit note, or to a void or draft bill.
- `bill.void` on a credit note: refused while any allocation is live (`amount_paid > 0`), as for bills.
- `bill.write_off` applies to bills only.
- Period lock applies to the credit note's date (posting) and to the allocation date (allocation journal), separately.
- Over-crediting: allocation is capped by the bill's open balance; a credit note larger than the bill leaves open credit, never a negative bill balance.

## 9. Receivables reuse

Customer credit notes are the same model with the sides flipped: `doc_type` on the invoice document, `credits_invoice_id`, revenue CR → DR, output VAT with negative amounts, AR instead of AP, `payments.direction = 'in'` / `invoice_id`. The allocation step (§4: one journal batch moving open-item tags, plus `applyBillSettlement` per document sharing a `batch_id`) should be written over "open item" (document id, AR/AP account, booking rate) rather than over `bills` specifically, so Receivables calls the same function. The `payments` table already has `direction` and `invoice_id` for this.

What doesn't mirror: a customer credit note is a document you issue, so it takes a number in your invoice series and must meet invoice content rules. That belongs to the Receivables spec.

## 10. Decisions (2026-12-01)

1. **Cash method (kontantmetoden) is supported as a company setting, off by default.** Invoice method stays the default. With it on, a supplier invoice or credit note is booked when paid or offset, and open items are booked at year end. Its own spec (it affects bills, payments, the VAT return and year-end close); credit notes follow whichever method the company uses, so §3's posting date depends on that setting once it exists.
2. **Keys:** `x` on a posted bill asks Void or Credit (Credit only when paid or part-paid); `P` on a credit note applies open credit (§5).
3. **Rate:** a credit note is booked at its own date's rate; the difference against the bill's rate is a realised exchange difference on allocation, the same as a foreign bill's payment. Standard treatment (each document at its own date's rate); no per-company choice.
4. **§1 data repair:** approved and done (only test data was affected).

## 11. Phases

- **Phase 0:** §1 VAT sign fix + data repair + test. Ships alone, first.
- **Phase 1:** schema (§2), posting (§3), allocation and auto-apply (§4), lists/Aging/AP Control/bill page (§5), agent extraction (§7), guard rails (§8). Tests: post a credit note with and without VAT and RC; VAT return reduces; auto-apply closes the bill; partial credit leaves open credit; allocation void restores both; AP Control OK; FX difference on allocation.
- **Phase 2:** refunds (§6), bank matching of refunds.
