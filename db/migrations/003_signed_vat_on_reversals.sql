-- 003 — reversal rows carry signed VAT and net amounts.
--
-- generateVatReturn (api/src/vat.js) sums vat_amount_home / net_amount_home
-- per VAT code, so those fields are signed by their effect on the VAT box.
-- reverseEntry (api/src/journal.js) used to copy them unchanged while
-- swapping debit/credit, so a voided bill or reversed entry ADDED its VAT a
-- second time instead of cancelling it (1,000 + 250 VAT, posted then voided,
-- returned 500 VAT). From 2026-12-01 reverseEntry negates them; this flips
-- the rows written before that, once.
--
-- Every row with source = 'reversal' was written by reverseEntry, and none
-- had been negated (checked on a production copy 2026-12-01: 18 reversal
-- rows with non-zero amounts, all in test company test23, none negative).
-- A no-op on a fresh database.
UPDATE journal_entries
SET vat_amount = -vat_amount,
    vat_amount_home = -vat_amount_home,
    net_amount = -net_amount,
    net_amount_home = -net_amount_home
WHERE source = 'reversal'
  AND (vat_amount <> 0 OR vat_amount_home <> 0 OR net_amount <> 0 OR net_amount_home <> 0);
