'use strict';
/**
 * freeBooks — Report HTTP routes (thin router)
 *
 * Page modules live in ./pages/*.js
 * This file handles API routes and wires everything together.
 */

const { te } = require('./i18n');   // #333: messages in the reader's language
const path = require('path');
const { getDb } = require('./db');
const { packIntegration } = require('./jurisdiction-packs');
const { renderReport, renderComparative, generatePeriods, generateYoYPeriods, generateFiscalPeriods } = require(
  path.resolve(__dirname, '../../reports/render.js')
);

// Page modules
const { handleIndex } = require('./pages/index-page');
const { handleSettingsPage } = require('./pages/settings');
const { handleJournalVoucherPage } = require('./pages/journal-voucher');
const { handleInboxPage } = require('./pages/inbox');
const { handleBillPage } = require('./pages/bill-edit');
const { handlePaymentNewPage } = require('./pages/payment-new');
const { handlePartnerPage } = require('./pages/partner-edit');
const { handleStartPage } = require('./pages/start');
const { handlePayablesPage, handleBillsPage } = require('./pages/payables');
const { handleBankPage } = require('./pages/bank');
const { handleChatPage } = require('./pages/chat');
const { handleAccountingPage } = require('./pages/accounting');
const { handleExchangeRatesPage } = require('./pages/exchange-rates');
const { handleNewCompanyPage } = require('./pages/new-company');
const { handleAdminQuery } = require('./pages/admin');
const { makeQuery } = require('./pages/common');
const { handleStatementsHubPage, handleJournalHubPage } = require('./pages/reports-hub');
const { handleCalendarPage } = require('./pages/calendar');
const { handleDocumentsPage } = require('./pages/documents');
const { handleSruInk2, handleSruInfo } = require('./filings');
const { handleSearch } = require('./search');

/**
 * Year over year: the company's own fiscal years up to the one shown, at most
 * five, with their names and dates (one may be shorter or longer than a year).
 * Dates that aren't one of its years: the same dates in the years before.
 */
async function yearColumns(company, start, end) {
  const { loadPeriods, isFiscalYear } = require('./year-end');
  const all = await loadPeriods(company);
  const [co] = await makeQuery()(`SELECT CAST(fy_end AS VARCHAR) AS fy_end FROM v_companies_latest WHERE company_id = ?`, [company]);
  const years = all.filter((p) => isFiscalYear(p, all, (co && co.fy_end) || p.end_date)), at = years.findIndex((p) => p.start_date === start && p.end_date === end);
  return at < 0 ? generateYoYPeriods(start, end) : years.slice(Math.max(0, at - 4), at + 1).map((p) => ({ start: p.start_date, end: p.end_date, label: p.period_name }));
}

// ── Route: GET /api/:company/report ──────────────────────────────────────────
async function handleReport(req, res) {
  const { company } = req.params;
  const { type, start, end, format, step, account } = req.query;
  // Balance Sheet / P&L: every account of the chart, zero ones included (2026-12-10)
  const allAccounts = req.query.all === '1';

  if (!type)  return res.status(400).json({ error: 'Missing ?type=' });
  if (!start && !['ap-aging', 'ap-control', 'ar-aging', 'ar-control'].includes(type)) return res.status(400).json({ error: 'Missing ?start=' });
  if (!end)   return res.status(400).json({ error: 'Missing ?end=' });

  const query = makeQuery();

  try {
    let result;
    if (type === 'pl-centers' && !(await require('./centers').centersEnabled(company))) {
      return res.status(400).json({ error: te('Turn on cost and profit centers in Settings → Bookkeeping first.').message });
    }

    if (step === 'fy') {
      const fyPeriods = await generateFiscalPeriods(query, company);
      if (!fyPeriods.length) return res.status(400).json({ error: 'No fiscal periods defined for this company' });
      result = await renderComparative(query, company, type, fyPeriods, { allAccounts });
    } else if (step === 'mom') {
      const periods = generatePeriods(start, end, 'month');
      result = await renderComparative(query, company, type, periods, { allAccounts });
    } else if (step === 'yoy') {
      const periods = await yearColumns(company, start, end);
      if (!periods) return res.status(400).json({ error: 'YoY comparison requires a period of exactly 1 year.' });
      result = await renderComparative(query, company, type, periods, { allAccounts });
    } else {
      // type=ar (the frozen K2 annual-report viewer) was removed 2026-12-07:
      // Gredor produces the Swedish annual report from the SIE 4 export
      // (docs/jurisdiction-pack.md, 2026-07-30), nothing linked to the viewer,
      // and it misplaced accounts without a subtype (example_se's 2025 income
      // statement showed 40.00 for a −500.00 result).
      if (type === 'sie') {
        // SIE is a Swedish statutory format — gated on the jurisdiction pack's
        // integrations.sie.export declaration (hidden in the UI as well).
        const jurRows = await query(
          `SELECT jurisdiction FROM companies WHERE company_id = ? ORDER BY created_at DESC LIMIT 1`, [company]);
        const jur = jurRows.length ? jurRows[0].jurisdiction : null;
        const sieInteg = packIntegration(jur, 'sie');
        if (!sieInteg || !sieInteg.export) {
          return res.status(400).json({ error: `SIE export not available for jurisdiction ${jur || 'unknown'}` });
        }
        const { renderSie } = require('./sie-export');
        const sie = await renderSie(query, company, start, end);
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', require('./file-safety').disposition('attachment', sie.filename));
        return res.send(sie.buffer);
      } else if (type === 'vat-return') {
        // VAT return (Momsdeklaration) — the artifact view linked from the
        // Periods page filing entries (IA-spec §5.10). Renders the same boxes
        // the report.refresh_vat_return action computes.
        const { generateVatReturn } = require('./vat');
        const data = await generateVatReturn({ companyId: company, body: { periodFrom: start, periodTo: end } });
        // One row per box (receivables-spec §2): the box total, with the codes
        // that make it up. Payable = sales VAT − purchase VAT.
        const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const fmt = (n) => Number(n || 0).toFixed(2);
        const roleLabel = (it) => (it.direction === 'sales' ? 'Sales ' : 'Purchases ') + (it.role === 'vat' ? 'VAT' : 'net');
        const body = data.boxes.length
          ? data.boxes.map((b) => `<tr style="font-weight:600"><td>${esc(b.box)}</td><td colspan="2"></td><td style="text-align:right">${fmt(b.amount)}</td></tr>`
              + b.items.map((it) => `<tr style="color:#555"><td></td><td>${esc(it.imported ? 'Imported · account ' + it.account : it.vatCode + ' · ' + (it.description || ''))}</td><td>${esc(roleLabel(it))}</td><td style="text-align:right">${fmt(it.amount)}</td></tr>`).join('')).join('')
            + `<tr style="font-weight:700;border-top:2px solid #1a1a1a"><td colspan="3">VAT to pay (− to get back): sales VAT ${fmt(data.outputVat)} − purchase VAT ${fmt(data.inputVat)}</td><td style="text-align:right">${fmt(data.payable)}</td></tr>`
          : '<tr><td colspan="4" style="color:#888">No VAT in this interval.</td></tr>';
        const csvRows = [];
        for (const b of data.boxes) for (const it of b.items) csvRows.push(`${b.box},${it.imported ? 'imported ' + it.account : it.vatCode},"${String(it.description || '').replace(/"/g, '""')}",${it.direction},${it.role},${it.amount.toFixed(2)}`);
        result = {
          html: `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>VAT Return ${esc(start)} → ${esc(end)}</title>
<style>body{font-family:system-ui,sans-serif;margin:32px;color:#1a1a1a}h1{font-size:14pt}p.meta{color:#555;font-size:10pt}table{border-collapse:collapse;font-size:10pt;margin-top:16px}th{text-align:left;font-size:9pt;text-transform:uppercase;color:#555;border-bottom:1px solid #ccc;padding:6px 8px}td{padding:5px 8px;border-bottom:1px solid #f0f0f0}</style>
<script src="/public/fb-core.js"></script>
</head><body><h1>VAT Return (Momsdeklaration)</h1><p class="meta">Period <time datetime="${esc(start)}">${esc(start)}</time> – <time datetime="${esc(end)}">${esc(end)}</time> · computed live from the journal</p>
${data.imported.warnings.map((w) => `<p class="meta">${esc(w)}</p>`).join('')}
<table><thead><tr><th>Box</th><th>Code</th><th>Part</th><th style="text-align:right">Amount</th></tr></thead><tbody>${body}</tbody></table></body></html>`,
          csv: 'box,vat_code,description,direction,role,amount\n' + csvRows.join('\n'),
          filename: `vat-return_${company}_${start}_${end}`,
        };
      } else {
        result = await renderReport(query, company, type, start, end, { account, allAccounts, by: req.query.by, center: req.query.center });
      }
    }

    const isCsv = format === 'csv';

    if (isCsv) {
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', require('./file-safety').disposition('attachment', `${result.filename}.csv`));
      return res.send(result.csv);
    }

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(result.html);
  } catch (err) {
    console.error('Report error:', err);
    res.status(500).json({ error: err.message || 'Report generation failed' });
  }
}

// ── Route: GET /api/:company/periods ─────────────────────────────────────────
async function handlePeriods(req, res) {
  const { company } = req.params;
  const query = makeQuery();
  try {
    const rows = await query(
      `SELECT period_name, period_name AS period_id, start_date, end_date, locked
       FROM periods WHERE company_id = ?
       ORDER BY start_date DESC`,
      [company]
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// ── Route: GET /api/:company/accounts ────────────────────────────────────────
async function handleAccounts(req, res) {
  const { company } = req.params;
  const query = makeQuery();
  try {
    const rows = await query(
      `SELECT account_code, account_name, account_type, account_subtype,
              cf_category, is_active, default_role, effective_from
       FROM accounts WHERE company_id = ?
       ORDER BY account_code`,
      [company]
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// ── Route: GET /api/:company/vat-codes ───────────────────────────────────────
async function handleVatCodes(req, res) {
  const { company } = req.params;
  const q = makeQuery();
  try {
    const rows = await q(`SELECT * FROM vat_codes WHERE company_id = ? ORDER BY vat_code`, [company]);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// ── Route: GET /api/:company/wht-codes ───────────────────────────────────────
async function handleWhtCodes(req, res) {
  const { company } = req.params;
  const q = makeQuery();
  try {
    const rows = await q(`SELECT * FROM wht_codes WHERE company_id = ? ORDER BY wht_code`, [company]);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// ── Action handler for report.* actions ──────────────────────────────────────
// No report.* actions exist today — report.refresh_vat_return was removed
// (issue #272): it called a vat.js switch case that was never implemented
// (permanent crash), was unreachable from any UI once the `:` command
// palette was deleted (2026-09-03), and its "recompute + store" premise is
// out of scope per the Documents-page snapshot principle (the app provides
// live data; the user owns filing/snapshotting outside the app). The VAT
// return report itself is unaffected — it's served live by the GET
// /api/:company/report?type=vat-return route below, unchanged.
function handleReports(ctx, action) {
  throw Object.assign(te('Unknown report action: {action}', { action }), { code: 'UNKNOWN_ACTION' });
}

// ── Mount on Express app ──────────────────────────────────────────────────────
function mountReportRoutes(app) {
  // The company in an address: page scripts build links from it, so one no
  // company can have is refused before any page is made (html.js).
  app.param('company', (req, res, next, id) => {
    if (require('./html').BAD_COMPANY_ID.test(id)) return res.status(404).type('text').send('No such company.');
    // The menu shows Receivables only where it is turned on (invoicing.js).
    if (req.path.startsWith('/api/')) return next();
    require('./invoicing').refreshSwitch(id).then(() => next(), next);
  });
  app.get('/', handleIndex);
  app.get('/setup/new-company', handleNewCompanyPage);
  app.get('/api/:company/report', handleReport);
  app.get('/api/:company/reports/registry', async function(req, res) {
    const { availableReports } = require('./report-registry');
    const { getRelevanceFlags } = require('./pages/common');
    res.json(availableReports(await getRelevanceFlags(req.params.company)).map(r => ({ id: r.id, label: r.label })));
  });
  // v7: returns the period_id of the most recent posted transaction.
  // Never returns a future-dated period (start_date must be <= today).
  app.get('/api/:company/reports/default-period', async function(req, res) {
    const { company } = req.params;
    const query = makeQuery();
    try {
      // Find the latest journal entry date, then the period containing it.
      const today = require('./dates').today();
      const latest = await query(
        `SELECT p.period_name AS period_id, p.start_date, p.end_date
         FROM periods p
         WHERE p.company_id = ?
           AND p.start_date <= ?
           AND EXISTS (
             SELECT 1 FROM journal_entries je
             WHERE je.company_id = p.company_id
               AND je.date >= p.start_date
               AND je.date <= p.end_date
           )
         ORDER BY p.start_date DESC
         LIMIT 1`,
        [company, today]
      );
      if (latest.length) res.json({ period_id: latest[0].period_id, start_date: latest[0].start_date, end_date: latest[0].end_date });
      else res.json({ period_id: null });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.get('/api/:company/periods', handlePeriods);
  app.get('/api/:company/accounts', handleAccounts);
  app.get('/api/:company/vat-codes', handleVatCodes);
  app.get('/api/:company/wht-codes', handleWhtCodes);
  // SRU (Skatteverket INK2) export — blanketter.sru + INFO.SRU.
  app.get('/api/:company/sru/ink2', handleSruInk2);
  app.get('/api/:company/sru/info', handleSruInfo);
  // The VAT return as a file for the tax agency's website.
  app.get('/api/:company/vat/file', require('./vat-file').handleVatFile);
  app.get('/api/:company/sales-list/file', require('./sales-list').handleSalesList);
  // Global search — command-bar `/` mode (command-bar-ux-spec.md §4).
  app.get('/api/:company/search', handleSearch);
  // Unified topbar download icon (ia-restructure-3-spec.md §6.3) needs to
  // know, on every page (not just Journal/Statements), whether SIE export is
  // available for this company's jurisdiction — reuses the same check the
  // Journal hub already made server-side, exposed as a tiny endpoint since
  // the topbar itself is built synchronously (navBar()) on every page and
  // isn't worth making async everywhere just for this one flag.
  // The ledger exports the company's jurisdiction pack offers (2026-12-10;
  // replaces /sie-status — the format, label and tooltip are the pack's, so
  // the top bar names no format itself).
  app.get('/api/:company/ledger-exports', async function (req, res) {
    try {
      const { query: q } = require('./db');
      const co = await q(`SELECT jurisdiction FROM v_companies_latest WHERE company_id = @cid LIMIT 1`, { cid: req.params.company });
      res.json({ exports: require('./jurisdiction-packs').ledgerExportsFor(co.length ? co[0].jurisdiction : null) });
    } catch (err) {
      res.json({ exports: [] });
    }
  });
  // 2026-08-03: Dashboard dropped; Inbox is now the root route (/:company).
  // Old /:company/inbox bookmarks 302-redirect to the root.
  app.get('/:company/inbox', function(req, res) { res.redirect(302, '/' + req.params.company); });
  // ── 2026-08-27 IA restructure 2 / 2026-08-30 IA restructure 3: clean cutover, no compatibility redirects ──
  app.get('/:company/journal/voucher', handleJournalVoucherPage);
  // bill-edit/bill-detail merge (2026-09-06, Stages 0-4): /bill/edit is
  // retired — /bill/new creates, /bill/:id both edits (draft) and views
  // (posted/partial/paid/void, read-only + journal trail + void), decided
  // by handleBillPage itself from the loaded bill's status. bill-detail.js
  // is deleted; its old nav model (flat moveBillNav) is fully superseded by
  // FB.form's zone system, which bill-edit.js already ran on.
  app.get('/:company/bill/new', handleBillPage);
  app.get('/:company/payment/new', handlePaymentNewPage);
  // Partner page (2026-12-08): the full form the Vendors (and later
  // Customers) list opens; /partner/new creates.
  // "Get your books in" (#327): SIE import or opening balances.
  app.get('/:company/start', handleStartPage);
  app.get('/:company/partner/new', handlePartnerPage);
  app.get('/:company/partner/:id', handlePartnerPage);
  app.get('/:company/bill/:id', handleBillPage);
  // Payables (was Bills) — re-expanded to Bills · Vendors · Aging · Control
  app.get('/:company/payables', handlePayablesPage);
  app.get('/:company/receivables', require('./pages/receivables').handleReceivablesPage);
  app.get('/:company/invoice/new', require('./pages/invoice-edit').handleInvoicePage);
  app.get('/:company/invoice/:id/print', require('./pages/invoice-print').handleInvoicePrintPage);
  app.get('/:company/invoice/:id', require('./pages/invoice-edit').handleInvoicePage);
  // /bank/reconcile + /bank/import routes REMOVED 2026-07-31 (agent-first UI
  // doctrine, roadmap §0q): both were 301 stubs; import is the Bank ?tab=import tab.
  // 2026-08-09 (issue #137): Bank page dissolved — pages/bank.js + pages/bank-import.js
  // deleted. api/src/bank.js server handlers kept for the agent feed-watcher +
  // reconcile actions. The old /:company/bank redirect stub (→ /books, itself
  // never built into a report) and its only live referrer — the unrouted dead
  // Dashboard page (pages/company.js, orphaned since Dashboard was dropped
  // 2026-08-03) — are deleted outright, not repointed: no reachable code links
  // to /bank today. (the ia-restructure-3 spec §2.2)
  // Bank revived (two-way-payments-prep): Payments + Reconciliation tabs — a
  // different scope than the old page (no import wizard; imports stay
  // agent/Inbox-only, per the note above). New pages/bank.js, no relation to
  // the deleted pages/bank.js this comment describes.
  app.get('/:company/bank', handleBankPage);
  app.get('/:company/chat', handleChatPage);
  // Opening Balances feature removed 2026-08-18 (owner): users post opening
  // balances via a simple journal voucher instead. Old URL redirects.
  app.get('/:company/opening-balances', function(req, res) {
    res.redirect(302, '/' + req.params.company + '/journal/voucher');
  });
  // 2026-08-27 IA restructure 2: Settings slimmed — Company · Access · Extensions.
  // Old redirect handlers for ?tab=periods and ?tab={coa,vat,journals,fxrates} deleted
  // (those routes no longer exist — clean cutover, §2.3).
  app.get('/:company/settings', handleSettingsPage);
  // 2026-08-27 IA restructure 2 routes; Books renamed Journal 2026-08-30 (IA
  // restructure 3, §2.1 — this replaces the old /:company/journal redirect
  // stub that pointed at /books?t=voucher-register; that stub is deleted, not
  // left alongside this handler).
  app.get('/:company/statements', handleStatementsHubPage);
  app.get('/:company/journal', handleJournalHubPage);
  app.get('/:company/calendar', handleCalendarPage);
  app.get('/:company/tax-return', require('./pages/tax-return').handleTaxReturnPage);
  app.get('/:company/documents', handleDocumentsPage);
  app.get('/:company/accounting', handleAccountingPage);
  app.get('/:company/exchange-rates', handleExchangeRatesPage);
  // 2026-08-27 IA restructure 2 / 2026-08-30 IA restructure 3: old routes
  // deleted (no redirects, §2.3): /:company/bills, /:company/master-data,
  // /:company/admin, /:company/periods, /:company/reports, /:company/books.
  // /:company/bank was in this list too — revived above (two-way-payments-prep).
  app.get('/:company', handleInboxPage);
  app.post('/api/admin/query', (req, res, next) => { req.body = req.body || {}; next(); }, handleAdminQuery);
}

module.exports = { handleReports, mountReportRoutes };
