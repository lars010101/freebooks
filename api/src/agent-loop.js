'use strict';
/**
 * In-process agent orchestration loop (Phase B9).
 *
 * Ported from scripts/freebooks-agent-loop.js (B7). Runs inside the Express
 * server process, calls action handlers directly via the injected
 * dispatchAction function — no HTTP, no tokens, no external process.
 *
 * Multi-company: iterates all companies with agent_enabled = 'true'.
 * Sequential — one company at a time per poll tick.
 *
 * Config is read from the settings table (per-company):
 *   agent_enabled, agent_poll_interval_ms, agent_inbox_path,
 *   llm_endpoint_url, llm_api_key, llm_model, llm_temperature
 *
 * Cursor (agent_last_seq) is persisted to the settings table per-company.
 *
 * Started at boot if any company has agent_enabled = 'true'.
 * The dispatchAction function is injected by index.js to avoid circular deps.
 */

const { te } = require('./i18n');   // #333: messages in the reader's language
const { query, exec } = require('./db');
const path = require('path');
const fs = require('fs');
const { normalizeDescription, detectMappingConflicts, findFuzzyMatch, trigramSimilarity } = require('./mapping-utils');

// ── State ───────────────────────────────────────────────────────────────────

let _dispatchAction = null; // injected by index.js
let _fetchAttachmentFn = null; // injected by index.js
let _timer = null;
let _shuttingDown = false;
let _companyCursors = {}; // companyId → last event_seq (in-memory cache)

const DEFAULT_POLL_INTERVAL_MS = 30000;
const TIER4_SIZE_CAP = 18;

function ts() { return new Date().toISOString(); }
function log(...args) { console.log(`[${ts()}] [agent-loop]`, ...args); }
function warn(...args) { console.warn(`[${ts()}] [agent-loop] WARN`, ...args); }
function err(...args) { console.error(`[${ts()}] [agent-loop] ERROR`, ...args); }

// ── Settings helpers ────────────────────────────────────────────────────────


// ── Prompt caching (#140) ────────────────────────────────────────────────────
// The system prompt (chart of accounts, VAT codes, vendors) is the same for
// every document of a company; the document itself comes after it. OpenAI
// and DeepSeek cache such a repeated opening on their own, and Ollama keeps it
// loaded. Anthropic models (and Gemini through OpenRouter) only cache what the
// request marks: an ephemeral cache_control breakpoint on the system text.
// Below the provider's minimum length (about 1024 tokens) the mark is ignored.
const CACHE_MARKED = /^(anthropic\/|claude|google\/gemini)/i;
function systemMessage(model, text) {
  if (!CACHE_MARKED.test(String(model || ''))) return { role: 'system', content: text };
  return { role: 'system', content: [{ type: 'text', text, cache_control: { type: 'ephemeral' } }] };
}

async function getCompanySettings(companyId) {
  const rows = await query(
    `SELECT key, value FROM settings WHERE company_id = @cid`, { cid: companyId }
  );
  const s = {};
  for (const r of rows) s[r.key] = r.value;
  return s;
}

async function getEnabledCompanies() {
  // v_companies_latest, not the raw table — companies is append-versioned
  // (a settings edit inserts a fresh row rather than updating in place):
  // joining the raw table would both run the agent loop twice for a
  // company that's ever had its settings edited AND risk reading a stale
  // c.company_name off whichever historical row the join happens to pick.
  return query(
    `SELECT c.company_id, c.company_name
     FROM v_companies_latest c
     JOIN settings s ON s.company_id = c.company_id
     WHERE s.key = 'agent_enabled' AND s.value = 'true'`
  );
}

async function getAgentAccount(companyId) {
  const s = await getCompanySettings(companyId);
  if (s.agent_pipeline_email) {
    const [row] = await query(
      `SELECT 1 FROM user_permissions
       WHERE (company_id = @cid OR company_id = '*') AND role = 'agent' AND email = @email LIMIT 1`,
      { cid: companyId, email: s.agent_pipeline_email }
    );
    if (row) return s.agent_pipeline_email;
    warn(`company ${companyId}: configured agent_pipeline_email (${s.agent_pipeline_email}) no longer has the agent role`);
    return null; // fail closed, don't fall back to guessing among the rest
  }
  // Not configured: the common zero-setup case is exactly one agent-role account —
  // keep that working with no config needed. 0 or 2+ candidates without an explicit
  // choice is refused rather than guessed at.
  const candidates = await query(
    `SELECT DISTINCT email FROM user_permissions
     WHERE (company_id = @cid OR company_id = '*') AND role = 'agent'`, { cid: companyId }
  );
  if (candidates.length === 1) return candidates[0].email;
  if (candidates.length > 1) warn(`company ${companyId}: ${candidates.length} agent-role accounts and no agent_pipeline_email configured — choose one on Settings → Access (A)`);
  return null;
}

async function loadCursor(companyId) {
  if (_companyCursors[companyId] !== undefined) return _companyCursors[companyId];
  const rows = await query(
    `SELECT value FROM settings WHERE company_id = @cid AND key = 'agent_last_seq' LIMIT 1`,
    { cid: companyId }
  );
  const seq = rows.length > 0 && rows[0].value ? Number(rows[0].value) : 0;
  _companyCursors[companyId] = seq;
  return seq;
}

async function saveCursor(companyId, seq) {
  _companyCursors[companyId] = seq;
  const existing = await query(
    `SELECT key FROM settings WHERE company_id = @cid AND key = 'agent_last_seq' LIMIT 1`,
    { cid: companyId }
  );
  const now = new Date().toISOString();
  if (existing.length > 0) {
    await exec(
      `UPDATE settings SET value = @val, updated_at = @now WHERE company_id = @cid AND key = 'agent_last_seq'`,
      { cid: companyId, val: String(seq), now }
    );
  } else {
    const { bulkInsert } = require('./db');
    await bulkInsert('settings', [
      { company_id: companyId, key: 'agent_last_seq', value: String(seq), updated_at: now }
    ]);
  }
}

module.exports = { ts, log, warn, err, getCompanySettings, getEnabledCompanies, getAgentAccount };

// ── CSV parsing (ported from B7) ────────────────────────────────────────────

function parseCsvRows(text) {
  // Auto-detect delimiter: Swedish/European Excel exports use semicolons,
  // English exports use commas. Count which is more common in the first
  // non-empty line and use that as the delimiter for the whole file.
  const sampleLine = text.split(/\r?\n/).find((l) => l.trim()) || '';
  const semiCount = (sampleLine.match(/;/g) || []).length;
  const commaCount = (sampleLine.match(/,/g) || []).length;
  const delimiter = semiCount > commaCount ? ';' : ',';

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        field += c;
      }
      continue;
    }
    if (c === '"') { inQuotes = true; continue; }
    if (c === delimiter) { row.push(field); field = ''; continue; }
    if (c === '\r') { continue; }
    if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
    field += c;
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

// Generic (English) CSV headers. A jurisdiction pack adds its own words via
// bankStatement.headerAliases (SE: datum, belopp, beskrivning, …) — #324.
const GENERIC_HEADER_ALIASES = {
  date: ['date'], amount: ['amount'], description: ['description', 'text'],
  counterparty: ['counterparty'], transaction_id: ['transaction_id'],
};
// Words marking a dateless balance/summary row; packs add their own (SE: saldo).
const GENERIC_BALANCE_WORDS = ['opening balance', 'closing balance'];

function headerAliasMap(bsCfg) {
  const map = {};
  const add = (aliases) => Object.keys(aliases || {}).forEach((field) => {
    (aliases[field] || []).forEach((h) => { map[String(h).trim().toLowerCase()] = field; });
  });
  add(GENERIC_HEADER_ALIASES);
  add(bsCfg && bsCfg.headerAliases);
  return map;
}

function resolveColumns(rows, csvColumnsCfg, bsCfg) {
  const aliasOf = headerAliasMap(bsCfg);
  const lc = (s) => String(s || '').trim().toLowerCase();

  if (csvColumnsCfg) {
    const names = csvColumnsCfg.split(',').map((s) => s.trim()).filter(Boolean);
    const columns = {};
    names.forEach((n, i) => { columns[n] = i; });
    return { columns, headerRows: 0 };
  }

  if (rows.length === 0) return { columns: { date: 0, description: 1, amount: 2 }, headerRows: 0 };

  const first = rows[0].map(lc);
  const hits = first.filter((c) => aliasOf[c]);
  if (hits.length >= 2) {
    const columns = {};
    first.forEach((c, i) => {
      const norm = aliasOf[c] || c;
      if (columns[norm] === undefined) columns[norm] = i;
    });
    return { columns, headerRows: 1 };
  }

  const defaultCols = { date: 0, description: 1, amount: 2 };
  if (rows[0].length >= 4) defaultCols.counterparty = 3;
  if (rows[0].length >= 5) defaultCols.transaction_id = 4;
  return { columns: defaultCols, headerRows: 0 };
}

const { parseAmount } = require('./mapping-utils');

function parseBankStatementCsv(text, csvColumnsCfg, bsCfg) {
  const rows = parseCsvRows(text);
  if (rows.length === 0) return [];
  const { columns, headerRows } = resolveColumns(rows, csvColumnsCfg, bsCfg);
  const idx = (name, fallback) => columns[name] !== undefined ? columns[name] : fallback;
  const di = idx('date', 0), ai = idx('amount', 2), si = idx('description', 1);
  const ci = idx('counterparty', -1), ti = idx('transaction_id', -1);
  const out = [];
  for (let r = headerRows; r < rows.length; r++) {
    const row = rows[r];
    if (!row || row.every((c) => String(c).trim() === '')) continue;
    const obj = {
      date: String(row[di] || '').trim(),
      amount: String(row[ai] || '').trim(),
      description: String(row[si] || '').trim(),
    };
    if (ci >= 0) obj.counterparty = String(row[ci] || '').trim();
    if (ti >= 0) obj.transaction_id = String(row[ti] || '').trim();
    out.push(obj);
  }
  return out;
}

function checkCriticalData(line) {
  if (!line.date) return { rejected: true, reason: 'missing date' };
  if (line.amount === '' || line.amount == null) return { rejected: true, reason: 'missing amount' };
  const amt = parseAmount(line.amount);
  if (amt === null) return { rejected: true, reason: 'missing amount' };
  if (!line.description && !line.counterparty) {
    return { rejected: true, reason: 'missing description and no counterparty' };
  }
  return { rejected: false };
}

/**
 * Detect bank-statement metadata rows that are not transactions: the
 * company-name header row and opening/closing balance rows. These land in
 * the parsed line set when the CSV has no header row (resolveColumns returns
 * headerRows=0) and would otherwise fail checkCriticalData and become
 * rejected lines, which then breaks input_rejection.create (the company name
 * ends up as the date).
 *
 * A row is metadata when its date column is not a valid YYYY-MM-DD date AND
 * either the description contains a balance-row word (generic English, plus
 * the jurisdiction pack's bankStatement.balanceRowWords — SE: "saldo", as in
 * "Ingående/Utgående saldo"; #324) or the date column holds a
 * company-name-like value (contains letters rather than being empty/numeric).
 */
function isMetadataRow(line, bsCfg) {
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if (dateRe.test(line.date || '')) return false;
  const desc = (line.description || '').toLowerCase();
  const words = GENERIC_BALANCE_WORDS.concat((bsCfg && bsCfg.balanceRowWords) || []);
  if (words.some((w) => desc.includes(String(w).toLowerCase()))) return true;
  // Date column holds a company name (letters, any script) instead of a date.
  if ((line.date || '').trim() && /\p{L}/u.test(line.date)) return true;
  return false;
}

module.exports.parseCsvRows = parseCsvRows;
module.exports.resolveColumns = resolveColumns;
module.exports.parseAmount = parseAmount;
module.exports.parseBankStatementCsv = parseBankStatementCsv;
module.exports.checkCriticalData = checkCriticalData;
module.exports.isMetadataRow = isMetadataRow;

// ── Tier 4 — LLM reasoning (OpenAI-compatible) ─────────────────────────────

function buildTier4Prompt(context) {
  const coa = (context.chartOfAccounts || [])
    .map((a) => `${a.account_code} ${a.account_name}`)
    .join('\n');
  const vatLines = (context.vatCodes || [])
    .map((v) => `${v.vat_code} ${(Number(v.rate) * 100).toFixed(0)}%${v.is_reverse_charge ? ' (reverse charge)' : ''}`)
    .join('\n');
  // The company's country from its jurisdiction pack (#324; this said
  // "Swedish" for every company).
  const where = context.jurisdictionName ? ` in ${context.jurisdictionName}` : '';
  return `You are a bookkeeping assistant for a company${where}. Map each bank
statement line to journal entry lines using the chart of accounts below.
Return a JSON object with a "proposals" array — one object per input line.
Each proposal has: "lines" (array of {account_code, debit, credit, date,
description, vat_code?}), "source_transaction_id", "confidence" (0-1),
"evidence" (string), "reference" (optional).

Rules: debits must equal credits per proposal, using the amount exactly as it
appears on the bank statement (tax-inclusive) — the engine converts to net
and adds the VAT line itself, so do NOT subtract VAT yourself. Only assign a
vat_code from the list below when you are confident the line carries that
rate; leave it null otherwise.${context.statementHint ? ' ' + context.statementHint : ''}

${context.statementAccount ? `These lines are from the statement of account ${context.statementAccount.code} ${context.statementAccount.name || ''}`.trim()
  + `: one side of every proposal is that account (debit it for a positive amount, credit it for a negative one).\n\n` : ''}Chart of accounts:
${coa}

VAT/GST codes:
${vatLines}`;
}

async function tier4LLMReason(residualLines, context, companySettings) {
  const url = companySettings.llm_endpoint_url;
  if (!url) {
    warn('tier4: no llm_endpoint_url configured — residual lines skipped');
    return [];
  }

  const systemPrompt = buildTier4Prompt(context);
  const userPrompt = JSON.stringify(residualLines);
  const apiKey = companySettings.llm_api_key || '';
  const model = companySettings.llm_model || 'default';

  const response = await fetch(`${url.replace(/\/v1\/?$/, '')}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({
      model,
      messages: [
        systemMessage(model, systemPrompt),
        { role: 'user', content: userPrompt },
      ],
      temperature: parseFloat(companySettings.llm_temperature || '0.1'),
      response_format: { type: 'json_object' },
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw te('LLM endpoint returned HTTP {status}: {body}', { status: response.status, body: body.slice(0, 200) });
  }

  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) {
    warn('tier4: empty response from LLM');
    return [];
  }

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (e) {
    warn(`tier4: non-JSON response: ${content.slice(0, 200)}`);
    return [];
  }

  const proposals = Array.isArray(parsed.proposals) ? parsed.proposals
    : Array.isArray(parsed) ? parsed : [];

  // Validate count-in == count-out (spec §5.3)
  if (proposals.length !== residualLines.length) {
    warn(`tier4: count mismatch (in=${residualLines.length}, out=${proposals.length})`);
    // Not a hard failure — process what we got
  }

  return proposals;
}

module.exports.buildTier4Prompt = buildTier4Prompt;
module.exports.tier4LLMReason = tier4LLMReason;

// ── Bank statement processing ───────────────────────────────────────────────

async function fetchAttachment(attachmentId) {
  if (_fetchAttachmentFn) return _fetchAttachmentFn(attachmentId);
  throw new Error('fetchAttachment not initialized');
}

/**
 * Partner-proposal-spec §6: shared helper for both trigger points (tier-4
 * residual + bill.create). Checks for existing partner + pending proposal,
 * and if neither exists, calls partner.propose. Best-effort — all failures
 * are caught and logged, never propagated.
 */
async function _maybeProposePartner({ companyId, agentEmail, name, default_expense_account,
  suggested_vat_code, source_proposal_id, source_bill_id, source_description, evidence }) {
  if (!name || !name.trim()) return; // no counterparty name to propose
  name = name.trim();

  // Check 1: existing partner by name (case-insensitive, is_vendor=TRUE)
  const existingPartner = await query(
    `SELECT partner_id FROM partners
     WHERE company_id = @cid AND LOWER(name) = LOWER(@name) AND is_vendor = TRUE
     LIMIT 1`,
    { cid: companyId, name }
  );
  if (existingPartner.length > 0) return; // partner already exists
  // Check 1b: fuzzy match against existing vendor partners (issue #130)
  const allVendorPartners = await query(
    `SELECT name FROM partners
     WHERE company_id = @cid AND is_vendor = TRUE`,
    { cid: companyId }
  );
  const fuzzyPartner = findFuzzyMatch(name, allVendorPartners, 0.65);
  if (fuzzyPartner) {
    warn(`_maybeProposePartner: skipping '${name}' — similar existing partner '${fuzzyPartner.candidate.name}' (similarity: ${fuzzyPartner.similarity.toFixed(2)})`);
    return;
  }

  // Check 2: pending proposal by name
  const existingProposal = await query(
    `SELECT proposal_id FROM partner_proposals
     WHERE company_id = @cid AND LOWER(name) = LOWER(@name) AND status = 'proposed'
     LIMIT 1`,
    { cid: companyId, name }
  );
  if (existingProposal.length > 0) return; // pending proposal already exists
  // Check 2b: fuzzy match against pending proposals (issue #130)
  const allPendingProposals = await query(
    `SELECT name FROM partner_proposals
     WHERE company_id = @cid AND status = 'proposed'`,
    { cid: companyId }
  );
  const fuzzyProposal = findFuzzyMatch(name, allPendingProposals, 0.65);
  if (fuzzyProposal) {
    warn(`_maybeProposePartner: skipping '${name}' — similar pending proposal '${fuzzyProposal.candidate.name}' (similarity: ${fuzzyProposal.similarity.toFixed(2)})`);
    return;
  }

  // Get company default AP account
  let defaultApAccount = null;
  try {
    const apRows = await query(
      `SELECT account_code FROM accounts
       WHERE company_id = @cid AND default_role = 'AP' AND is_active = true
       LIMIT 1`,
      { cid: companyId }
    );
    if (apRows.length > 0) defaultApAccount = apRows[0].account_code;
  } catch (e) { /* non-fatal */ }

  const params = {
    name,
    evidence: evidence || [{ type: 'agent_loop', description: 'Auto-proposed from agent loop' }],
  };
  if (default_expense_account) params.default_expense_account = default_expense_account;
  if (defaultApAccount) params.default_ap_account = defaultApAccount;
  if (suggested_vat_code) params.suggested_vat_code = suggested_vat_code;
  if (source_proposal_id) params.source_proposal_id = source_proposal_id;
  if (source_bill_id) params.source_bill_id = source_bill_id;
  if (source_description) params.source_description = source_description;

  await _dispatchAction('partner.propose', params, companyId, agentEmail);
  log(`partner.propose: proposed new partner '${name}'`);
}

async function processBankStatement(ev, companyId, agentEmail, companySettings) {
  const attachmentId = ev.entity_id;
  let evPayload = {};
  try { evPayload = (typeof ev.payload === 'string' ? JSON.parse(ev.payload) : ev.payload) || {}; } catch (e) { evPayload = {}; }
  let att;
  try {
    att = await fetchAttachment(attachmentId);
  } catch (e) {
    err(`statement ${attachmentId}: fetch failed: ${e.message}`);
    return;
  }

  // The account the statement belongs to (#322): chosen at upload — a bank,
  // the tax account, a card account — else the default bank account.
  const bankAccount = evPayload.statementAccount || await require('./bank').defaultBankAccount(companyId, companySettings.default_bank_account);
  if (!bankAccount) {
    await _rejectStatement(attachmentId, companyId, agentEmail,
      'no_bank_account: Choose the account when uploading, or set Default to ‘Cash’ on your bank account in Accounting → Chart of Accounts, then retry', null);
    return;
  }

  // CSV is parsed as before; a PDF or a picture is read by the AI model
  // (#322) into the same line list. Anything else is refused.
  const kindOf = statementKind(att);
  let lines;
  let undatedLines = [];
  // Starter booking rules for this account from the jurisdiction pack (#326):
  // put in Inbox → New Rule as suggestions the first time one of its
  // statements is processed — approving them is the user's step.
  if (bankAccount) await _offerPackRules(companyId, agentEmail, bankAccount, 'statement ' + attachmentId);

  // The jurisdiction's statement wording (column names, balance rows) — #324.
  const bsCfg = require('./jurisdiction-packs').bankStatementConfigFor(await _companyJurisdiction(companyId));
  if (kindOf === 'csv') {
    const csvColumnsCfg = companySettings.csv_columns || '';
    lines = parseBankStatementCsv(att.text, csvColumnsCfg, bsCfg);
  } else if (kindOf === 'document') {
    const result = await _extractDocument(statementExtraction(bankAccount), att,
      { entityId: attachmentId, filename: att.filename, contentType: att.contentType }, companySettings, companyId, agentEmail);
    if (!result.ok) {
      await _rejectStatement(attachmentId, companyId, agentEmail, `${result.reason || 'extraction_failed'}: ${result.detail || 'could not read the statement'}`, result.raw_model_output);
      return;
    }
    lines = result.data.lines;
    undatedLines = result.data.undated || [];
    log(`statement ${attachmentId}: read by AI — ${lines.length} line(s)${undatedLines.length ? ', ' + undatedLines.length + ' without a date' : ''}${result.flags.length ? ' [' + result.flags.join(',') + ']' : ''}`);
  } else {
    await _rejectStatement(attachmentId, companyId, agentEmail, `unsupported_format: ${att.contentType || att.filename || 'unknown'} — upload a CSV, PDF, JPEG or PNG`, null);
    return;
  }
  // Nothing found is a failure the user must see, never a silent stop
  // (2026-12-08: a picture read by a model that couldn't see it vanished).
  if (lines.length === 0 && undatedLines.length > 0) {
    await _dispatchUndated(attachmentId, companyId, agentEmail, undatedLines);
    return;
  }
  if (lines.length === 0) {
    const visionHint = kindOf === 'document' && !companySettings.llm_vision_model
      ? ' No vision model is set (Settings → AI): pictures go to the main model, which may not read images.' : '';
    await _rejectStatement(attachmentId, companyId, agentEmail,
      kindOf === 'document'
        ? `no_lines_found: No transactions found on the statement — is the picture or PDF readable?${visionHint}`
        : 'no_lines_found: No transactions found in the file — check the CSV columns (Settings → AI)', null);
    return;
  }
  log(`statement ${attachmentId}: ${lines.length} line(s) parsed, account ${bankAccount || '(none)'}`);

  // The journal its vouchers go to: the one last chosen for this account,
  // else BANK (2026-12-08; MISC was the silent default). Changeable at
  // approval.
  const statementJournalId = await _statementJournal(companyId, bankAccount);

  const matchedProposals = [];
  const residualLines = [];
  const rejectedLines = [];
  // Statement lines read without a date (balances matched): each to Failed
  // Input on its own, to book by hand.
  for (const u of undatedLines) rejectedLines.push(undatedRejection(u));
  // Identical lines in one statement (same date, amount and text — two equal
  // card payments the same day) are different transactions: the 2nd, 3rd …
  // get "#2", "#3" on the id the duplicate check uses. Before (bank review,
  // 2026-12-07) the second one counted as a duplicate of the first and was
  // silently dropped. Re-importing the file, or an overlapping statement,
  // yields the same ids, so those still count as duplicates.
  const seenIds = new Map();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;

    // Skip bank-statement metadata rows (a company-name header, opening and
    // closing balance rows — SE "Ingående/Utgående saldo" via the pack) — they
    // are not transactions and would otherwise become rejected lines (and
    // corrupt statementDate).
    if (isMetadataRow(line, bsCfg)) {
      log(`statement ${attachmentId} line ${lineNo}: skipping metadata row`);
      continue;
    }

    const cd = checkCriticalData(line);
    if (cd.rejected) {
      rejectedLines.push({ line: lineNo, reason: cd.reason,
        raw: `${line.date || ''},${line.description || ''},${line.amount || ''}` });
      continue;
    }

    if (line.transaction_id) {
      line.source_tx_id = line.transaction_id;
    } else {
      const base = `${line.date}|${line.amount}|${line.description}|${bankAccount}`;
      const n = (seenIds.get(base) || 0) + 1;
      seenIds.set(base, n);
      line.source_tx_id = n > 1 ? `${base}#${n}` : base;
    }
    // A number from here on ("-1 250,00" → -1250). The id above keeps the text
    // as printed, so lines imported before are still recognised.
    line.amount = parseAmount(line.amount);

    let match;
    try {
      const params = { line };
      if (bankAccount) params.bankAccount = bankAccount;
      match = await _dispatchAction('bank.match', params, companyId, agentEmail);
    } catch (e) {
      err(`statement ${attachmentId} line ${lineNo}: bank.match failed: ${e.message}`);
      residualLines.push(line);
      continue;
    }

    if (match && match.matched) {
      const sourceTxId = line.source_tx_id;
      try {
        const proposal = await _dispatchAction('journal.propose', {
          lines: match.lines, reference: line.transaction_id || null,
          description: lineSummary(line), source_transaction_id: sourceTxId,
          journalId: statementJournalId || undefined,
          // The statement itself is the line's source document (linked, not
          // copied — Documents lists it once).
          source_attachment_id: attachmentId,
          // statement_account: the statement this line came from — approving
          // the proposal clears its entry on that account (transfer matching).
          _match_meta: { statement_account: bankAccount || null, tier: match.tier, source_type: match.source_type,
            confidence: match.confidence, evidence: match.evidence,
            suggested_dimensions: match.suggested_dimensions,
            settlement: match.settlement || null },
        }, companyId, agentEmail);
        matchedProposals.push(proposal);
      } catch (e) {
        err(`statement ${attachmentId} line ${lineNo}: journal.propose failed: ${e.message}`);
        residualLines.push(line);
      }
    } else if (match && match.reason === 'duplicate') {
      log(`statement ${attachmentId} line ${lineNo}: duplicate (existing proposal ${match.existing_proposal_id})`);
    } else if (match && (match.reason === 'already_booked' || match.reason === 'already_proposed')) {
      // Transfer matching: booked (or suggested) from the other side already.
      log(`statement ${attachmentId} line ${lineNo}: ${match.reason} — ${match.evidence || ''}`);
    } else {
      residualLines.push(line);
    }
  }

  log(`statement ${attachmentId}: ${matchedProposals.length} matched, ${residualLines.length} residual, ${rejectedLines.length} rejected`);

  // Tier 4: one LLM call for the statement's residual
  if (residualLines.length > 0) {
    let batches;
    if (residualLines.length <= TIER4_SIZE_CAP) {
      batches = [residualLines];
    } else {
      batches = [];
      for (let i = 0; i < residualLines.length; i += TIER4_SIZE_CAP) {
        batches.push(residualLines.slice(i, i + TIER4_SIZE_CAP));
      }
      warn(`statement ${attachmentId}: residual ${residualLines.length} > cap ${TIER4_SIZE_CAP}, splitting into ${batches.length} batches`);
    }

    const context = await buildTier4Context(companyId, agentEmail);
    // The account the statement is for (#326): the AI states one side of
    // every proposal as that account instead of guessing it.
    if (bankAccount) {
      const sa = (context.chartOfAccounts || []).find((a) => String(a.account_code) === String(bankAccount));
      context.statementAccount = { code: bankAccount, name: sa ? sa.account_name : '' };
    }
    const tier4VatRateMap = {};
    for (const v of (context.vatCodes || [])) tier4VatRateMap[v.vat_code] = Number(v.rate);

    // A line the AI step can't turn into a proposal goes to Failed Input
    // with the reason — never dropped (2026-12-08: a failed or empty AI
    // answer used to lose the whole batch with only a log message).
    const lineNoOf = new Map(lines.map((l, i) => [l, i + 1]));
    let tier4Proposed = 0;
    const unhandled = (l, reason) => rejectedLines.push({ line: lineNoOf.get(l) || null, reason,
      raw: `${l.date || ''},${l.description || ''},${l.amount || ''}` });
    if (!companySettings.llm_endpoint_url) {
      residualLines.forEach((l) => unhandled(l, 'no_ai_service: No rule or open bill fits this line, and no AI service is set up to suggest a booking'));
      batches = [];
    }
    for (const batch of batches) {
      let proposals;
      try {
        proposals = await tier4LLMReason(batch, context, companySettings);
      } catch (e) {
        err(`statement ${attachmentId}: tier4 LLM call failed: ${e.message}`);
        batch.forEach((l) => unhandled(l, `ai_suggestion_failed: ${e.message}`));
        continue;
      }
      if (!Array.isArray(proposals)) {
        warn(`statement ${attachmentId}: tier4 non-array`);
        batch.forEach((l) => unhandled(l, 'ai_suggestion_failed: the AI model returned no suggestions'));
        continue;
      }
      // One proposal per input line, in order: each carries its line's id, so
      // a re-run recognises it (the model's own echo of an id isn't reliable).
      if (proposals.length === batch.length) proposals.forEach((p, k) => { if (p) p.source_transaction_id = batch[k].source_tx_id; });
      const proposedIds = new Set();
      for (const p of proposals) {
        if (!p || !Array.isArray(p.lines) || p.lines.length === 0) continue;

        // Issue #297: the LLM reports each line's amount as printed on the
        // bank statement (gross), but journal.js's enrichAndValidate treats
        // debit/credit as the NET figure and computes VAT on top (P2-4a).
        // Convert gross → net on whichever line carries a vat_code before
        // proposing, mirroring the bill-extraction gross→net conversion above.
        for (const l of p.lines) {
          const rate = l.vat_code && tier4VatRateMap[l.vat_code];
          if (rate) {
            if (l.debit) l.debit = Math.round((l.debit / (1 + rate)) * 100) / 100;
            if (l.credit) l.credit = Math.round((l.credit / (1 + rate)) * 100) / 100;
          }
        }

        let journalProposalId = null;
        try {
          const srcLine = batch.find((l) => l.source_tx_id === p.source_transaction_id);
          const jpRes = await _dispatchAction('journal.propose', {
            lines: p.lines, reference: p.reference || null,
            // The statement line's own text (and date note) as the Inbox
            // summary; the model rarely returns one.
            description: srcLine ? lineSummary(srcLine) : (p.description || null),
            journalId: statementJournalId || undefined,
            source_attachment_id: attachmentId,
            source_transaction_id: p.source_transaction_id || null,
            _match_meta: { statement_account: bankAccount || null, tier: 4, source_type: 'llm_semantic',
              confidence: p.confidence || null, evidence: p.evidence || null },
          }, companyId, agentEmail);
          journalProposalId = jpRes && jpRes.proposal_id;
          if (p.source_transaction_id) proposedIds.add(p.source_transaction_id);
          tier4Proposed++;
        } catch (e) {
          err(`statement ${attachmentId}: tier4 journal.propose failed: ${e.message}`);
          const src = batch.find((l) => l.source_tx_id === p.source_transaction_id);
          if (src) { unhandled(src, `proposal_refused: ${e.message}`); proposedIds.add(src.source_tx_id); }
        }

        // ── Partner-proposal-spec §6.1: Trigger A — partner.propose after tier-4 ──
        // Best-effort: extract counterparty name, check for existing partner /
        // pending proposal, and if neither exists, propose a new partner.
        try {
          await _maybeProposePartner({
            companyId, agentEmail,
            name: (p.suggested_dimensions && p.suggested_dimensions.counterparty) || p.description || null,
            default_expense_account: (p.lines && p.lines[0] && p.lines[0].account_code) || null,
            suggested_vat_code: (p.lines && p.lines[0] && p.lines[0].vat_code) || null,
            source_proposal_id: journalProposalId,
            source_description: p.description || null,
            evidence: [{ type: 'tier4_llm', description: p.description || '', confidence: p.confidence || null }],
          });
        } catch (partnerErr) {
          warn(`statement ${attachmentId}: partner.propose trigger failed: ${partnerErr.message}`);
        }
      }
      // Lines the model gave no suggestion for (or whose suggestion couldn't
      // be saved) are reported, not lost.
      for (const l of batch) if (!proposedIds.has(l.source_tx_id)) unhandled(l, 'ai_suggestion_missing: the AI model gave no suggestion for this line');
    }
    // Success is logged too (2026-12-08: a quiet log after the AI step
    // looked like a hang).
    log(`statement ${attachmentId}: AI suggested ${tier4Proposed} of ${residualLines.length} line(s)`);
  }

  // Input rejections
  if (rejectedLines.length > 0) {
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const statementDate = lines.map((l) => l.date).filter((d) => d && dateRe.test(d))[0]
      || new Date().toISOString().substring(0, 10);
    try {
      await _dispatchAction('input_rejection.create', {
        statement_id: attachmentId, statement_date: statementDate,
        rejected_lines: rejectedLines,
      }, companyId, agentEmail);
      log(`statement ${attachmentId}: input_rejection created for ${rejectedLines.length} line(s)`);
    } catch (e) {
      err(`statement ${attachmentId}: input_rejection.create failed: ${e.message}`);
    }
  }
}

async function buildTier4Context(companyId, agentEmail) {
  const ctx = { chartOfAccounts: [], businessProfile: null, matchingHistory: [], vatCodes: [] };
  try {
    ctx.chartOfAccounts = await _dispatchAction('coa.list', {}, companyId, agentEmail) || [];
  } catch (e) { warn(`tier4 context: coa.list failed: ${e.message}`); }
  try {
    ctx.matchingHistory = await _dispatchAction('matching_history.query', {
      limit: 50,
    }, companyId, agentEmail) || [];
  } catch (e) { /* non-fatal */ }
  try {
    ctx.vatCodes = await _dispatchAction('vat.codes.list', {}, companyId, agentEmail) || [];
  } catch (e) { warn(`tier4 context: vat.codes.list failed: ${e.message}`); }
  const jp = require('./jurisdiction-packs');
  const jcode = await _companyJurisdiction(companyId);
  ctx.jurisdictionName = jp.jurisdictionNameFor(jcode);
  ctx.statementHint = jp.bankStatementConfigFor(jcode).promptHint || null;  // SE: BANKGIRO, AUTOGIRO, …
  return ctx;
}

/** The company's jurisdiction code ('SE'), or null. */
async function _companyJurisdiction(companyId) {
  try {
    const r = await query(`SELECT jurisdiction FROM v_companies_latest WHERE company_id = @cid LIMIT 1`, { cid: companyId });
    return r.length ? r[0].jurisdiction : null;
  } catch (e) { return null; }
}

// ── #322: statements from PDFs and pictures ─────────────────────────────────

async function _statementJournal(companyId, account) {
  try {
    if (account) {
      const r = await query(
        `SELECT s."value" AS v FROM settings s JOIN journals j ON j.company_id = s.company_id AND j.journal_id = s."value" AND j.active = true
         WHERE s.company_id = @cid AND s."key" = @key LIMIT 1`, { cid: companyId, key: 'statement_journal:' + account });
      if (r.length) return r[0].v;
    }
    const b = await query(`SELECT journal_id FROM journals WHERE company_id = @cid AND code = 'BANK' AND active = true LIMIT 1`, { cid: companyId });
    return b.length ? b[0].journal_id : null;
  } catch (e) { return null; }
}

/** 'csv' | 'document' (PDF, JPEG, PNG → AI) | 'other'. */
function statementKind(att) {
  const ct = String(att.contentType || '').toLowerCase();
  const fn = String(att.filename || '').toLowerCase();
  if (ct === 'application/pdf' || ct === 'image/jpeg' || ct === 'image/png' || /\.(pdf|jpe?g|png)$/.test(fn)) return 'document';
  if (!ct || ct.includes('csv') || ct.startsWith('text/') || /\.(csv|txt)$/.test(fn) || ct === 'application/octet-stream' && /\.(csv|txt)$/.test(fn)) return 'csv';
  return 'other';
}

/** The Inbox summary for a statement line: its text, plus a note when its
 * date isn't a posting date (the statement only had an interest or value
 * date). */
function lineSummary(line) {
  const note = line.date_basis === 'interest' ? ' (date: interest date on the statement, not a posting date)'
    : line.date_basis === 'value' ? ' (date: value date on the statement, not a posting date)' : '';
  return (line.description || '') + note;
}

function undatedRejection(u) {
  return {
    line: u.line,
    reason: `no_date: No date on the statement line (${Number(u.amount).toFixed(2)}, ${u.description}) — check the statement and book it by hand`,
    raw: `${u.printed_date || '(no date)'},${u.description},${u.amount}`,
  };
}

async function _dispatchUndated(attachmentId, companyId, agentEmail, undated) {
  try {
    await _dispatchAction('input_rejection.create', {
      statement_id: attachmentId, statement_date: new Date().toISOString().substring(0, 10),
      rejected_lines: undated.map(undatedRejection),
    }, companyId, agentEmail);
  } catch (e) {
    err(`statement ${attachmentId}: input_rejection.create failed: ${e.message}`);
  }
}

/** The model's reading of a statement, trimmed to what Failed Input shows. */
function statementReading(raw) {
  if (!raw || !Array.isArray(raw.lines)) return null;
  const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  return {
    opening_balance: num(raw.opening_balance), closing_balance: num(raw.closing_balance), currency: raw.currency || null,
    lines: raw.lines.slice(0, 500).map((l) => ({ date: String((l && l.date) || ''), amount: num(l && l.amount), description: String((l && l.description) || '').slice(0, 200) })),
  };
}

async function _rejectStatement(attachmentId, companyId, agentEmail, reason, raw) {
  warn(`statement ${attachmentId}: rejected — ${reason}`);
  try {
    await _dispatchAction('input_rejection.create', {
      statement_id: attachmentId,
      statement_date: new Date().toISOString().substring(0, 10),
      // What the model read, in full (date, amount, text and the printed
      // balances), so Failed Input can show which line went wrong
      // (2026-12-08: the first 500 characters of the raw answer showed six
      // of the lines).
      rejected_lines: [{ reason, raw: JSON.stringify(raw || {}).slice(0, 4000), ...(statementReading(raw) ? { read: statementReading(raw) } : {}) }],
    }, companyId, agentEmail);
  } catch (e) {
    err(`statement ${attachmentId}: input_rejection.create failed: ${e.message}`);
  }
}

/**
 * The extraction spec for an account statement (bank, card, tax account …).
 * Jurisdiction-neutral: the model reads the statement as printed; matching
 * the lines (rules, open items, AI) happens afterwards, as for CSV lines.
 * Amounts are signed in the account holder's favour: + money in / credited,
 * − money out / charged. Balances, when printed, are signed the same way.
 */
function statementExtraction(accountCode) {
  return {
    label: 'statement',
    buildContext: async (companyId) => {
      const co = await query(`SELECT currency FROM v_companies_latest WHERE company_id = @cid LIMIT 1`, { cid: companyId });
      const acct = accountCode ? await query(`SELECT account_code, account_name FROM accounts WHERE company_id = @cid AND account_code = @a LIMIT 1`, { cid: companyId, a: accountCode }) : [];
      return { currency: (co[0] && co[0].currency) || '', account: acct[0] || null };
    },
    buildPrompt: (ctx) => `You read account statements (a bank account, a card account, a tax account at a tax authority, or similar) for bookkeeping.
${ctx.account ? `This statement belongs to account ${ctx.account.account_code} ${ctx.account.account_name}.` : ''}
Return a JSON object with exactly these fields:

  currency         — the statement's currency as an ISO code, e.g. "${ctx.currency || 'EUR'}" (string | null)
  opening_balance  — the balance printed at the start of the statement period (number | null)
  closing_balance  — the balance printed at the end of the statement period (number | null)
  lines            — every transaction on the statement, in the order printed, each:
    { date_printed — the date exactly as printed on THIS row, character for character; null when the row shows no date (string | null)
      date         — that same date as ISO YYYY-MM-DD; null when date_printed is null — never take it from another row or guess it (string | null)
      date_kind    — what the date column is: "posting" (booking date), "transaction", "value", "interest" (an interest-from / interest date), or "unknown" (string)
      amount       — positive when the money is in the account holder's favour (a deposit, a payment received, a credit, interest earned), negative when it is against them (a withdrawal, a payment made, a charge, a tax debited, interest charged) (number)
      description  — the transaction text as printed, including any reference number (string) }

Rules: include every transaction line, and nothing else — no headers, no balance lines, no totals. When the statement has more than one date column, use the posting (booking) date. Sign balances the same way as amounts (a debt is negative). Use the numbers exactly as printed; never compute or invent a line or a date. If a value is not printed, use null.`,
    summarizeContext: (ctx) => ({ currency: ctx.currency, account: ctx.account && ctx.account.account_code }),
    imageInstruction: 'Extract every transaction line from this account statement.',
    validate: (parsed, ctx) => _validateStatement(parsed, ctx),
  };
}

/**
 * Deterministic checks on the model's reading. Rejects (to Failed Input)
 * rather than guessing: lines that don't add up to the printed balances, a
 * statement in another currency than the company's (its amounts would be
 * booked as home amounts), or a line without a valid date or amount.
 */
function _validateStatement(parsed, ctx) {
  const fail = (reason, detail) => ({ ok: false, reason, detail, raw_model_output: parsed });
  if (!parsed || !Array.isArray(parsed.lines)) return fail('extraction_failed', 'No lines in the model output');
  const r2 = (n) => Math.round(Number(n) * 100) / 100;
  const ccy = parsed.currency ? String(parsed.currency).trim().toUpperCase() : null;
  if (ccy && ctx.currency && ccy !== ctx.currency) {
    return fail('foreign_currency_statement', `The statement is in ${ccy}; only ${ctx.currency} statements can be booked`);
  }
  // A line without a valid date can't be booked, but needn't sink the
  // statement (2026-12-08: a tax-account statement printed its last row with
  // no date): it goes to Failed Input on its own (`undated`), the rest are
  // matched. Its amount still counts in the balance check. An unreadable
  // amount refuses the whole statement — the check means nothing then.
  const lines = [];
  const undated = [];
  for (let i = 0; i < parsed.lines.length; i++) {
    const l = parsed.lines[i] || {};
    const date = String(l.date || '').slice(0, 10);
    const amount = Number(l.amount);
    if (!Number.isFinite(amount)) return fail('extraction_failed', `Line ${i + 1}: no valid amount`);
    if (r2(amount) === 0) continue;
    const description = String(l.description || '').trim() || '(no text)';
    // The date as printed decides: a row printed without a date is undated
    // even when the model filled in a date anyway (2026-12-08: it dated a
    // tax-account row that has none).
    const printedEmpty = Object.prototype.hasOwnProperty.call(l, 'date_printed') && (l.date_printed == null || String(l.date_printed).trim() === '');
    if (printedEmpty || !/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(new Date(date + 'T00:00:00Z').getTime())) {
      undated.push({ line: i + 1, amount: r2(amount), description, printed_date: l.date == null ? null : String(l.date) });
      continue;
    }
    const kind = String(l.date_kind || '').toLowerCase();
    lines.push({ date, amount: r2(amount), description, ...(['interest', 'value'].includes(kind) ? { date_basis: kind } : {}) });
  }
  const flags = [];
  const ob = parsed.opening_balance, cb = parsed.closing_balance;
  if (ob != null && cb != null && Number.isFinite(Number(ob)) && Number.isFinite(Number(cb))) {
    const sum = r2(lines.concat(undated).reduce((t, l) => t + l.amount, 0));
    if (Math.abs(r2(Number(ob) + sum - Number(cb))) > 0.01) {
      return fail('balances_mismatch', `The lines add up to ${sum.toFixed(2)}, but the statement's balances move by ${r2(Number(cb) - Number(ob)).toFixed(2)} (${Number(ob).toFixed(2)} → ${Number(cb).toFixed(2)}): a line was misread or missed`);
    }
  } else {
    flags.push('no_balance_check');
  }
  if (undated.length) flags.push('undated_lines');
  if (lines.some((l) => l.date_basis)) flags.push('not_posting_dates');
  return { ok: true, data: { lines, undated, opening_balance: ob, closing_balance: cb, currency: ccy }, confidence: flags.length ? 0.8 : 0.95, flags };
}

module.exports.processBankStatement = processBankStatement;
module.exports._validateStatement = _validateStatement;
module.exports.statementKind = statementKind;
module.exports.buildTier4Context = buildTier4Context;
module.exports.fetchAttachment = fetchAttachment;

// ── Bill processing (bill-extraction-spec v2, ratified 2026-08-24) ───────────

// Vendor match thresholds (spec §3.3) — code constants, not settings.
const VENDOR_MATCH_CLEAR = 0.90;
const VENDOR_MATCH_AMBIGUOUS = 0.70;

// Per-page text extraction threshold (spec §2.1). Below this → treat page as
// scanned and fall through to the image path.
const PDF_TEXT_PAGE_THRESHOLD = 40;

// Rasterization scale for scanned PDFs (§2.1 image path, issue #139) — passed
// to pdf-parse's getScreenshot(); ~150dpi-equivalent, legible to vision models
// without inflating payload size unnecessarily.
const PDF_RASTER_SCALE = 2.0;

/**
 * Read a PDF's per-page text via pdf-parse's `PDFParse` class (the v2 API —
 * the package has no callable default export, only this named class).
 * Returns `{ pages: [{ text }], parser }`; the caller owns `parser` and must
 * call `parser.destroy()` once done with it (including after any
 * `_rasterizePdfPages()` call against the same instance).
 */
async function _readPdfPages(buffer) {
  const { PDFParse } = require('pdf-parse');
  const parser = new PDFParse({ data: buffer });
  const textResult = await parser.getText();
  const pages = (textResult.pages || []).map((p) => ({ text: (p.text || '').trim() }));
  return { pages, parser };
}

/**
 * Rasterize every page of an already-open PDFParse instance to PNG buffers
 * (§2.1 scanned-PDF path, issue #139) — real images, not the original PDF
 * bytes relabeled with an image mime type, since vision endpoints that only
 * accept JPEG/PNG reject the latter.
 */
async function _rasterizePdfPages(parser) {
  const shot = await parser.getScreenshot({ scale: PDF_RASTER_SCALE });
  // p.data is a plain Uint8Array, not a Node Buffer — Buffer.from() is required
  // here because Uint8Array#toString('base64') silently ignores the encoding
  // argument and joins bytes as decimal text instead of encoding them.
  return (shot.pages || []).map((p) => Buffer.from(p.data));
}

/**
 * Build the company financial context for bill extraction (spec §2.2).
 * Loads vendor master (partners where is_vendor=true), expense-type accounts,
 * VAT codes, and company currency + jurisdiction. Modeled on buildTier4Context.
 */
async function buildBillExtractionContext(companyId, agentEmail) {
  const ctx = { vendors: [], expenseAccounts: [], vatCodes: [], currency: null, jurisdiction: null };

  // Vendor master: id, name, default currency, default expense account
  try {
    ctx.partners = await query(
      `SELECT p.partner_id, p.name, p.default_currency, p.default_expense_account,
              c.center_id AS default_cost_center  -- only one that can be used now
       FROM partners p
       LEFT JOIN centers c ON c.company_id = p.company_id AND c.center_id = p.default_cost_center
         AND c.center_type = 'Cost' AND c.is_active = TRUE
         AND EXISTS (SELECT 1 FROM settings s WHERE s.company_id = p.company_id AND s.key = 'centers_enabled' AND s.value = 'true')
       WHERE p.company_id = @cid AND p.is_vendor = TRUE AND p.is_active = TRUE
       ORDER BY p.name, p.partner_id`,
      { cid: companyId }
    ) || [];
  } catch (e) { warn(`bill context: vendors query failed: ${e.message}`); }

  // Chart of accounts: expense-type accounts only (spec §2.2)
  try {
    ctx.expenseAccounts = await query(
      `SELECT account_code, account_name, account_type
       FROM (
         SELECT *, ROW_NUMBER() OVER(PARTITION BY account_code ORDER BY created_at DESC) AS rn
         FROM accounts WHERE company_id = @cid
       ) t WHERE rn = 1 AND account_type = 'Expense' AND is_active = TRUE
       ORDER BY account_code`,
      { cid: companyId }
    ) || [];
  } catch (e) { warn(`bill context: expense accounts query failed: ${e.message}`); }

  // VAT/GST codes: code, rate, reverse-charge flag
  try {
    if (_dispatchAction) {
      ctx.vatCodes = await _dispatchAction('vat.codes.list', {}, companyId, agentEmail) || [];
    }
  } catch (e) { warn(`bill context: vat.codes.list failed: ${e.message}`); }

  // Company currency + jurisdiction
  try {
    const coRows = await query(
      `SELECT currency, jurisdiction FROM (
         SELECT *, ROW_NUMBER() OVER(PARTITION BY company_id ORDER BY created_at DESC) AS rn
         FROM companies WHERE company_id = @cid
       ) t WHERE rn = 1`,
      { cid: companyId }
    );
    if (coRows.length > 0) {
      ctx.currency = coRows[0].currency;
      ctx.jurisdiction = coRows[0].jurisdiction;
    }
  } catch (e) { warn(`bill context: company query failed: ${e.message}`); }

  return ctx;
}

/**
 * Build the system prompt for bill extraction (spec §3.1). Instructs the model
 * on the extraction schema, vendor matching, VAT handling, reverse-charge
 * recognition, and expense-account defaults.
 */
function buildBillExtractionPrompt(context) {
  const ctx = context || {};
  const partnerLines = (ctx.partners || [])
    .map((v) => `${v.partner_id} | ${v.name}${v.default_expense_account ? ' | expense: ' + v.default_expense_account : ''}`)
    .join('\n');
  const coaLines = (ctx.expenseAccounts || [])
    .map((a) => `${a.account_code} ${a.account_name}`)
    .join('\n');
  const vatLines = (ctx.vatCodes || [])
    .map((v) => `${v.vat_code} ${(Number(v.rate) * 100).toFixed(0)}%${v.is_reverse_charge ? ' (reverse charge)' : ''}`)
    .join('\n');
  const currency = ctx.currency || '(unknown)';
  const jurisdiction = ctx.jurisdiction || '(unknown)';

  return `You are a bookkeeping assistant. Extract bill/invoice data from the document below.
Return a JSON object with exactly these fields:

  partner_name_raw     — supplier name as printed on the document (string)
  partner_id           — the partner_id from the partner list below if you are confident this is that vendor, otherwise null (string | null)
  currency            — ISO 4217 currency code as printed (string, e.g. "SEK", "EUR")
  doc_type            — "credit_note" if the document is a credit note (Kreditfaktura, Credit note, Gutschrift, or a negative total), otherwise "bill" (string)
  credits_invoice_number — for a credit note: the invoice number it refers to, if printed (string | null)
  invoice_number      — supplier's invoice/reference number if visible (string | null)
  payment_reference   — the OCR number or payment message to pay with, exactly as printed (string | null)
  pay_to_bankgiro     — the bankgiro number the invoice says to pay to, if printed (string | null)
  pay_to_plusgiro     — the plusgiro number the invoice says to pay to, if printed (string | null)
  pay_to_iban         — the IBAN the invoice says to pay to, if printed (string | null)
  invoice_date        — invoice date, ISO YYYY-MM-DD (string)
  due_date            — payment due date, ISO YYYY-MM-DD if printed (string | null)
  total_stated        — total bill amount as printed, tax-inclusive (number)
  vat_amount_stated   — stated total VAT/tax amount if printed (number | null)
  lines               — array of line items, each:
    {
      description,      — line description as printed (string)
      amount,           — line total amount as printed, including tax (number)
      expense_account,  — best-guess account code from the chart of accounts below (string | null)
      vat_code,         — VAT code from the list below if a rate is printed (string | null)
      reverse_charge    — true if this line carries reverse-charge language (boolean)
    }

Rules:
- Match partner name against the partner list below. If confident, set partner_id; otherwise null.
- Only assign a vat_code if a rate is actually printed on the document. Never guess a tax treatment.
- If the document contains reverse-charge language (e.g. "Reverse charge", "Omvänd betalningsskyldighet"), set reverse_charge: true on the relevant lines and leave vat_code null.
- Never invent a due_date if none is printed — leave null.
- Report line items and total_stated as printed. Do NOT do arithmetic — the engine checks totals deterministically.
- Default each line's expense_account to the partner's default_expense_account (from the partner list) if the partner is matched. Only override when the document clearly indicates a different account.
- Amounts are numbers, not strings. Do not omit lines.
- For a credit note, report amounts as positive numbers and set doc_type to "credit_note"; do not use negative amounts.

Company currency: ${currency}
Jurisdiction: ${jurisdiction}

Partner list (partner_id | name | default expense account):
${partnerLines || '(none)'}

Chart of expense accounts (code name):
${coaLines || '(none)'}

VAT codes (code rate):
${vatLines || '(none)'}`;
}

// Shared by both extraction validators (#310). Confidence is derived from the
// number of validation flags, never self-reported by the model (§3.3); the
// money tolerance is the company's bill_extraction_tolerance setting, which
// journal document extraction reuses.
function _confidenceFromFlags(flags) {
  return flags.length === 0 ? 'high' : flags.length === 1 ? 'medium' : 'low';
}
function _extractionTolerance(companySettings) {
  return parseFloat((companySettings || {}).bill_extraction_tolerance || '0.50');
}

/**
 * Deterministic validation of the LLM-parsed output (spec §3.3).
 * Returns an ExtractionResult object. The model's own confidence self-report
 * (if any) is discarded — every flag and the final confidence bucket are
 * computed here.
 */
function _validateExtraction(parsed, context, companySettings) {
  const flags = [];
  const ctx = context || {};
  companySettings = companySettings || {};

  // ── Hard-failure checks (§5.1): these return ok:false ──

  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, reason: 'extraction_failed', detail: 'LLM returned non-object', raw_model_output: parsed };
  }

  // Credit note (docs/ap-credit-notes-spec.md §7): marked by the model, or
  // implied by a negative total. Amounts are carried positive — the document
  // type holds the sign — so the checks below run unchanged.
  const rawOutput = parsed;
  const isCreditDoc = parsed.doc_type === 'credit_note' || Number(parsed.total_stated) < 0;
  if (isCreditDoc) {
    const abs = (v) => (v == null || v === '' || !isFinite(Number(v))) ? v : Math.abs(Number(v));
    parsed = Object.assign({}, parsed, {
      total_stated: abs(parsed.total_stated),
      vat_amount_stated: abs(parsed.vat_amount_stated),
      lines: Array.isArray(parsed.lines) ? parsed.lines.map((l) => Object.assign({}, l, { amount: abs(l && l.amount) })) : parsed.lines,
    });
  }

  const totalStated = Number(parsed.total_stated);
  if (!isFinite(totalStated) || totalStated == null) {
    return { ok: false, reason: 'missing_critical_data', detail: 'No extractable total', raw_model_output: parsed };
  }

  const currency = parsed.currency;
  if (!currency || typeof currency !== 'string') {
    return { ok: false, reason: 'missing_critical_data', detail: 'No extractable currency', raw_model_output: parsed };
  }

  const invoiceDate = parsed.invoice_date;
  if (!invoiceDate || !/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate)) {
    return { ok: false, reason: 'missing_critical_data', detail: 'No extractable invoice date', raw_model_output: parsed };
  }

  // Lines: must be non-empty array (§3.3)
  const rawLines = Array.isArray(parsed.lines) ? parsed.lines : [];
  if (rawLines.length === 0) {
    return { ok: false, reason: 'missing_critical_data', detail: 'Zero valid line items', raw_model_output: parsed };
  }

  // ── Line-level checks (§3.3) ──
  const validLines = [];
  for (const l of rawLines) {
    const amt = Number(l && l.amount);
    if (!isFinite(amt) || amt == null || amt <= 0) {
      // Non-numeric/null/negative line amount — hard-fail that line
      return { ok: false, reason: 'missing_critical_data', detail: `Line amount invalid: ${l && l.amount}`, raw_model_output: parsed };
    }
    validLines.push({
      description: String((l && l.description) || '').trim(),
      amount: amt,
      expense_account: (l && l.expense_account) || null,
      vat_code: (l && l.vat_code) || null,
      reverse_charge: !!(l && l.reverse_charge),
      needs_review: false,
    });
  }

  // Duplicate line descriptions with different amounts (§3.3)
  const descMap = {};
  for (const l of validLines) {
    if (!l.description) continue;
    if (descMap[l.description] !== undefined && descMap[l.description] !== l.amount) {
      flags.push('duplicate_line_description');
      l.needs_review = true;
    }
    descMap[l.description] = l.amount;
  }

  // ── Vendor match — deterministic, not LLM-judged (§3.3) ──
  const partnerNameRaw = String(parsed.partner_name_raw || '').trim();
  let partnerId = parsed.partner_id || null;
  let needsNewPartner = false;

  // If the model proposed a partner_id, validate it against the partner list
  if (partnerId) {
    const partner = (ctx.partners || []).find((v) => v.partner_id === partnerId);
    if (!partner) {
      // Proposed partner_id doesn't exist in this company — treat as no match
      partnerId = null;
    } else if (partnerNameRaw) {
      const sim = trigramSimilarity(partnerNameRaw, partner.name);
      if (sim < VENDOR_MATCH_AMBIGUOUS) {
        // Below threshold — treat as no match
        partnerId = null;
      } else if (sim < VENDOR_MATCH_CLEAR) {
        // Ambiguous — keep partner_id but flag
        flags.push('ambiguous_partner_match');
      }
      // ≥ CLEAR: accept silently
    }
  }

  // If no partner_id matched, try matching partner_name_raw against the list
  if (!partnerId && partnerNameRaw) {
    const candidates = (ctx.partners || []).map((v) => ({ name: v.name, partner_id: v.partner_id }));
    const fuzzy = findFuzzyMatch(partnerNameRaw, candidates, VENDOR_MATCH_AMBIGUOUS);
    if (fuzzy && fuzzy.similarity >= VENDOR_MATCH_CLEAR) {
      partnerId = fuzzy.candidate.partner_id;
    } else if (fuzzy && fuzzy.similarity >= VENDOR_MATCH_AMBIGUOUS) {
      partnerId = fuzzy.candidate.partner_id;
      flags.push('ambiguous_partner_match');
    } else {
      // No match at all — needs new partner
      needsNewPartner = true;
    }
  }

  if (!partnerId && !partnerNameRaw) {
    needsNewPartner = true;
  }

  // Default expense_account to partner's default if matched (§3.1)
  if (partnerId) {
    const partner = (ctx.partners || []).find((v) => v.partner_id === partnerId);
    if (partner && partner.default_expense_account) {
      for (const l of validLines) {
        if (!l.expense_account) {
          l.expense_account = partner.default_expense_account;
        }
      }
    }
    // The supplier's usual cost center.
    if (partner && partner.default_cost_center) {
      for (const l of validLines) l.cost_center = partner.default_cost_center;
    }
  }

  // ── Totals: sum(lines) vs total_stated (§3.3) ──
  const totalComputed = validLines.reduce((s, l) => s + l.amount, 0);
  const tolerance = _extractionTolerance(companySettings);
  if (Math.abs(totalComputed - totalStated) > tolerance) {
    flags.push('total_mismatch');
    validLines.forEach((l) => { l.needs_review = true; });
  }

  // ── VAT code validation (§3.3) ──
  const validVatCodes = new Set((ctx.vatCodes || []).map((v) => v.vat_code));
  let reverseChargeDetected = false;
  for (const l of validLines) {
    if (l.reverse_charge) {
      reverseChargeDetected = true;
      l.vat_code = null; // RC lines never carry a vat_code
      l.needs_review = true;
    } else if (l.vat_code && !validVatCodes.has(l.vat_code)) {
      // Proposed vat_code doesn't exist — leave unset and flag
      l.vat_code = null;
      l.needs_review = true;
    }
  }
  if (reverseChargeDetected) {
    flags.push('reverse_charge_detected');
  } else {
    // Check if any line is missing a vat_code and no RC was detected
    const missingVat = validLines.some((l) => !l.vat_code && !l.reverse_charge);
    if (missingVat) {
      flags.push('no_vat_code_detected');
    }
  }

  // ── Gross→net conversion (bill-extraction-spec §3.3/§4.2, mirroring
  // journal-document-extraction-spec §3.3): the prompt instructs the model
  // to report line amounts as printed, including tax (gross). bills.js
  // treats lines[].amount as net and computes VAT on top (p2-4a-vat-unify-
  // spec §1.4). Failing to convert means VAT is computed on an already-
  // tax-inclusive figure — double-counting the tax. The totals check above
  // (line ~872) already ran against the original gross amounts, so
  // total_computed retains the gross sum for the audit cross-check.
  //
  // We now preserve BOTH the original printed (gross) amount and the
  // computed net amount on each line, so downstream code (processBill,
  // bill.create mapping) can choose the correct field:
  //   gross_amount — tax-inclusive figure as printed on the invoice
  //   net_amount   — gross / (1 + rate), rounded to 2 decimals
  const vatRateMap = {};
  for (const v of (ctx.vatCodes || [])) {
    vatRateMap[v.vat_code] = Number(v.rate);
  }
  for (const l of validLines) {
    l.gross_amount = l.amount; // preserve original printed (gross) amount
    if (l.vat_code && vatRateMap[l.vat_code] !== undefined) {
      const r = vatRateMap[l.vat_code];
      l.net_amount = Math.round((l.amount / (1 + r)) * 100) / 100;
    } else {
      l.net_amount = l.amount; // gross = net when no VAT applies
    }
  }

  // ── Confidence derivation (§3.3): flag count, not self-reported ──
  const confidence = _confidenceFromFlags(flags);

  return {
    ok: true,
    confidence,
    data: {
      partner_id: partnerId,
      partner_name_raw: partnerNameRaw || '(unknown)',
      needs_new_partner: needsNewPartner,
      currency: String(currency),
      invoice_number: parsed.invoice_number || null,
      invoice_date: invoiceDate,
      due_date: parsed.due_date || null,
      lines: validLines,
      total_stated: totalStated,
      total_computed: Math.round(totalComputed * 100) / 100,
      vat_amount_stated: parsed.vat_amount_stated != null ? Number(parsed.vat_amount_stated) : null,
      doc_type: isCreditDoc ? 'credit_note' : 'bill',
      credits_invoice_number: isCreditDoc ? (parsed.credits_invoice_number || null) : null,
      payment_reference: parsed.payment_reference || null,
      pay_to: (parsed.pay_to_bankgiro || parsed.pay_to_plusgiro || parsed.pay_to_iban)
        ? { bankgiro: parsed.pay_to_bankgiro || null, plusgiro: parsed.pay_to_plusgiro || null, iban: parsed.pay_to_iban || null }
        : null,
    },
    flags,
    raw_model_output: rawOutput,
  };
}

/**
 * Check for an existing non-voided bill matching (partner_id, invoice_number,
 * total_stated) for this company (spec §6). When partner_id is null, falls
 * back to (partner_name_raw, invoice_number, total_stated). Returns the
 * existing bill_id if a duplicate is found, or null.
 */
async function _checkDuplicate(companyId, result) {
  const d = result.data;
  if (!d) return null;
  const total = d.total_stated;
  const invNum = d.invoice_number;
  if (!invNum) return null; // can't check duplicates without an invoice number

  try {
    if (d.partner_id) {
      const rows = await query(
        `SELECT bill_id FROM bills
         WHERE company_id = @cid AND partner_id = @vid
           AND vendor_ref = @invNum AND amount = @total
           AND status != 'void' AND COALESCE(doc_type, 'bill') = @docType
         LIMIT 1`,
        { cid: companyId, vid: d.partner_id, invNum, total, docType: d.doc_type || 'bill' }
      );
      if (rows.length > 0) return rows[0].bill_id;
    } else {
      // partner_id null — fall back to partner_name_raw (spec §6)
      const rows = await query(
        `SELECT bill_id FROM bills
         WHERE company_id = @cid AND partner_name = @vname
           AND vendor_ref = @invNum AND amount = @total
           AND status != 'void' AND COALESCE(doc_type, 'bill') = @docType
         LIMIT 1`,
        { cid: companyId, vname: d.partner_name_raw, invNum, total, docType: d.doc_type || 'bill' }
      );
      if (rows.length > 0) return rows[0].bill_id;
    }
  } catch (e) {
    warn(`bill dedup check failed: ${e.message}`);
  }
  return null;
}

/**
 * Extract structured bill data from a single attachment (spec §1-§5).
 *
 * Pipeline:
 *   1. Read document (PDF text extraction per-page, or image base64)
 *   2. Build company financial context
 *   3. Build system prompt
 *   4. Call LLM (same endpoint for text and image)
 *   5. Deterministic validation (§3.3)
 *
 * Returns an ExtractionResult (§4.1). Hard failures return ok:false with a
 * reason for input_rejections. Never throws to processBill.
 */
/**
 * Shared document-extraction pipeline (#310) for bill extraction
 * (bill-extraction-spec) and journal document extraction
 * (journal-document-extraction-spec), which used to be two copies of the
 * same steps: no-LLM hard failure (§5.1), context + prompt build (§2.2),
 * text-vs-image document read with scanned-PDF rasterization (§2.1), the
 * OpenAI-compatible LLM call (§3.2), response parsing, then the
 * document-specific deterministic validation (§3.3).
 *
 * spec: { label, buildContext(companyId, agentEmail), buildPrompt(context),
 *         summarizeContext(context) → prompt_snapshot.context,
 *         imageInstruction, validate(parsed, context, companySettings) }
 */
async function _extractDocument(spec, att, payload, companySettings, companyId, agentEmail) {
  const kind = spec.label;
  const filename = payload.filename || att.filename || '(unknown)';
  const ct = (att.contentType || '').toLowerCase();
  const isPdf = ct === 'application/pdf' || /\.pdf$/i.test(filename);
  const isImage = ct === 'image/jpeg' || ct === 'image/png'
    || /\.(jpe?g|png)$/i.test(filename);
  companySettings = companySettings || {};

  // ── Hard failure: no LLM configured (§5.1) ──
  // A picture can be read with only the vision model set (#321).
  if (!companySettings.llm_endpoint_url && !(isImage && companySettings.llm_vision_endpoint_url)) {
    warn(`${kind} ${filename}: no llm_endpoint_url configured`);
    return { ok: false, reason: 'no_llm_configured', detail: 'No LLM endpoint configured',
             raw_model_output: null };
  }

  // ── Build context (§2.2) ──
  const context = await spec.buildContext(companyId, agentEmail);
  const systemPrompt = spec.buildPrompt(context);
  const temperature = parseFloat(companySettings.llm_temperature || '0.1');
  const url = companySettings.llm_endpoint_url;
  const apiKey = companySettings.llm_api_key || '';
  const model = companySettings.llm_model || 'default';

  // ── Document read: determine text vs image path (§2.1) ──
  let useImage = isImage; // images always go image path
  let extractedText = '';
  let pdfParser = null; // kept open across the text check so a scanned PDF can be rasterized below

  if (isPdf) {
    try {
      const { pages, parser } = await _readPdfPages(att.buffer);
      pdfParser = parser;
      // Per-page check (spec §2.1): if any page is below threshold, treat
      // the entire document as image-based.
      const allPagesTextNative = pages.length > 0 && pages.every((p) => p.text.length >= PDF_TEXT_PAGE_THRESHOLD);
      if (allPagesTextNative) {
        extractedText = pages.map((p) => p.text).join('\n\n');
        useImage = false;
      } else {
        useImage = true;
        warn(`${kind} ${filename}: PDF has a page below ${PDF_TEXT_PAGE_THRESHOLD} chars — treating as scanned`);
      }
    } catch (e) {
      warn(`${kind} ${filename}: pdf-parse failed: ${e.message} — trying image path`);
      useImage = true;
    }
  }

  // ── LLM call (§3.2) ──
  // Pictures and scanned PDFs go to the vision model when one is set in
  // Settings → AI (#321, 2026-12-08: the vision fields were never
  // read, so a text-only main model rejected every photo). Each vision field
  // falls back to the main one; the main key is reused only for the same
  // endpoint, never sent to a different provider.
  const vEndpoint = companySettings.llm_vision_endpoint_url || '';
  const visionUrl = vEndpoint || url;
  const visionModel = companySettings.llm_vision_model || model;
  const visionKey = companySettings.llm_vision_api_key
    || (!vEndpoint || vEndpoint === url ? apiKey : '');
  if (useImage && !visionUrl) {
    return { ok: false, reason: 'no_llm_configured', detail: 'No vision or LLM endpoint configured for a picture', raw_model_output: null };
  }
  const promptSnapshot = {
    system_prompt: systemPrompt,
    context: spec.summarizeContext(context),
    model: useImage ? visionModel : model,
    endpoint: useImage ? visionUrl : url,
    temperature,
    content_type: useImage ? 'image' : 'text',
  };

  let response;
  try {
    if (useImage) {
      // Image path: a scanned PDF is rasterized to real PNG pages first (§2.1,
      // issue #139) — vision endpoints that only accept JPEG/PNG reject a PDF
      // relabeled with an image mime type. A genuine image attachment is sent
      // as-is.
      let imageBuffers = [];
      let mimeType = att.contentType || 'application/octet-stream';
      if (isPdf && pdfParser) {
        imageBuffers = await _rasterizePdfPages(pdfParser);
        mimeType = 'image/png';
      } else if (att.buffer) {
        imageBuffers = [att.buffer];
      }
      if (imageBuffers.length === 0) {
        warn(`${kind} ${filename}: no extractable content (not text, not image with buffer)`);
        return { ok: false, reason: 'extraction_failed', detail: 'No extractable content',
                 raw_model_output: null, prompt_snapshot: promptSnapshot };
      }
      const imageBlocks = imageBuffers.map((buf) => ({
        type: 'image_url',
        image_url: { url: `data:${mimeType};base64,${buf.toString('base64')}` },
      }));
      response = await fetch(`${visionUrl.replace(/\/v1\/?$/, '')}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(visionKey ? { 'Authorization': `Bearer ${visionKey}` } : {}),
        },
        body: JSON.stringify({
          model: visionModel,
          messages: [
            systemMessage(visionModel, systemPrompt),
            { role: 'user', content: [
              { type: 'text', text: spec.imageInstruction },
              ...imageBlocks,
            ] },
          ],
          temperature,
          response_format: { type: 'json_object' },
        }),
      });
    } else if (extractedText) {
      // Text path: send extracted text as plain string
      response = await fetch(`${url.replace(/\/v1\/?$/, '')}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model,
          messages: [
            systemMessage(model, systemPrompt),
            { role: 'user', content: extractedText },
          ],
          temperature,
          response_format: { type: 'json_object' },
        }),
      });
    } else {
      // No text extracted and not an image with buffer — can't proceed
      warn(`${kind} ${filename}: no extractable content (not text, not image with buffer)`);
      return { ok: false, reason: 'extraction_failed', detail: 'No extractable content',
               raw_model_output: null, prompt_snapshot: promptSnapshot };
    }
  } catch (e) {
    // LLM call error (§5.1): timeout, network, etc.
    warn(`${kind} ${filename}: LLM call failed: ${e.message}`);
    return { ok: false, reason: 'extraction_failed', detail: e.message,
             raw_model_output: null, prompt_snapshot: promptSnapshot };
  } finally {
    if (pdfParser) {
      try { await pdfParser.destroy(); } catch (_) { /* best-effort cleanup */ }
    }
  }

  // ── Parse LLM response ──
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    warn(`${kind} ${filename}: LLM HTTP ${response.status}: ${body.slice(0, 200)}`);
    return { ok: false, reason: 'extraction_failed', detail: `LLM HTTP ${response.status} (${useImage ? 'vision model ' + visionModel : 'model ' + model})`,
             raw_model_output: { http_status: response.status, body: body.slice(0, 500) },
             prompt_snapshot: promptSnapshot };
  }

  let llmData;
  try {
    llmData = await response.json();
  } catch (e) {
    warn(`${kind} ${filename}: LLM returned non-JSON envelope: ${e.message}`);
    return { ok: false, reason: 'extraction_failed', detail: 'Non-JSON response envelope',
             raw_model_output: null, prompt_snapshot: promptSnapshot };
  }

  const content = llmData?.choices?.[0]?.message?.content;
  if (!content) {
    warn(`${kind} ${filename}: empty LLM response`);
    return { ok: false, reason: 'extraction_failed', detail: 'Empty LLM response',
             raw_model_output: llmData, prompt_snapshot: promptSnapshot };
  }

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (e) {
    warn(`${kind} ${filename}: non-JSON content: ${content.slice(0, 200)}`);
    return { ok: false, reason: 'extraction_failed', detail: 'Non-JSON content from LLM',
             raw_model_output: { raw_content: content.slice(0, 1000) },
             prompt_snapshot: promptSnapshot };
  }

  // ── Deterministic validation (§3.3) ──
  const result = spec.validate(parsed, context, companySettings);
  result.prompt_snapshot = promptSnapshot;
  return result;
}

const BILL_EXTRACTION = {
  label: 'bill',
  buildContext: (companyId, agentEmail) => buildBillExtractionContext(companyId, agentEmail),
  buildPrompt: (context) => buildBillExtractionPrompt(context),
  summarizeContext: (context) => ({
    partner_count: (context.vendors || []).length,
    expense_account_count: (context.expenseAccounts || []).length,
    vat_code_count: (context.vatCodes || []).length,
    currency: context.currency,
    jurisdiction: context.jurisdiction,
  }),
  imageInstruction: 'Extract the bill data from this document.',
  validate: (parsed, context, companySettings) => _validateExtraction(parsed, context, companySettings),
};

async function extractBillData(att, payload, companySettings, companyId, agentEmail) {
  return _extractDocument(BILL_EXTRACTION, att, payload, companySettings, companyId, agentEmail);
}

/**
 * Process a bill attachment event (spec §1, §4.2, §5, §6).
 * Called from processEvent when entityType='bill'. Maps the ExtractionResult
 * to bill.create (status='draft') or input_rejections. Never throws.
 */
async function processBill(ev, companyId, agentEmail, companySettings) {
  const attachmentId = ev.entity_id;
  let att;
  try {
    att = await fetchAttachment(attachmentId);
  } catch (e) {
    err(`bill ${attachmentId}: fetch failed: ${e.message}`);
    return;
  }
  const payload = { entityId: attachmentId, filename: att.filename, contentType: att.contentType };

  const result = await extractBillData(att, payload, companySettings, companyId, agentEmail);

  // ── Hard failure → input_rejections (§5.1) ──
  if (!result.ok) {
    const reason = result.reason || 'extraction_failed';
    const detail = result.detail || 'Unknown extraction failure';
    warn(`bill ${attachmentId}: hard failure — ${reason}: ${detail}`);
    try {
      await _dispatchAction('input_rejection.create', {
        statement_id: attachmentId,
        statement_date: new Date().toISOString().substring(0, 10),
        rejected_lines: [{ reason: `${reason}: ${detail}`, raw: JSON.stringify(result.raw_model_output || {}).slice(0, 4000) }],
      }, companyId, agentEmail);
      log(`bill ${attachmentId}: input_rejection created (${reason})`);
    } catch (e) {
      err(`bill ${attachmentId}: input_rejection.create failed: ${e.message}`);
    }
    return;
  }

  // ── Duplicate detection (§6) ──
  const dupBillId = await _checkDuplicate(companyId, result);
  if (dupBillId) {
    if (!result.flags.includes('possible_duplicate')) {
      result.flags.push('possible_duplicate');
    }
    log(`bill ${attachmentId}: possible duplicate of bill ${dupBillId} — flagging`);
    // Still create the draft; the flag surfaces it for review.
  }

  // ── Map ExtractionResult.data → bill.create draft (§4.2) ──
  const d = result.data;
  const firstLine = (d.lines && d.lines[0]) || {};
  // A credit note that cites an invoice number is linked to that bill (same
  // vendor, not void) so approving it applies the credit (spec §4/§7).
  let creditsBillId = null;
  if (d.doc_type === 'credit_note' && d.credits_invoice_number) {
    try {
      const hit = await query(
        `SELECT bill_id FROM bills WHERE company_id = @cid AND vendor_ref = @ref AND COALESCE(doc_type, 'bill') = 'bill' AND status != 'void'
           AND (${d.partner_id ? 'partner_id = @pid' : 'LOWER(partner_name) = LOWER(@pname)'}) ORDER BY date DESC LIMIT 1`,
        { cid: companyId, ref: d.credits_invoice_number, pid: d.partner_id, pname: d.partner_name_raw }
      );
      if (hit.length) creditsBillId = hit[0].bill_id;
    } catch (e) { warn(`bill ${attachmentId}: credit note bill lookup failed: ${e.message}`); }
  }
  const bill = {
    doc_type: d.doc_type === 'credit_note' ? 'credit_note' : 'bill',
    credits_bill_id: creditsBillId,
    // Where and how to pay, as printed (2026-12-02). The server checks the
    // OCR and compares pay_to with the vendor's stored details (warnings).
    payment_reference: d.payment_reference || null,
    pay_to: d.pay_to || null,
    partner_id: d.partner_id || null,
    partner_name: d.partner_name_raw || null,
    vendor_ref: d.invoice_number || null,
    date: d.invoice_date,
    due_date: d.due_date || d.invoice_date, // default due to invoice date if not printed
    currency: d.currency,
    amount: d.total_stated,
    expense_account: d.lines.length === 1 ? firstLine.expense_account : null,
    ap_account: null, // server default (applyCompanyDefaults) fills it
    vat_code: d.lines.length === 1 ? firstLine.vat_code : null,
    vat_amount: 0, // drafts store the bill-level stated VAT in vat_amount_stated (below)
    vat_amount_stated: d.vat_amount_stated || null,
    description: null,
    lines: d.lines.map((l) => ({
      description: l.description,
      amount: l.net_amount,
      expense_account: l.expense_account,
      vat_code: l.vat_code,
      cost_center: l.cost_center || null,
      needs_review: l.needs_review,
    })),
    _source_attachment_id: payload.entityId || null,
    _source_filename: payload.filename || att.filename || null,
    _extraction_meta: {
      model: companySettings.llm_model || 'default',
      confidence: result.confidence,
      flags: result.flags,
      raw_model_output: result.raw_model_output,
      prompt_snapshot: result.prompt_snapshot,
      total_computed: d.total_computed,
      pending_vendor_proposal_id: d.needs_new_partner ? null : undefined,
    },
  };

  bill.bill_id = payload.entityId || null; // preserve attachment link (spec §4.2)

  let billResult = null;
  try {
    billResult = await _dispatchAction('bill.create', { bill }, companyId, agentEmail);
    log(`bill ${attachmentId}: draft created (bill_id=${billResult && billResult.bill_id || '?'}, confidence=${result.confidence}, flags=[${result.flags.join(',') || 'none'}])`);
  } catch (e) {
    err(`bill ${attachmentId}: bill.create failed: ${e.message}`);
    return;
  }

  // ── Write _extraction_meta to side table (§4.2) ──
  // Column is pending_vendor_proposal_id, as in db/schema.sql. The #265
  // vendor→partner rename changed it here but not in the schema, so every
  // insert failed (logged as a warning) from then until 2026-12-01.
  if (billResult && billResult.bill_id) {
    try {
      const meta = bill._extraction_meta;
      await exec(
        `INSERT INTO bill_extraction_meta
           (bill_id, company_id, model, confidence, flags, raw_model_output, prompt_snapshot, pending_vendor_proposal_id, created_at)
         VALUES
           (@billId, @companyId, @model, @confidence, @flags, @rawOutput, @promptSnapshot, @pendingVendorProposal, @now)`,
        {
          billId: billResult.bill_id,
          companyId,
          model: meta.model,
          confidence: meta.confidence,
          flags: JSON.stringify(meta.flags || []),
          rawOutput: JSON.stringify(meta.raw_model_output || {}),
          promptSnapshot: JSON.stringify(meta.prompt_snapshot || {}),
          pendingVendorProposal: meta.pending_vendor_proposal_id || null,
          now: new Date().toISOString(),
        }
      );
    } catch (e) {
      warn(`bill ${attachmentId}: bill_extraction_meta insert failed: ${e.message}`);
    }
  }

  // ── Partner-proposal-spec §6.2: Trigger B — partner.propose after bill.create ──
  // When needs_new_partner is true, the existing partner proposal flow handles
  // surfacing the new-partner decision via the unified Inbox (partner-proposal-spec
  // §6.2 Trigger B). This spec's §11.1 retracts the vendor_proposals table —
  // partner.propose / partner_proposals is the sole mechanism.
  if (billResult && d.needs_new_partner && d.partner_name_raw) {
    try {
      const suggestedVatCode = d.lines.length === 1 ? firstLine.vat_code
        : (d.lines.find((l) => l.vat_code) || {}).vat_code || null;
      await _maybeProposePartner({
        companyId, agentEmail,
        name: d.partner_name_raw,
        default_expense_account: d.lines.length === 1 ? firstLine.expense_account : null,
        suggested_vat_code: suggestedVatCode,
        source_bill_id: billResult.bill_id,
        source_description: null,
        evidence: [{
          type: 'bill_extraction',
          bill_id: billResult.bill_id,
          filename: att.filename,
          model: bill._extraction_meta?.model,
          confidence: bill._extraction_meta?.confidence,
          flags: bill._extraction_meta?.flags,
          raw_model_output: bill._extraction_meta?.raw_model_output,
        }],
      });
    } catch (partnerErr) {
      warn(`bill ${attachmentId}: partner.propose trigger failed: ${partnerErr.message}`);
    }
  }
}

// Test-only injection of dispatchAction / fetchAttachment (no production use;
// production wiring is via startAgentLoop, which sets both). Used by the
// bill-extraction contract tests so they don't need a live DB / timer.
function _setLoopDeps({ dispatchAction, fetchAttachmentFn } = {}) {
  if (dispatchAction !== undefined) _dispatchAction = dispatchAction;
  if (fetchAttachmentFn !== undefined) _fetchAttachmentFn = fetchAttachmentFn;
}

module.exports.processBill = processBill;
module.exports.extractBillData = extractBillData;
module.exports.buildBillExtractionPrompt = buildBillExtractionPrompt;
module.exports.buildBillExtractionContext = buildBillExtractionContext;
module.exports._validateExtraction = _validateExtraction;
module.exports._checkDuplicate = _checkDuplicate;
module.exports._setLoopDeps = _setLoopDeps;

// ── Journal document extraction (journal-document-extraction-spec, 2026-08-24) ──

/**
 * Build the company financial context for journal document extraction
 * (spec §2.2). Loads ALL postable accounts (not just expense-type — a
 * document-sourced journal entry can touch any account), VAT codes,
 * company currency + jurisdiction, and the defaultCashAccount (§7).
 * Modeled on buildBillExtractionContext.
 */
async function buildJournalExtractionContext(companyId, agentEmail) {
  const ctx = { accounts: [], vatCodes: [], currency: null, jurisdiction: null, defaultCashAccount: null };

  // All postable accounts (spec §2.2 — not filtered to Expense type).
  // Same dedup ROW_NUMBER pattern as buildBillExtractionContext.
  try {
    ctx.accounts = await query(
      `SELECT account_code, account_name, account_type
       FROM (
         SELECT *, ROW_NUMBER() OVER(PARTITION BY account_code ORDER BY created_at DESC) AS rn
         FROM accounts WHERE company_id = @cid
       ) t WHERE rn = 1 AND is_active = TRUE
       ORDER BY account_code`,
      { cid: companyId }
    ) || [];
  } catch (e) { warn(`journal context: accounts query failed: ${e.message}`); }

  // VAT/GST codes: code, rate, reverse-charge flag — same shape as bill extraction.
  try {
    if (_dispatchAction) {
      ctx.vatCodes = await _dispatchAction('vat.codes.list', {}, companyId, agentEmail) || [];
    }
  } catch (e) { warn(`journal context: vat.codes.list failed: ${e.message}`); }

  // Company currency + jurisdiction
  try {
    const coRows = await query(
      `SELECT currency, jurisdiction FROM (
         SELECT *, ROW_NUMBER() OVER(PARTITION BY company_id ORDER BY created_at DESC) AS rn
         FROM companies WHERE company_id = @cid
       ) t WHERE rn = 1`,
      { cid: companyId }
    );
    if (coRows.length > 0) {
      ctx.currency = coRows[0].currency;
      ctx.jurisdiction = coRows[0].jurisdiction;
    }
  } catch (e) { warn(`journal context: company query failed: ${e.message}`); }

  // defaultCashAccount (§7): the account flagged default_role='Cash'
  try {
    const cashRows = await query(
      `SELECT account_code FROM accounts
       WHERE company_id = @cid AND default_role = 'Cash' AND is_active = TRUE
       LIMIT 1`,
      { cid: companyId }
    );
    if (cashRows.length > 0) ctx.defaultCashAccount = cashRows[0].account_code;
  } catch (e) { warn(`journal context: default cash account query failed: ${e.message}`); }

  return ctx;
}

/**
 * Build the system prompt for journal document extraction (spec §3.1).
 * The core instruction: read the GROSS total, identify VAT code, do NOT
 * compute net (that's deterministic in code). Suggest expense account
 * for debit, payment account for credit ONLY if document indicates one.
 */
function buildJournalExtractionPrompt(context) {
  const ctx = context || {};
  const coaLines = (ctx.accounts || [])
    .map((a) => `${a.account_code} ${a.account_name}`)
    .join('\n');
  const vatLines = (ctx.vatCodes || [])
    .map((v) => `${v.vat_code} ${(Number(v.rate) * 100).toFixed(0)}%${v.is_reverse_charge ? ' (reverse charge)' : ''}`)
    .join('\n');
  const currency = ctx.currency || '(unknown)';
  const jurisdiction = ctx.jurisdiction || '(unknown)';
  const defaultCash = ctx.defaultCashAccount || '(none configured)';

  return `You are a bookkeeping assistant. Extract journal-entry data from the receipt/invoice/document below.
Return a JSON object with exactly these fields:

  gross_total     — the GROSS total actually paid (cash outflow), tax-inclusive (number)
  date            — document date, ISO YYYY-MM-DD (string)
  printed_net     — printed net subtotal if the document shows one (number | null)
  printed_vat     — printed VAT/tax amount if the document shows one (number | null)
  lines           — array of line items, each:
    {
      description,     — line description as printed (string)
      gross_amount,     — line gross amount, tax-inclusive (number)
      expense_account,  — best-guess account code from the chart of accounts below (string | null)
      vat_code,         — VAT code from the list below if applicable (string | null)
      reverse_charge,   — true if this line carries reverse-charge language (boolean)
      counterparty,     — merchant/counterparty name if visible (string | null, optional)
      payment_account   — credit-side account code ONLY if the document explicitly indicates a payment source, e.g. "paid by card ending 1234" or a named bank account (string | null, optional)
    }

Rules:
- Read the GROSS total actually paid — the cash-outflow figure, tax-inclusive.
- Identify the VAT code from the list below. Recognize reverse-charge language ("Reverse charge", "Omvänd betalningsskyldighet") as a distinct case — set reverse_charge: true and leave vat_code null.
- Do NOT compute the net amount. The net is computed deterministically in code from the matched VAT code's rate. Never divide or subtract tax yourself.
- Suggest an expense (or other appropriate) account for the debit side from the chart of accounts.
- Suggest a credit-side (payment) account ONLY if the document itself indicates one (e.g. "paid by card ending 1234", a named bank account). Otherwise leave payment_account null — the system falls back to the default cash account.
- If the document shows a printed net subtotal and a printed VAT amount, report both (printed_net, printed_vat) for cross-checking. If not shown, set both to null.
- Amounts are numbers, not strings. Do not omit lines.
- All lines share the same document date.

Company currency: ${currency}
Jurisdiction: ${jurisdiction}
Default cash account (used when document doesn't indicate a payment source): ${defaultCash}

Chart of accounts (code name):
${coaLines || '(none)'}

VAT codes (code rate):
${vatLines || '(none)'}`;
}

/**
 * Deterministic validation of the LLM-parsed journal extraction output
 * (spec §3.3). Computes net from gross + VAT rate, cross-checks stated
 * totals, constructs balanced debit/credit lines, and derives confidence
 * from flag count. The model's own confidence (if any) is discarded.
 */
function _validateJournalExtraction(parsed, context, companySettings) {
  const flags = [];
  const ctx = context || {};
  companySettings = companySettings || {};

  // ── Hard-failure checks (§5.1) ──

  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, reason: 'extraction_failed', detail: 'LLM returned non-object', raw_model_output: parsed };
  }

  const grossTotal = Number(parsed.gross_total);
  if (!isFinite(grossTotal) || grossTotal == null || grossTotal <= 0) {
    return { ok: false, reason: 'missing_critical_data', detail: 'No extractable gross total', raw_model_output: parsed };
  }

  const date = parsed.date;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { ok: false, reason: 'missing_critical_data', detail: 'No extractable date', raw_model_output: parsed };
  }

  const rawLines = Array.isArray(parsed.lines) ? parsed.lines : [];
  if (rawLines.length === 0) {
    return { ok: false, reason: 'missing_critical_data', detail: 'Zero valid line items', raw_model_output: parsed };
  }

  // ── Build lookup tables from context ──
  const validAccounts = new Set((ctx.accounts || []).map((a) => a.account_code));
  const vatRateMap = {};
  for (const v of (ctx.vatCodes || [])) {
    vatRateMap[v.vat_code] = Number(v.rate);
  }

  // ── Line-level validation (§3.3) ──
  const lineItems = [];
  let reverseChargeDetected = false;
  let noCashSignal = true; // becomes false if any line states a payment_account

  for (let i = 0; i < rawLines.length; i++) {
    const l = rawLines[i];
    const grossAmount = Number(l && l.gross_amount);
    if (!isFinite(grossAmount) || grossAmount == null || grossAmount <= 0) {
      return { ok: false, reason: 'missing_critical_data', detail: `Line ${i + 1} gross amount invalid: ${l && l.gross_amount}`, raw_model_output: parsed };
    }

    // One date per document (§3.3): differing per-line dates = hard failure
    const lineDate = l && l.date ? String(l.date) : date;
    if (lineDate !== date) {
      return { ok: false, reason: 'missing_critical_data', detail: `Line ${i + 1} date (${lineDate}) differs from document date (${date})`, raw_model_output: parsed };
    }

    // Account validation (§3.3): debit account should exist in chart of accounts
    const expenseAccount = (l && l.expense_account) || null;
    if (!expenseAccount || !validAccounts.has(expenseAccount)) {
      return { ok: false, reason: 'missing_critical_data', detail: `Line ${i + 1} expense account not in chart of accounts: ${expenseAccount}`, raw_model_output: parsed };
    }

    // VAT code validation: must exist in the supplied list
    let vatCode = (l && l.vat_code) || null;
    const reverseCharge = !!(l && l.reverse_charge);

    if (reverseCharge) {
      reverseChargeDetected = true;
      vatCode = null; // RC lines never carry a vat_code
    } else if (vatCode && vatRateMap[vatCode] === undefined) {
      // Proposed vat_code doesn't exist — leave unset
      vatCode = null;
    }

    const paymentAccount = (l && l.payment_account) || null;
    if (paymentAccount) noCashSignal = false;

    lineItems.push({
      description: String((l && l.description) || '').trim(),
      gross_amount: grossAmount,
      expense_account: expenseAccount,
      vat_code: vatCode,
      reverse_charge: reverseCharge,
      counterparty: (l && l.counterparty) || null,
      payment_account: paymentAccount,
    });
  }

  // ── VAT-related flags ──
  if (reverseChargeDetected) {
    flags.push('reverse_charge_detected');
  }
  const missingVat = lineItems.some((l) => !l.vat_code && !l.reverse_charge);
  if (missingVat) {
    flags.push('no_vat_code_detected');
  }

  // ── Net computation (§3.3): deterministic, from the matched code's rate ──
  // net_i = round(g_i / (1 + r_i), 2) when VAT code applies, net_i = g_i when no code
  for (const l of lineItems) {
    if (l.vat_code && vatRateMap[l.vat_code] !== undefined) {
      const r = vatRateMap[l.vat_code];
      l.net = Math.round((l.gross_amount / (1 + r)) * 100) / 100;
    } else {
      l.net = l.gross_amount;
    }
  }

  // ── Tolerance (reuse bill extraction's setting) ──
  const tolerance = _extractionTolerance(companySettings);

  // ── Cross-check: Σ(g_i) vs printed grand total (§3.3 multi-line) ──
  const sumGross = lineItems.reduce((s, l) => s + l.gross_amount, 0);
  if (Math.abs(sumGross - grossTotal) > tolerance) {
    flags.push('total_mismatch');
  }

  // ── Cross-check: printed net vs computed net (§3.3) ──
  const printedNet = parsed.printed_net != null ? Number(parsed.printed_net) : null;
  if (printedNet != null && isFinite(printedNet)) {
    const computedNet = lineItems.reduce((s, l) => s + l.net, 0);
    if (Math.abs(computedNet - printedNet) > tolerance) {
      flags.push('stated_vat_mismatch');
    }
  }

  // ── Cash account resolution (§3.3, §7) ──
  // Use payment_account from any line if stated, else defaultCashAccount
  let cashAccount = null;
  for (const l of lineItems) {
    if (l.payment_account) { cashAccount = l.payment_account; break; }
  }
  if (!cashAccount) {
    cashAccount = ctx.defaultCashAccount || null;
    if (cashAccount) {
      flags.push('no_cash_signal');
    }
  }
  if (!cashAccount) {
    // No payment account on document and no default Cash account configured
    return { ok: false, reason: 'missing_critical_data', detail: 'No cash/payment account available (no payment_account on document and no default Cash account configured)', raw_model_output: parsed };
  }

  // ── Balanced-line construction (§3.3) ──
  // Debit lines: one per line item, amount = computed net, vat_code attached.
  // Credit line: resolved cash account, amount = Σ(g_i) (gross), NO vat_code.
  // For multi-line: one debit per line item, ONE credit line for the sum.
  const currency = ctx.currency || null;
  const outputLines = [];

  for (const l of lineItems) {
    outputLines.push({
      account_code: l.expense_account,
      debit: l.net,
      credit: null,
      date,
      description: l.description,
      vat_code: l.vat_code || null,
      currency,
      counterparty: l.counterparty || null,
    });
  }

  outputLines.push({
    account_code: cashAccount,
    debit: null,
    credit: Math.round(sumGross * 100) / 100,
    date,
    description: 'Cash payment',
    vat_code: null,
    currency,
    counterparty: null,
  });

  // ── Confidence derivation (§3.3): flag count, not self-reported ──
  const confidence = _confidenceFromFlags(flags);

  return {
    ok: true,
    confidence,
    data: {
      lines: outputLines,
      gross_total: grossTotal,
    },
    flags,
    raw_model_output: parsed,
  };
}

/**
 * Extract structured journal-entry data from a single document attachment
 * (spec §1-§5). Pipeline mirrors extractBillData:
 *   1. Read document (PDF text per-page, or image base64)
 *   2. Build company financial context
 *   3. Build system prompt
 *   4. Call LLM (same endpoint for text and image)
 *   5. Deterministic validation (§3.3)
 *
 * Returns an ExtractionResult (§4). Hard failures return ok:false with a
 * reason for input_rejections. Never throws to processJournalDocument.
 */
const JOURNAL_EXTRACTION = {
  label: 'journal',
  buildContext: (companyId, agentEmail) => buildJournalExtractionContext(companyId, agentEmail),
  buildPrompt: (context) => buildJournalExtractionPrompt(context),
  summarizeContext: (context) => ({
    account_count: (context.accounts || []).length,
    vat_code_count: (context.vatCodes || []).length,
    currency: context.currency,
    jurisdiction: context.jurisdiction,
    default_cash_account: context.defaultCashAccount,
  }),
  imageInstruction: 'Extract the journal-entry data from this document.',
  validate: (parsed, context, companySettings) => _validateJournalExtraction(parsed, context, companySettings),
};

async function extractJournalDocumentData(att, payload, companySettings, companyId, agentEmail) {
  return _extractDocument(JOURNAL_EXTRACTION, att, payload, companySettings, companyId, agentEmail);
}

/**
 * Check for an existing non-rejected journal_proposal matching (gross_total,
 * date, company_id) within ±1 day + description similarity (spec §6).
 * Returns true if a duplicate is found, false otherwise.
 */
async function _checkJournalDuplicate(companyId, grossTotal, date, description) {
  try {
    // ±1 day window
    const d = new Date(date + 'T00:00:00Z');
    const dMinus1 = new Date(d.getTime() - 86400000).toISOString().substring(0, 10);
    const dPlus1 = new Date(d.getTime() + 86400000).toISOString().substring(0, 10);

    const rows = await query(
      `SELECT proposal_id, lines, description FROM journal_proposals
       WHERE company_id = @cid
         AND status != 'rejected'
         AND date BETWEEN @dMinus1 AND @dPlus1`,
      { cid: companyId, dMinus1, dPlus1 }
    );

    for (const r of rows) {
      // Extract the credit amount from the lines JSON — the credit line
      // carries the gross total (§3.3 balanced-line construction).
      let creditAmount = null;
      try {
        const lines = JSON.parse(r.lines);
        const creditLine = lines.find((l) => l.credit);
        if (creditLine) creditAmount = Number(creditLine.credit);
      } catch { /* skip unparseable */ }

      if (creditAmount == null) continue;
      const tol = 0.50;
      if (Math.abs(creditAmount - grossTotal) > tol) continue;

      // Description similarity check
      if (description && r.description) {
        const sim = trigramSimilarity(description, r.description);
        if (sim >= 0.70) return true;
      } else if (!description && !r.description) {
        // Both empty — amount+date match is enough
        return true;
      }
    }
  } catch (e) {
    warn(`journal dedup check failed: ${e.message}`);
  }
  return false;
}

/**
 * Process a journal document attachment event (spec §1, §4.1, §5, §6).
 * Called from processEvent when entityType='journal_proposal'. Mints a
 * proposalId client-side, extracts, dedup-checks, and calls journal.propose
 * or input_rejections. Never throws.
 */
async function processJournalDocument(ev, companyId, agentEmail, companySettings) {
  const attachmentId = ev.entity_id;
  let att;
  try {
    att = await fetchAttachment(attachmentId);
  } catch (e) {
    err(`journal ${attachmentId}: fetch failed: ${e.message}`);
    return;
  }
  const payload = { entityId: attachmentId, filename: att.filename, contentType: att.contentType };

  const result = await extractJournalDocumentData(att, payload, companySettings, companyId, agentEmail);

  // ── Hard failure → input_rejections (§5.1) ──
  if (!result.ok) {
    const reason = result.reason || 'extraction_failed';
    const detail = result.detail || 'Unknown extraction failure';
    warn(`journal ${attachmentId}: hard failure — ${reason}: ${detail}`);
    try {
      await _dispatchAction('input_rejection.create', {
        statement_id: attachmentId,
        statement_date: new Date().toISOString().substring(0, 10),
        rejected_lines: [{ reason: `${reason}: ${detail}`, raw: JSON.stringify(result.raw_model_output || {}).slice(0, 4000) }],
      }, companyId, agentEmail);
      log(`journal ${attachmentId}: input_rejection created (${reason})`);
    } catch (e) {
      err(`journal ${attachmentId}: input_rejection.create failed: ${e.message}`);
    }
    return;
  }

  // ── Duplicate detection (§6) ──
  // Query existing non-rejected journal_proposals matching (gross_total, date)
  // within ±1 day + description similarity. On match, flag but still create.
  const firstLine = (result.data.lines.find((l) => l.debit) || {});
  const dupDescription = firstLine.description || '';
  const isDup = await _checkJournalDuplicate(companyId, result.data.gross_total,
    result.data.lines[0].date, dupDescription);
  if (isDup) {
    if (!result.flags.includes('possible_duplicate')) {
      result.flags.push('possible_duplicate');
    }
    log(`journal ${attachmentId}: possible duplicate — flagging`);
  }

  // ── Mint proposalId client-side (§4.1) ──
  const proposalId = ev.entity_id; // reuse attachment's entity_id so underlag lookup works (spec §4.1)

  // ── Call journal.propose (§4.1) — same _match_meta pattern as processBill ──
  try {
    await _dispatchAction('journal.propose', {
      lines: result.data.lines,
      proposalId,
      _match_meta: {
        model: companySettings.llm_model || 'default',
        confidence: result.confidence,
        flags: result.flags,
        raw_model_output: result.raw_model_output,
        prompt_snapshot: result.prompt_snapshot,
        gross_total: result.data.gross_total,
      },
    }, companyId, agentEmail);
    log(`journal ${attachmentId}: proposal created (proposal_id=${proposalId}, confidence=${result.confidence}, flags=[${result.flags.join(',') || 'none'}])`);
  } catch (e) {
    err(`journal ${attachmentId}: journal.propose failed: ${e.message}`);
  }
}

module.exports.processJournalDocument = processJournalDocument;
module.exports.extractJournalDocumentData = extractJournalDocumentData;
module.exports.buildJournalExtractionContext = buildJournalExtractionContext;
module.exports.buildJournalExtractionPrompt = buildJournalExtractionPrompt;
module.exports._validateJournalExtraction = _validateJournalExtraction;
module.exports._checkJournalDuplicate = _checkJournalDuplicate;

// ── Event routing ────────────────────────────────────────────────────────────

async function processEvent(ev, companyId, agentEmail, companySettings) {
  let payload;
  try {
    payload = typeof ev.payload === 'string' ? JSON.parse(ev.payload) : ev.payload;
  } catch (e) {
    warn(`event ${ev.event_seq}: unparseable payload — skipped`);
    return;
  }
  if (!payload) { warn(`event ${ev.event_seq}: empty payload — skipped`); return; }

  const entityType = payload.entityType;
  log(`event ${ev.event_seq}: attachment.uploaded entityType=${entityType || '?'} filename=${payload.filename || '?'}`);

  switch (entityType) {
    case 'bank_statement':
      await processBankStatement(ev, companyId, agentEmail, companySettings);
      break;
    case 'bill':
      await processBill(ev, companyId, agentEmail, companySettings);
      break;
    case 'journal_proposal':
      await processJournalDocument(ev, companyId, agentEmail, companySettings);
      break;
    default:
      log(`event ${ev.event_seq}: unknown entityType '${entityType}' — skipped`);
  }
}

// ── §3.2: Retrospective sweep ───────────────────────────────────────────────
// Throttled (at most once per 24h per company). Scans posted journal_proposals
// for recurring description patterns that lack a mapping rule, and calls
// mapping.suggest for each qualifying pattern. Agent-only capability — a
// journal handler sees one proposal at a time and cannot detect recurrence.
const SWEEP_INTERVAL_HOURS = 24;
const SWEEP_RECURRENCE_THRESHOLD = 3;

async function retrospectiveSweep(companyId, agentEmail, companySettings) {
  // Throttle check: skip if last sweep was less than 24h ago
  const sweepSettingRows = await query(
    `SELECT value FROM settings WHERE company_id = @cid AND key = 'last_sweep_at' LIMIT 1`,
    { cid: companyId }
  );
  if (sweepSettingRows.length > 0) {
    const lastSweep = new Date(sweepSettingRows[0].value);
    const elapsed = Date.now() - lastSweep.getTime();
    if (elapsed < SWEEP_INTERVAL_HOURS * 60 * 60 * 1000) return; // not yet
  }

  log(`company ${companyId}: starting retrospective sweep`);

  // Query posted proposals (all sources — bank import descriptions are the
  // primary target, but human-entered proposals with descriptions also benefit)
  const proposals = await query(
    `SELECT proposal_id, description, lines, date
     FROM journal_proposals
     WHERE company_id = @cid AND status = 'posted'`,
    { cid: companyId }
  );

  if (proposals.length === 0) {
    await updateSweepTimestamp(companyId);
    return;
  }

  // Normalize and group by description pattern
  const groups = {}; // pattern → [{ proposal_id, account, date }]
  for (const p of proposals) {
    if (!p.description) continue;
    const pattern = normalizeDescription(p.description);
    if (!pattern) continue;

    // Extract the posted account from the lines
    let account = null;
    try {
      const lines = JSON.parse(p.lines);
      const accounts = [...new Set(lines.map((l) => l.account_code).filter(Boolean))];
      account = accounts[0] || null;
    } catch { /* skip */ }

    if (!account) continue;

    if (!groups[pattern]) groups[pattern] = [];
    groups[pattern].push({ proposal_id: p.proposal_id, account, date: p.date });
  }

  // Filter to patterns that meet the recurrence threshold and lack a rule/suggestion
  const candidates = [];
  for (const [pattern, occurrences] of Object.entries(groups)) {
    if (occurrences.length < SWEEP_RECURRENCE_THRESHOLD) continue;

    // Check for existing active rule
    const existingRules = await query(
      `SELECT mapping_id FROM bank_mappings
       WHERE company_id = @cid AND is_active = true
         AND UPPER(pattern) = UPPER(@pattern)`,
      { cid: companyId, pattern }
    );
    if (existingRules.length > 0) continue;

    // Check for pending suggestion
    const existingSuggestions = await query(
      `SELECT suggestion_id FROM mapping_suggestions
       WHERE company_id = @cid AND status = 'proposed'
         AND UPPER(description_pattern) = UPPER(@pattern)`,
      { cid: companyId, pattern }
    );
    if (existingSuggestions.length > 0) continue;

    // Determine the modal account
    const accountCounts = {};
    for (const occ of occurrences) {
      accountCounts[occ.account] = (accountCounts[occ.account] || 0) + 1;
    }
    const sorted = Object.entries(accountCounts).sort((a, b) => b[1] - a[1]);
    const modalAccount = sorted[0][0];
    const modalCount = sorted[0][1];

    // Detect inconsistency: same pattern approved to different accounts
    const isInconsistent = sorted.length > 1;
    const inconsistencyDetail = isInconsistent
      ? sorted.map(([acct, cnt]) => `${acct} (${cnt}×)`).join(', ')
      : null;

    // Determine amount_sign from the majority direction
    // (all occurrences should have the same direction for a consistent pattern)
    const amountSign = 'any'; // let the human decide at approval

    candidates.push({
      pattern,
      modalAccount,
      modalCount,
      totalOccurrences: occurrences.length,
      isInconsistent,
      inconsistencyDetail,
      amountSign,
      sampleProposalIds: occurrences.slice(0, 5).map((o) => o.proposal_id),
      dateRange: {
        earliest: occurrences.map((o) => o.date).sort()[0],
        latest: occurrences.map((o) => o.date).sort().pop(),
      },
    });
  }

  // Create a mapping suggestion for each candidate
  let created = 0;
  for (const c of candidates) {
    const evidence = [{
      type: 'retrospective_sweep',
      description: `Based on ${c.totalOccurrences} approved transactions (${c.dateRange.earliest} to ${c.dateRange.latest})`,
      approval_count: c.modalCount,
      sample_proposal_ids: c.sampleProposalIds,
      ...(c.isInconsistent ? { inconsistency: `Approved to different accounts: ${c.inconsistencyDetail}` } : {}),
    }];

    try {
      await _dispatchAction('mapping.suggest', {
        description_pattern: c.pattern,
        suggested_account: c.modalAccount,
        suggested_amount_sign: c.amountSign,
        suggested_match_type: 'contains',
        evidence,
        source_proposal_id: c.sampleProposalIds[0],
      }, companyId, agentEmail);
      created++;
    } catch (e) {
      // CONFLICT (duplicate detected by the conflict checker) is expected if
      // a rule was created between our check and our suggest — log and skip.
      if (e.code === 'CONFLICT') {
        log(`sweep: pattern '${c.pattern}' conflict — skipped`);
      } else {
        warn(`sweep: mapping.suggest failed for '${c.pattern}': ${e.message}`);
      }
    }
  }

  await updateSweepTimestamp(companyId);
  log(`company ${companyId}: retrospective sweep done — ${created} suggestion(s) created from ${candidates.length} candidate(s)`);
}

async function updateSweepTimestamp(companyId) {
  const now = new Date().toISOString();
  const existing = await query(
    `SELECT key FROM settings WHERE company_id = @cid AND key = 'last_sweep_at' LIMIT 1`,
    { cid: companyId }
  );
  if (existing.length > 0) {
    await exec(
      `UPDATE settings SET value = @val, updated_at = @now WHERE company_id = @cid AND key = 'last_sweep_at'`,
      { cid: companyId, val: now, now }
    );
  } else {
    const { bulkInsert } = require('./db');
    await bulkInsert('settings', [
      { company_id: companyId, key: 'last_sweep_at', value: now, updated_at: now }
    ]);
  }
}

/**
 * Put the jurisdiction pack's starter booking rules for `account` into
 * Inbox → New Rule as suggestions, once per account (settings
 * pack_rules_offered:<account>, set by mapping.pack_suggest). Best-effort.
 */
async function _offerPackRules(companyId, agentEmail, account, why) {
  try {
    const done = await query(`SELECT 1 FROM settings WHERE company_id = @cid AND key = @k LIMIT 1`, { cid: companyId, k: 'pack_rules_offered:' + account });
    if (done.length) return;
    const r = await _dispatchAction('mapping.pack_suggest', { statementAccount: account }, companyId, agentEmail);
    if (r && r.offered) log(`${why}: ${r.offered} starter booking rule(s) for ${account} in Inbox → New Rule`);
  } catch (e) { warn(`${why}: starter booking rules not suggested: ${e.message}`); }
}

/**
 * Accounts that already have statements but never got their starter rules —
 * statements uploaded before #326 (2026-12-10). Cheap: one query per poll;
 * a no-op once every such account is offered.
 */
async function _offerPendingPackRules(companyId, agentEmail) {
  try {
    const rows = await query(
      `SELECT DISTINCT a.statement_account AS acct FROM attachments a
       WHERE a.company_id = @cid AND a.entity_type = 'bank_statement' AND COALESCE(a.statement_account, '') <> ''
         AND NOT EXISTS (SELECT 1 FROM settings s WHERE s.company_id = a.company_id AND s.key = 'pack_rules_offered:' || a.statement_account)`,
      { cid: companyId });
    for (const r of rows) await _offerPackRules(companyId, agentEmail, r.acct, 'company ' + companyId);
  } catch (e) { /* best-effort */ }
}

async function pollCompanyOnce(companyId, agentEmail, companySettings) {
  await _offerPendingPackRules(companyId, agentEmail);
  const lastSeq = await loadCursor(companyId);
  let events;
  try {
    events = await _dispatchAction('event.list', {
      after_seq: lastSeq, type: 'attachment.uploaded', limit: 100,
    }, companyId, agentEmail);
  } catch (e) {
    err(`company ${companyId}: event.list failed: ${e.message}`);
    return 0;
  }

  for (const ev of events) {
    if (Number(ev.event_seq) > (_companyCursors[companyId] || 0)) {
      _companyCursors[companyId] = Number(ev.event_seq);
    }
    try {
      await processEvent(ev, companyId, agentEmail, companySettings);
    } catch (e) {
      err(`event ${ev.event_seq}: unhandled error: ${e.message}`);
    }
    if (_shuttingDown) break;
  }

  await saveCursor(companyId, _companyCursors[companyId] || lastSeq);

  // ── §3.2: Retrospective sweep (throttled, at most once per 24h) ──────────
  // Scans posted journal_proposals for recurring patterns that lack a mapping
  // rule, and calls mapping.suggest for each. Agent-only capability — a
  // journal handler sees one proposal at a time and cannot detect recurrence.
  if (!_shuttingDown) {
    try {
      await retrospectiveSweep(companyId, agentEmail, companySettings);
    } catch (e) {
      err(`company ${companyId}: retrospective sweep failed: ${e.message}`);
    }
  }

  return events.length;
}

async function pollOnce() {
  let companies;
  try {
    companies = await getEnabledCompanies();
  } catch (e) {
    err(`could not list enabled companies: ${e.message}`);
    return;
  }
  if (companies.length === 0) return;

  for (const { company_id: companyId } of companies) {
    if (_shuttingDown) break;
    const agentEmail = await getAgentAccount(companyId);
    if (!agentEmail) {
      warn(`company ${companyId}: agent_enabled but no agent-role account — skipping`);
      continue;
    }
    const companySettings = await getCompanySettings(companyId);
    try {
      await pollCompanyOnce(companyId, agentEmail, companySettings);
    } catch (e) {
      err(`company ${companyId}: poll error: ${e.message}`);
    }
  }
}

// ── Start / stop ────────────────────────────────────────────────────────────

/**
 * Start the agent loop. dispatchAction and fetchAttachmentFn are injected
 * by index.js to avoid circular dependencies.
 *
 * @param {function} dispatchAction — async (action, params, companyId, agentEmail) => result
 * @param {function} fetchAttachmentFn — async (attachmentId) => { contentType, filename, text, buffer }
 */
function startAgentLoop(dispatchAction, fetchAttachmentFn) {
  if (_timer) { warn('already running'); return Promise.resolve(); }
  _dispatchAction = dispatchAction;
  _fetchAttachmentFn = fetchAttachmentFn;
  _shuttingDown = false;

  // Read poll interval from first enabled company, or default
  return getEnabledCompanies().then(async (companies) => {
    let intervalMs = DEFAULT_POLL_INTERVAL_MS;
    if (companies.length > 0) {
      const s = await getCompanySettings(companies[0].company_id);
      const val = Number(s.agent_poll_interval_ms);
      if (val > 0) intervalMs = Math.floor(val);
    }

    // Run an immediate poll on startup
    pollOnce().catch((e) => err(`startup poll failed: ${e.message}`));

    _timer = setInterval(() => {
      pollOnce().catch((e) => err(`poll cycle failed: ${e.message}`));
    }, intervalMs);
    _timer.unref();

    log(`started (interval=${intervalMs}ms, companies=${companies.length})`);
  }).catch((e) => {
    err(`could not start agent loop: ${e.message}`);
  });
}

function stopAgentLoop() {
  _shuttingDown = true;
  if (_timer) { clearInterval(_timer); _timer = null; }
  log('stopped');
}

function getStatus() {
  return { running: !!_timer, cursors: { ..._companyCursors } };
}

module.exports.startAgentLoop = startAgentLoop;
module.exports.stopAgentLoop = stopAgentLoop;
module.exports.getStatus = getStatus;
module.exports.pollOnce = pollOnce;
module.exports.processEvent = processEvent;
module.exports.pollCompanyOnce = pollCompanyOnce;
module.exports.retrospectiveSweep = retrospectiveSweep;
module.exports.systemMessage = systemMessage;   // #140, for tests
