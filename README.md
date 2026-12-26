# freeBooks

Open-source, self-hosted double-entry accounting for small Swedish companies (VAT return, SIE 4, SRU/INK2). Your data stays on your machine in a single DuckDB file — no cloud dependency, no subscription. Singapore is available as a preview; see [Supported Jurisdictions](#supported-jurisdictions).

**Stack:** Node.js · Express · DuckDB (`@duckdb/node-api`)
**License:** AGPL-3.0
**Repo:** https://github.com/lars010101/freebooks

---

## Key Features

- **Full double-entry bookkeeping** — journal batches, account autocomplete, reversal workflow, auto-generated references (`CODE/YYYY/NNNNN`, e.g. `MISC/2026/00001`, `AP/2026/00003`)
- **Swedish VAT return file** — Calendar → Reminders → VAT file makes the XML file (eSKDUpload 6.0) to upload in Skatteverket's e-service, with the same figures as the VAT return on screen, in whole kronor. It is refused when VAT reaches no box, and says when something in the period isn't in the return.
- **Financial statements** — Profit & Loss, Balance Sheet, Cash Flow (indirect, IAS 7), Statement of Changes in Equity. Calendar → Close Checklist goes through the year end in order, with a button for each step: open invoices (cash method), currency revaluation, older losses, tax on the result (suggested, you approve it), close, lock, add the next year; last year's result is moved in the new year. `period.close` posts a summary closing entry to the jurisdiction-pack-declared closing/RE accounts; the balance sheet shows retained earnings from posted balances, with a live unallocated-net-income line for unclosed periods.
- **Audit & listing reports** — Trial Balance, General Ledger, Journal, Integrity Check (with RE roll-forward)
- **Multi-period comparative reports** — month-over-month and year-over-year for P&L, BS, and CF, driven by company-defined fiscal periods
- **Multi-currency (IAS 21)** — transaction-currency and home-currency columns on every journal line; FX gain/loss on settlement computed via the booking-rate method; period-end FX revaluation (preview + post) with jurisdiction-pack-driven monetary account types and gain/loss account (P2-2) Revaluation covers what is open on the day (payables per bill, currency accounts), not VAT or equipment; paying a revalued bill takes its part back.
- **VAT / GST engine** — tax-exclusive entry across bills and journal entries (entered amount IS the net; VAT computed on top and posted as separate per-code GL lines), reverse-charge support, supplier-stated VAT override with configurable tolerance (bills only), and VAT return generation grouped by report box. Bank import remains tax-inclusive (settled cash = gross)
- **Accounts Payable** — partner master with defaults, multi-line bill entry on the full bill page (`/bill/new`, `/bill/:id`; auto-generates DR Expense / CR AP journal), draft bills, a read-only Payables bills list (Enter opens a bill, `y` approves a draft, `P` pays), void with auto-reversal, the cash method (kontantmetoden) as a company setting — bills booked proportionally when paid, open bills booked at year end via `bill.book_open`; spec: `docs/cash-method-spec.md`), supplier payment details (bankgiro/plusgiro/IBAN/BIC on the vendor, OCR on the bill, all check-digit validated; a warning when an invoice asks for payment to a different account than the vendor's; bank matching uses the OCR first), a duplicate check on manually entered bills, supplier credit notes (posted as the mirror of a bill, applied to the bill they credit on post or by hand, refunds of open credit recorded by hand or matched from the bank, shown negative in Aging and AP Control; spec: `docs/ap-credit-notes-spec.md`), payment matching, multi-bill settlement (one payment allocated across several open bills from the same vendor/currency, atomic, whole-batch void — issue #131), and AP Aging report
- **Cost and profit centers** — off by default; turn them on under Settings → Bookkeeping (`centers_enabled`) and the Accounting tab, the voucher columns and the bill's cost center per line appear. A cost center linked to a profit center fills it in on every line. A supplier can have a usual cost center, filled in on its new bills (typed or read from a document) and on statement lines booked to its expense account, and a booking rule can carry a center. Statements → Profit & Loss by center shows the result per center, and an amount there opens the General Ledger with just that center's entries (the ledger's Center column filters the same way). Turning it off hides them again and changes nothing already posted
- **Withholding tax (WHT)** — a plain company setting (`wht_tracking`, not jurisdiction-gated, mirroring `fx_tracking`), not a Singapore-only feature though motivated by IRAS S45. Booked at posting: the withheld amount reduces the AP credit and books to a WHT payable GL account instead; `bills.amount`/`amount_paid` become net-of-WHT so payment matching reconciles against what actually reaches the vendor. Remittance to the tax authority is a plain manual journal entry against that liability account — no dedicated subledger or filing tracker.
- **Partner proposal & unification** — partners unified into a `partners` table; agent can propose new vendor/partner entries via the same propose/approve pattern as journal entries (inbox Class A item, `y`/`x` review).
- **Accounts Receivable** — invoicing and AR aging are **dropped/deferred** from the current cycle; nav and page scaffolding remain in place but inactive.
- **Bank statement processing** — statements drop into the agent pipeline (§ below), which runs a **four-tier matching cascade** and proposes journal entries for human review in the Inbox; Bank → Reconciliation ticks off what is on the bank's statement (`~` or the mouse) and shows the difference to the bank's own balance, entered per account and period end. The old manual CSV-upload wizard (`bank.process`/`bank.approve`) has been removed (issue #260) — agent ingestion is the only import path. CSV files may be UTF-8 or Windows text, with title lines above the header; a file whose columns aren't recognised is refused with their names, and apart from balance rows, a line with an amount is never skipped silently. Amounts are read as banks print them (`-1 250,00` or `-1,250.00`); a statement uploaded without choosing an account belongs to the account whose Default is ‘Cash’ in the Chart of Accounts. Switching the agent on or off under Settings → AI takes effect at once. The Inbox names the bill each suggestion pays; after rejecting a suggestion or undoing its payment, importing the line again suggests anew:
  - **Tier 1** — learned rules (`bank_mappings`): pattern → offset account/VAT code, with `amount_sign` direction filtering and longest-match-wins specificity scoring.
  - **Tier 2** — open-item matching against unpaid bills and partner balances (amount-tolerance, 1:1/1:N/N:1 cardinality, counterparty evidence). When the text names a supplier, only its bills are considered; equal bills from different suppliers, or a part payment, are never guessed from the amount alone, and money coming in never pays a bill. A bill paid slightly short closes against Discount received or Bank charges; up to 50 paid on top of a bill the text names goes to Bank charges.
  - **Tier 3** — trigram master-data match against chart of accounts and partners.
  - **Tier 3.5** — historical outcome match against `matching_history` (`approved_unedited` outcomes) — "how was this same description posted last time?"
  - **Tier 4** — LLM reasoning for residual unmatched lines.
- **Self-contained in-process agent pipeline (B9)** — folder watcher + agent loop run inside the Express server (no external scripts, no HTTP self-calls). Watches `inbox/{company_id}/{type}/`, calls `bank.match` → `journal.propose` → tier-4 LLM directly via `dispatchAction`. The in-process loop is the sole agent path — the legacy `scripts/freebooks-agent-loop.js` was removed because its bill extraction and tier-4 LLM implementations were never completed (placeholders only); `scripts/freebooks-feed-watch.sh` remains as a fallback folder watcher. See the b9-self-contained-agent spec.
- **Mapping-suggestions learning loop (PR #90)** — approved/rejected proposals record outcomes in `matching_history`; tier 3.5 consults prior outcomes; unedited tier-4 approvals crystallize into `mapping_suggestions`; a throttled retrospective sweep finds recurring unruled patterns and suggests rules; `detectMappingConflicts` checks duplicate/contradiction/shadowing at suggest and approve time.
- **Agent-first operating model (Phase A)** — agents prepare, humans approve (spec: `docs/agent-readiness-spec.md`):
  - **Journal proposals** — agent calls `journal.propose` → human reviews/approves/rejects in the unified Inbox queue (`y`/`x`); approve posts the journal; reject rolls back.
  - **Inbox review queue** — dedicated `g i` Inbox page aggregates action items that need an in-place decision (Class A pre-ledger approvals on `journal_proposals`, Class B decide-here items: orphaned files, mapping suggestions, input rejections, agent-proposed partners). Items that only need a "go look at this" nudge — bills due/overdue, stale reconciliation, FX-rate gaps, reminders due — surface in the notifications bell instead (🔔, top bar), each linking straight to the relevant page.
  - **Append-only event stream** — `events` table + monotonic `event_seq`; `event.list` is the agent input channel; idempotent replay never double-emits.
  - **A4 underlag/attachment binding** — source documents bind to proposals via the client-minted `proposalId`: `attachment.upload` with `entityType='journal_proposal'` first, then `journal.propose` with the same id. Missing underlag warns, never blocks (BFL 5 kap permits egen verifikation).
- **MCP server** — a stdio Model Context Protocol process exposing the whitelisted agent surface (`event_list`, `journal_propose`, `attachment_upload`, `freebooks_read`, `matching_history_record`, `mapping_suggest`, `bill_create`) over the action catalog. See the MCP server section below.
- **SIE 4 import/export** — `report?type=sie` exports PC8/CP437 SIE 4 (IB/UB/RES/VER, balanced vouchers); `sie.import` accepts SIE types 1–4 with `dryRun` default true. Cost centers travel as dimension 1 (Kostnadsställe) and profit centers as dimension 20 (Resultatenhet) while centers are on; the import page offers to turn them on for a file that has them. Other dimensions, such as projects, are left out with a note. Sweden-exclusive (gated by the SE jurisdiction pack integration declaration).
- **SRU / INK2 export (Skatteverket)** — `GET /api/:company/sru/ink2?year=&loss_cf=` (+`&check=1` dry-run) and `/sru/info` generate Skatteverket's file for the years 2022–2026. Every BAS account row of the form is covered; clicking the file under Calendar → Reminders asks for what the books can't say (older losses, whether purchases are goods or raw materials, tax adjustments) and shows the taxable result. Refused in words when an account has no row, the rows don't add up to the books, or the form for that year hasn't been checked. Not included: property tax and most of page 1. A golden test reproduces a filed `blanketter.sru` byte-for-byte. Driven by `filings/ink2.json` descriptors + `emitters/sruLines.js`.
- **Annual report:** produced by Gredor (open source) from the SIE 4 export (the maintained integration contract). The in-app K2 viewer (`report?type=ar`) was removed 2026-12-07.
- **Jurisdiction packs architecture** — country packs as data under `db/jurisdictions/<CC>/` (manifest, jurisdiction.json, COA + VAT code templates, `filings/` descriptors, contact attributes, integration declarations). Directory-scanned, pack linter as a CI gate. See `docs/jurisdiction-pack.md`.
- **Per-actor API tokens (Bearer auth)** — `auth.token.create`/`auth.token.revoke` mint one-time tokens (sha256 stored); valid token overrides `userEmail`, invalid/revoked → 401. A token is accepted in place of signing in (agents, scripts, the MCP server).
- **Period locking** — locked periods reject all postings; enforced server-side in the validation engine
- **File attachments** — attach PDFs, images, and documents to bills, journals, and proposals; stored on the local filesystem (sha256 dedupe, pdf/jpg/png whitelist, 15 MB cap for proposal underlag)
- **Multi-company** — isolated books per company, each with its own chart of accounts, tax codes, periods, and settings
- **Pluggable FX providers** — ECB and OpenExchangeRates shipped; add a provider by dropping a file into `api/src/fxProviders/`
- **FX rate automation** — provider `fetchRange` batch-fetches historical rates; period-create backfill hook auto-fills gaps; coverage tracking compares period days vs provider publication days; a 6h gap scanner surfaces missing rates via the notifications bell.
- **Notifications bell** — a general "go look at this" alert channel (🔔, top bar; `notifications` table, dedupe by `issue_key`, re-raises once read if the condition persists), not FX-specific: FX-rate gaps, reminders due/overdue (Calendar), missing/orphaned attachment files, and bills due/overdue and stale bank reconciliation (both linking straight to the relevant bill or account) all raise through the same mechanism. Each alert is a periodic scanner — `fx-scanner.js`, `reminder-scanner.js`, `attachment-integrity-scanner.js`, `bills-due-scanner.js`, `reconciliation-scanner.js` — run with the attachment and chat-turn GCs by one scheduler (`api/src/scheduler.js`, registered in `index.js`): at start, then on each job's interval, with per-job error logging. `FREEBOOKS_SCHEDULER=off` disables them all.
- **Navigation** — no persistent sidebar. `/` opens global search (ranked, always-global; navigates to pages/reports or deep-links to a specific journal/bill/partner/account) and `+` (key or button) opens a fixed New-item menu (Journal Entry, Bill, Payment, Upload). `n` creates the current page's item (bill, account, payment, line…), Enter opens or edits, Space folds, `C` switches company; `g`-prefix go-to motions and per-page `FB.keys`/`FB.list`/`FB.form` bindings remain the primary keyboard path. The earlier `:` command-bar system was fully retired 2026-09-01.
- **Sign-in** — every page and API route needs a signed-in person (password, session cookie) or an API token (`docs/sign-in-spec.md`). `FREEBOOKS_BIND` selects the listen interface (default `127.0.0.1` loopback-only).
- **Language packs** — the interface in each person's own language (Settings → Preferences → Language; by default the browser's). Swedish is complete; any text a pack lacks shows in English. A language is one file, `locales/<code>.json`, keyed by the English text — adding one needs no code. Pages, menus, keyboard help, report contents, notifications (stored as key + values, shown in the reader's language) and error messages are translated; the agent and the logs keep English. Account names, VAT codes and report titles belong to the company's country, not the language (`db/jurisdictions/`). Guide for translators and developers: `locales/README.md`.

---

## Tech Stack

| Layer | Technology |
|---|---|
| Runtime | Node.js ≥ 20.12 (CI and the Docker image use Node 26) |
| HTTP server | Express 5 |
| Database | DuckDB (single embedded file via `@duckdb/node-api`) |
| Report queries | DuckDB SQL macros (`db/macros.sql`) |
| File uploads | Multer |
| Auth | Email + role-based permissions (`user_permissions` table); sign-in with passwords and sessions (`users`, `sessions`); per-actor Bearer tokens (`api_tokens`, `auth.token.create`/`revoke`); `agent` role at level 1.5 with a default-deny whitelist |
| Container | `Dockerfile` (production image, Debian slim + Node 26) · `Dockerfile.dev` (Wolfi distrobox dev container) |

Server dependencies live in [`api/package.json`](api/package.json): `express`, `@duckdb/node-api`, `cors`, `multer`, `qrcode-generator`. The root [`package.json`](package.json) additionally carries `pdf-parse` (scanned-PDF rasterization for bill/journal document extraction, used by `api/src/agent-loop.js`) and `playwright-core` (dev-only, UI regression tests).

---

## Getting Started

### Install (Linux and macOS)

Needs git and Node.js 20.12 or newer. One command:

```bash
curl -fsSL https://raw.githubusercontent.com/lars010101/freebooks/main/scripts/install.sh | bash
```

It puts freeBooks in `~/freebooks` (at the newest release), installs its packages and adds a `freebooks` command that starts the app and opens <http://localhost:3000> in your browser. Add `--service` (`… | bash -s -- --service`) to start it at login instead (systemd user service on Linux, LaunchAgent on macOS). Run the same command again to update. Your data stays in `~/.freebooks`; the app listens on this computer only.

Windows: use Docker (below) or WSL for now.

### Backups and updates

- **Backups:** every day, week or month, from a start date at a time of day you choose (or off — Settings → Backups; a backup missed while freeBooks was off is taken when it starts) the whole database is copied to `~/.freebooks/backups/` (next to the database; `/data/backups` in Docker), and the newest 14 are kept (also set there). Each backup also copies new documents (attachments) into `backups/attachments/`; a copied document is removed only once no kept backup refers to it. Settings → Backups lists the backups with **Download** (one zip: database, its documents and how to restore them) and **Restore…**: it reads the whole backup (a damaged one is refused), backs up the current state first (books too damaged for that are kept beside the database as `freebooks.duckdb.before-restore-*`), then puts the chosen backup and any missing documents back for every company, without a restart. Backups on the same disk as the books don't survive a disk failure: choose a folder on an external drive, a NAS or a synced Dropbox/iCloud/OneDrive folder under **Backup folder** there (freeBooks itself sends nothing anywhere), or download a backup now and then. Restoring, downloading and moving backups need a signed-in user to own every company. These settings live in `backup-settings.json` next to the database; the environment variables below win when set. Separately, the database is always backed up before a schema upgrade (`freebooks.duckdb.bak-*`).
- **Restoring on a new computer, or when freeBooks can't start:** follow [How to restore a backup](api/public/how-to-restore.txt). The same file is in every downloaded zip and linked from Settings → Backups.
- **Sign-in:** the first time you open freeBooks you create the owner account (email and password); after that everyone signs in. A sign-in lasts until it's 12 hours unused or 14 days old (both set on Settings → Access). Forgot the owner password? Stop freeBooks and run `node api/src/index.js --reset-password you@example.com` on its computer for a temporary one.
- **Update notice:** once a day freeBooks reads the public list of releases on GitHub (nothing about you or your books is sent). When a newer version exists, the bell says so, with how to update and a link to what changed. The running version is at the bottom of the Help (?) panel. `FREEBOOKS_UPDATE_CHECK=off` turns it off.

### Running with Docker

```bash
docker run -d --name freebooks --restart unless-stopped \
  -p 127.0.0.1:3000:3000 \
  -v freebooks-data:/data \
  ghcr.io/lars010101/freebooks:edge
```

Open <http://localhost:3000>. The first run asks you to create the owner account (from another computer it also asks for the setup code freeBooks prints in its log: `docker logs freebooks`), then opens the new-company wizard.

- **All state is in the `/data` volume:** the database (`freebooks.duckdb`), the daily backups (`backups/`) and those taken before each schema upgrade (`freebooks.duckdb.bak-*`), attachments (`attachments/`) and the agent inbox folder (`inbox/`). Back up the volume, or bind-mount a host folder instead (`-v ~/freebooks-data:/data`; the container runs as uid 1000).
- **Publish the port on `127.0.0.1` only**, as above, unless you mean to reach it from other machines. Everyone must sign in either way; over a network, put HTTPS in front (a reverse proxy or Tailscale).
- **Upgrading:** `docker pull ghcr.io/lars010101/freebooks:edge`, then remove and re-run the container with the same volume. Pending migrations run on start, after a backup.
- **Pinning a version:** there is no release yet, so `:edge` follows `main` and changes with every push. To stay on one build, use its `:sha-<commit>` tag instead.
- **Configuration:** pass the environment variables below with `-e`, or an `.env` file with `--env-file`.

### From source

```bash
git clone https://github.com/lars010101/freebooks ~/freebooks
cd ~/freebooks
npm ci --prefix api               # install API dependencies (exact versions from the lockfile)
npm ci                            # root deps — pdf-parse (scanned-PDF bill/journal extraction), only needed to use that feature
node db/init.js                   # optional: create ~/.freebooks/freebooks.duckdb ahead of time (the server does this on first boot)
node api/src/index.js             # start server on http://localhost:3000
```

Open <http://localhost:3000> — the first run opens the new-company page: three short steps (company, year and VAT, how you are starting).

### Updating

```bash
cd ~/freebooks && git pull && npm ci --prefix api && node api/src/index.js
```

The server applies pending database migrations on boot (see [Database migrations](#database-migrations)), backing up the database file first. If a migration fails it is rolled back and the server refuses to start; the log names the backup.

The server handles `SIGINT`/`SIGTERM` gracefully and checkpoints DuckDB before exit to prevent stale WAL files.

### Tests

`npm test` runs everything CI runs (CI splits it in four with `scripts/test-part.js`). Tests live in two places:

- `api/test/*.test.js`: API, contract and migration tests (`node --test`, run with `npm run test:api`). Each file boots its own throwaway server through `api/test-utils/helpers.js` (own DuckDB file, attachments folder and OS-assigned port), so files run in parallel safely.
- `tests/`: integration and browser (Playwright) scripts, booted through `tests/lib/test-server.mjs` the same way. Browser tests need Chromium (`npx playwright-core install chromium`).

Never point a test at the default database (`~/.freebooks/freebooks.duckdb`).

After adding or changing interface texts, run `node scripts/i18n-check.js --write` to update `locales/en.json`; CI fails when it is out of date. `tests/i18n-layout-ux.mjs` loads pages in the test language **qps** (every text ~40 % longer) and fails on text that clips or overlaps (`locales/README.md`).

### Releasing

1. Bump `version` in the root `package.json` (semver) and commit.
2. Tag and push: `git tag v0.1.0 && git push origin v0.1.0`.
3. CI checks that the tag matches `package.json`, runs the tests, smoke-tests the image and publishes `ghcr.io/lars010101/freebooks:0.1.0`, `:0.1` and `:latest`.
4. After the first release, change `:edge` to `:latest` in this README, `Dockerfile` and `api/public/how-to-restore.txt`.

The running version is shown by `GET /health` and in the startup log.

### Environment variables

| Variable | Purpose |
|----------|---------|
| `FREEBOOKS_DB_PATH` | Override the database location (default `~/.freebooks/freebooks.duckdb`). Useful for tests and throwaway instances. |
| `FREEBOOKS_ADMIN_TOKEN` | Bearer token for `POST /api/admin/query` (SQL for diagnostics). **If unset, the endpoint is disabled (403).** When set it answers on this computer only, one statement at a time, read-only (SELECT-type statements, run in a transaction that is rolled back), and never reaches files, extensions or settings (COPY, ATTACH, INSTALL/LOAD, PRAGMA, SET, read_csv(), `FROM 'file'`). `FREEBOOKS_ADMIN_SQL_WRITE=1` also allows INSERT / UPDATE / DELETE (the test servers use it). Example: `FREEBOOKS_ADMIN_TOKEN=$(openssl rand -hex 32) node api/src/index.js`, then send `Authorization: Bearer <token>`. |
| `FREEBOOKS_BIND` | Bind address (default `127.0.0.1` — loopback only). Keep it: to reach freeBooks from other devices, put HTTPS in front with Tailscale, Caddy or Cloudflare Tunnel (`docs/remote-access.md`). A network address serves plain HTTP. |
| `FREEBOOKS_AUTH` | `off` turns sign-in off — refused unless freeBooks listens on this computer only (`FREEBOOKS_BIND` loopback). Then everyone who can open it is owner; roles apply to API tokens and the agent only. (`FREEBOOKS_AUTH_MODE=trust` means the same; `token-remote` is retired.) |
| `PORT` | HTTP port (default 3000). |
| `FREEBOOKS_BACKUP_DIR` | Daily backup folder (default `backups/` next to the database). |
| `FREEBOOKS_BACKUP_KEEP` | How many backups to keep (default 14; overrides Settings). |
| `FREEBOOKS_BACKUPS` | `off` turns the daily backup off. |
| `FREEBOOKS_UPDATE_CHECK` | `off` turns the daily check for a new version off. |
| `FREEBOOKS_SECRET_KEY` / `FREEBOOKS_SECRET_KEY_FILE` | The key that encrypts stored API keys (AI, exchange rates) in the database. Default: a key file created on first start at `~/.config/freebooks/secret.key` (0600), outside the data folder, so the database and its backups alone don't reveal the keys. Keep a copy of it apart from the backups: restoring on another computer without it means entering the API keys again. |
| `FREEBOOKS_LOCAL_USER` | With sign-in off: the name recorded as who posted, approved or changed something (`created_by`, `reviewed_by`, audit log), as `local:<name>`. Default: this computer's user name. With sign-in on, it is always the signed-in person. |
| `FREEBOOKS_AGENT` | `off`: the AI agent and the inbox-folder watcher don't start, whatever the companies' settings — for maintenance runs where nothing but the operator should write. Pair with `FREEBOOKS_SCHEDULER=off` to stop the scheduled jobs too. |
| `FREEBOOKS_RATE_API_PER_MIN` | API requests per minute per caller (default 1200); over it the API answers 429. JSON bodies are capped at 1 MB, 50 MB for file uploads (two at a time). |
| `FREEBOOKS_ALLOWED_HOSTS` | Extra host names the app answers to (comma-separated), e.g. a reverse proxy's public name. By default only `localhost`, `127.0.0.1` and `::1` (plus the bind address). |
| `FREEBOOKS_ALLOWED_ORIGINS` | Extra web origins allowed to call the API from a browser (comma-separated). Other websites are refused. |
| `FREEBOOKS_ATTACHMENTS_ROOT` | Attachment storage folder (default `~/.freebooks/attachments`; `/data/attachments` in the image). |
| `FREEBOOKS_I18N_PSEUDO` | `1` lists the test language **qps** (texts ~40 % longer, in brackets) in Settings → Preferences → Language, to check layouts for longer languages. |
| `FREEBOOKS_INBOX_ROOT` | Default agent inbox folder for companies without an `agent_inbox_path` setting (default `~/freebooks-inbox`; `/data/inbox` in the image). |

### MCP server (agent access)

**Operator guides: [`docs/agent-setup-guide.md`](docs/agent-setup-guide.md) (secure setup — same-host, two-server, and cloud-LLM paste-bridge scenarios) · [`docs/agent-data-feeding-guide.md`](docs/agent-data-feeding-guide.md) (getting documents/statements in, event contract, approval loop).**

Agents drive freebooks through the MCP server (spec: `docs/agent-readiness-spec.md` §5) — a stdio Model Context Protocol process exposing the whitelisted agent surface (`event_list`, `journal_propose`, `attachment_upload`, `freebooks_read`, `matching_history_record`, `mapping_suggest`, `bill_create`):

```bash
npm ci --prefix mcp
FREEBOOKS_API_URL=http://127.0.0.1:3000 FREEBOOKS_USER=agent@example.com FREEBOOKS_COMPANY=mycompany node mcp/server.js
```

Proposals SHOULD carry their source documents via the §4.7 upload-first binding convention — `attachment_upload` with `entityType='journal_proposal'` + the client-minted `proposalId`, then `journal_propose` with the same id (see `docs/agent-readiness-spec.md` §4.7).

`FREEBOOKS_REQUEST_ID` optionally overrides the per-session correlation id (one MCP session = one `X-Request-Id` run in `audit_log`/`events`). The server talks HTTP to the action API only — never the DB file. The account named by `FREEBOOKS_USER` should hold the `agent` role (reads + proposals only; everything else is default-deny).

**Running the MCP server on a different host than the API:** every request needs a token or a session anyway; mint a token for the agent account once on the API host —

```bash
curl -X POST http://127.0.0.1:3000/api -H 'Content-Type: application/json' \
  -d '{"action":"auth.token.create","companyId":"mycompany","userEmail":"owner@example.com","email":"agent@example.com","label":"hermes-agent"}'
# → data.token is shown ONCE; only its sha256 is stored
```

— then add `FREEBOOKS_API_TOKEN=fbt_...` to the MCP server's environment. Revoke with `auth.token.revoke`. With sign-in on (the default) the MCP server needs this token on the same machine too.

---

## Project Structure

```
freebooks/
├── api/
│   ├── package.json            # dependencies + start/dev scripts
│   ├── test/                   # API, contract, migration and scheduler tests (node --test)
│   ├── test-utils/             # throwaway test server + seed helpers
│   ├── public/                 # static assets served at /public
│   │   ├── common.js           # shared page nav/helpers
│   │   ├── common.css          # shared page styles
│   │   ├── fb-core.js          # FB.keys core: scope stack, teardown, resetPage
│   │   ├── fb-list.js          # FB.list shared list/table framework (vim-modal)
│   │   ├── fb-form.js          # FB.form shared form framework (zones, cursor)
│   │   ├── fb-command.js       # `/` search-scope parsing; survives as a smaller utility after the `:` command-bar retirement
│   │   └── fb-attachments.js    # shared attachment helper module
│   └── src/
│       ├── index.js            # Express entry point, action routing, auth gate, action catalog
│       ├── db.js               # DuckDB connection + query/exec/bulkInsert helpers
│       ├── auth.js             # permission checking (user_permissions table)
│       ├── tokens.js           # Bearer API token create/verify/revoke (api_tokens)
│       ├── action-catalog.js   # action → module/role registry (GET /api/actions)
│       ├── agent-loop.js       # B9 in-process agent loop: poll events, bank.match, journal.propose, bill/journal document extraction (one shared pipeline; the stable system prompt is cached for Anthropic/Gemini models), retrospective sweep
│       ├── feed-watcher.js     # B9 in-process folder watcher (setInterval + readdir)
│       ├── mapping-utils.js    # normalizeDescription, detectMappingConflicts (mapping-suggestions spec)
│       ├── events.js           # append-only events table emission (valid-JSON truncation)
│       ├── journal.js          # journal posting, reversal, search, reference sequencing, proposal approve/reject
│       ├── bills.js            # Accounts Payable: create, void, list, match, drafts, aging
│       ├── partners.js         # partner master CRUD
│       ├── bank.js             # bank-line matching (tiers 1–3.5, incl. bill settlement), reconciliation
│       ├── vat.js              # VAT/GST split, reverse charge, VAT return
│       ├── fx.js               # FX rate lookup, manual entry, revaluation, provider config
│       ├── fxProviders/        # pluggable rate providers (ecb.js, openexchangerates.js)
│       ├── setup.js            # company creation, COA + VAT template loading
│       ├── validation.js       # period lock + balance + COA + FX rate checks
│       ├── attachments.js      # file upload/download/delete, A4 underlag binding
│       ├── audit.js            # audit log helpers
│       ├── filings.js          # filing descriptors + SRU contact validation/load
│       ├── emitters/           # filing emitters (sruLines.js)
│       ├── jurisdiction-packs.js  # cached jurisdiction-pack loader + integration gating
│       ├── report-registry.js  # report-type registry (pl, bs, cf, …, ar, sie)
│       ├── nav-registry.js     # sidebar nav registry (g-prefix page navigation)
│       ├── inbox.js            # unified inbox.list aggregator (Class A + Class B items)
│       ├── sie-export.js       # SIE 4 export (PC8/CP437)
│       ├── sie-import.js       # SIE 4 import (types 1-4, dryRun default true)
│       ├── reports.js          # mounts HTML report routes + page modules
│       ├── views.js            # shared view helpers
│       ├── boot-state.js       # startup state / agent-loop boot check
│       ├── settlement.js       # settlement helpers
│       ├── periods-page-service.js  # periods grid page service
│       ├── scheduler.js        # background job scheduler (scanners + GCs; FREEBOOKS_SCHEDULER=off)
│       ├── *-scanner.js        # notification scanners: fx, reminder, attachment-integrity, bills-due, reconciliation
│       ├── notifications.js    # notifications bell (raise/dedupe by issue_key)
│       ├── search.js           # global `/` search
│       ├── chat.js             # Chat with AI
│       ├── centers.js / wht.js / period-close.js  # cost/profit centers, withholding tax, year-end close
│       └── pages/              # one module per UI page (bank, payables, bill-edit, settings, inbox, documents, calendar, chat, reports-hub, …)
├── mcp/
│   ├── package.json
│   └── server.js               # stdio MCP server over the action catalog
├── db/
│   ├── schema.sql              # baseline schema (version 1, frozen)
│   ├── migrations/             # numbered schema migrations (002_…), applied on boot
│   ├── migrate.js              # migration runner (boot + init.js)
│   ├── views.sql               # reporting views, re-applied on every boot
│   ├── macros.sql              # DuckDB macros: pl(), bs(), cf(), sce(), tb(), gl(), journal(), integrity(); re-applied on every boot
│   ├── legacy/pre-baseline.sql # frozen pre-migration schema, replayed once to upgrade older databases
│   ├── init.js                 # CLI: create/migrate a database without starting the server
│   ├── currencies.json         # ISO 4217 currency codes (autocomplete datalist)
│   └── jurisdictions/          # jurisdiction packs (per pack: jurisdiction.json, coa.json, vat_codes.json, filings/ descriptors, contact attrs, integration declarations)
│       ├── SE/                 # Sweden — K2/K3, BAS, SIE + SRU integrations, ink2/annual-report/vat-return filings
│       ├── SG/                 # Singapore — SFRS, SFRS-SE
│       └── _template/          # starting point for adding new jurisdictions
├── locales/                    # language packs: en.json (catalog, generated from the code), sv.json, …; README.md for translators
├── tests/                      # integration + browser (Playwright) tests; lib/test-server.mjs
├── scripts/                    # fallback scripts (B9 in-process loop is primary)
│   └── freebooks-feed-watch.sh # fallback folder watcher (inotifywait)
├── reports/
│   ├── render.js               # shared report HTML rendering (P&L, BS, CF, SCE, TB, GL, …)
│   ├── generate.js             # CLI report generator
│   └── sources/                # report source data
├── docs/                       # living references
│   ├── UI.md                    # visual design system
│   ├── ia-spec.md               # IA + interaction doctrine (§0)
│   ├── keyboard-ux-spec.md      # keyboard model; keyboard-shortcuts-followups.md
│   ├── fb-list-ux-spec.md       # FB.list framework contract
│   ├── payables-ux-spec.md
│   ├── jurisdiction-pack.md
│   ├── agent-readiness-spec.md  # agent contract (propose/approve, events, MCP surface)
│   ├── agent-setup-guide.md / agent-data-feeding-guide.md
│   └── bank-match-bill-settlement-spec.md / fb-list-bills-return-context-spec.md  # partly built
├── .github/workflows/build.yml # CI
├── Dockerfile                  # production image (ghcr.io/lars010101/freebooks)
└── Dockerfile.dev              # distrobox dev container (build it yourself; not published)
```

---

## Database Overview

All data lives in a single DuckDB file (default `~/.freebooks/freebooks.duckdb`; `/data/freebooks.duckdb` in the Docker image). Tables are created by the baseline [`db/schema.sql`](db/schema.sql) plus the numbered files in `db/migrations/` (see [Database migrations](#database-migrations)); every table is partitioned by `company_id` for multi-company isolation. The main tables:

| Table | Purpose |
|---|---|
| `companies` | Company master: name, jurisdiction, currency, reporting standard, fiscal year |
| `accounts` | Chart of accounts: code, name, type, subtype, cash-flow category, effective dates |
| `journal_entries` | All posted journal lines (debit/credit + `*_home` home-currency columns, FX rate, VAT, bill link) |
| `journals` | Journal types per company (MISC, BANK, ADJ, AP, …) |
| `journal_sequences` | Per-journal, per-year auto-incrementing reference counters |
| `journal_proposals` | Agent-proposed journals awaiting human review (`proposed`/`approved`/`rejected`); carries `_match_meta` JSON |
| `bills` | Accounts Payable bills (partner_name, amounts, currency, FX rate, status, `amount_paid`) |
| `bill_lines` | Bill line subledger — expense line items for posted bills (written alongside journal entries; never mutated) |
| `payments` | Bill payments and write-offs (amount, method, batch link to the settlement journal, void stamps) |
| `partners` | Partner master with default currency, payment terms, and default expense/AP accounts |
| `vat_codes` | VAT/GST codes: rate, input/output accounts, report box, reverse-charge flag |
| `bank_mappings` | Rule-based bank import matching (pattern → offset account, VAT code), with `amount_sign` direction column |
| `mapping_suggestions` | Agent-suggested mapping rules pending human approval (with conflict detection) |
| `matching_history` | Per-line matching outcomes (approved_unedited / approved_edited / rejected) — tier 3.5 historical input |
| `input_rejections` | Bank-import lines rejected for missing critical data (inbox Class B) |
| `reconciliations` | Cleared-status tracking per batch/account for bank reconciliation |
| `fx_rates` | Exchange rates (date, pair, rate, source) — manual or provider-fetched |
| `periods` | Fiscal periods with `locked` boolean + `tax_attrs` JSON (e.g. `loss_cf`, `audited`, `consultant`) |
| `settings` | Key/value company settings (FX provider, VAT tolerance, default accounts, AI endpoint, agent_enabled, …) |
| `user_permissions` | Email → company → role grants |
| `api_tokens` | Bearer API tokens (bound email, label, sha256 hash, shown once) |
| `idempotency_keys` | Per-company idempotency-key store for safe agent retries (company-scoped) |
| `centers` | Cost/profit centers |
| `attachments` | File attachment metadata (entity type/id, filename, storage path, sha256) |
| `events` | Append-only business-event stream (monotonic `event_seq`) — the agent input channel |
| `audit_log` | Field-level change history (gains `actor_type` + `request_id`) |
| `notifications` | Bell alerts raised by the scanners (dedupe by `issue_key`) |
| `reminders` / `orphaned_files` | Calendar reminders; files in the attachments folder with no DB row |
| `partner_proposals` | Agent-proposed partners awaiting review |
| `wht_codes` / `bill_extraction_meta` | Withholding-tax codes; LLM extraction metadata per bill |
| `chat_*` | Chat with AI: messages, pending turns, data permissions, aliases |
| `schema_migrations` | Applied schema versions |

Reporting views (`v_companies_latest`, `v_trial_balance`, `v_pl`, `v_bs`, `v_gl`) live in `db/views.sql`.

### Database migrations

The schema version is recorded in `schema_migrations`. On every boot (and on `node db/init.js`), `db/migrate.js`:

1. creates a fresh database from `db/schema.sql` (version 1), or brings a database from before versioned migrations to version 1 by replaying `db/legacy/pre-baseline.sql` once;
2. applies each pending `db/migrations/NNN_name.sql` or `.js` in order, each in its own transaction, after copying the database file to `<db>.bak-<timestamp>-v<from>`;
3. re-applies `db/views.sql` and `db/macros.sql`.

Any failure stops boot. A database newer than the code is refused.

**To change the schema**, add the next numbered file to `db/migrations/`: plain statements in `.sql`, or `exports.up = async ({ run, all }) => { … }` in `.js` for steps that need checks. Fresh databases run every migration too, so write them to be safe on a database that already has the change (`ADD COLUMN IF NOT EXISTS`, check before altering). Never edit a merged migration, `db/schema.sql` or `db/legacy/`. DuckDB cannot `ALTER` a table that has indexes inside a transaction, so changing a column's constraints means a table rebuild. `api/test/migrations.test.js` checks that fresh and upgraded databases match.

---

## API Overview

freeBooks uses a single **action-based API**. All mutations and reads go through one endpoint:

```
POST /api/action        (also POST /api)
Body: { "action": "<module>.<verb>", "companyId": "...", "userEmail": "...", ... }
Response: { "ok": true, "data": ... }   (or { "ok": false, "error": { "code": "...", "message": "...", "details": {} } })
```

The `action` string is split on `.` to dispatch to a module handler (`journal.*`, `bill.*`, `bank.*`, `vat.*`, `wht.*`, `fx.*`, `coa.*`, `partner.*`, `mapping.*`, `period.*`, `posting_rules.*`, `settings.*`, `company.*`, `journals.*`, `center.*`, `permissions.*`, `attachment.*`, `orphan.*`, `reminder.*`, `notifications.*`, `payment.*`, `setup.*`, `diag.*`, `sie.*`, `auth.*`, `event.*`, `inbox.*`, `matching_history.*`, `calibration.*`, `agent.*`, `ai.*`, `chat.*`, `input_rejection.*`). Reports are served via `GET` routes, not this endpoint (see Reports below).

The full action catalog (action → module → min role) is introspectable at `GET /api/actions`. Mutating actions accept an `Idempotency-Key` (per-company scoped) for safe agent retries. Errors use a single envelope: mapped HTTP status (400 invalid input, 403 forbidden, 404 not found, 409 conflict/period-locked, 500 otherwise) plus `{ "ok": false, "error": { "code", "message", "details?" } }`.

### Permission levels

Every action maps to a required role in `ACTION_ROLES` (`api/src/index.js`). When `userEmail` is present, the `user_permissions` table is checked before dispatch. A valid Bearer token overrides `userEmail`.

| Role | Can do |
|---|---|
| `viewer` | Read/list actions (reports, lists, lookups) |
| `data_entry` | Post entries, create/void bills, clear/unclear bank reconciliation entries, save FX rates, save mappings, approve/reject mapping suggestions |
| `owner` | Manage company, COA, VAT codes, journals, periods, partners, settings, FX provider, permissions, auth tokens |
| `agent` (level 1.5) | Default-deny whitelist — reads + `journal.propose` + `bill.create` (draft) + `attachment.upload` + `mapping.suggest` + `matching_history.record`. Everything else is denied. |

A few representative actions:

| Action | Min. role |
|---|---|
| `journal.post`, `journal.reverse` | `data_entry` |
| `journal.propose`, `bank.match` | `agent` |
| `bill.create` (draft) | `agent` |
| `bill.void`, `bill.draft.*` | `data_entry` |
| `attachment.upload` | `agent` |
| `mapping.suggest`, `matching_history.record` | `agent` |
| `auth.token.create`, `auth.token.revoke` | `owner` |
| `fx.rates.save`, `fx.fetch_rates` | `data_entry` |
| `coa.save`, `coa.upsert`, `vat.codes.save` | `owner` |
| `period.save`, `company.save`, `settings.save` | `owner` |
| `setup.add_company`, `permissions.save` | `owner` |
| `*.list`, `journal.search`, `settings.get`, `event.list` | `viewer` |

The agent-callable surface (`AGENT_ALLOWED`, the default-deny whitelist) covers: `event.list`, `journal.propose`, `bank.match`, `mapping.suggest`, `matching_history.record`, `bill.create`, `attachment.upload`, plus the read actions. The MCP server exposes the same set as tools.

HTML report pages are served via `GET` routes (`/`, `/:company`, `/:company/reports`, `GET /api/:company/report?type=<type>&start=…&end=…`). File uploads use `POST /api/upload` (multipart) and `GET /api/attachments/:id`.

---

## Reports

All report types render through `reports/render.js` (SIE via `sie-export.js`) and are available in the Reports hub (`/:company/reports`) or via the report endpoint:

| `type=` | Report | Multiperiod |
|---|---|---|
| `pl` | Profit & Loss | MoM + YoY |
| `pl-centers` | Profit & Loss by center: a column per profit center (`by=cost`: cost center), one for amounts without, and the total. Needs `centers_enabled` | — |
| `bs` | Balance Sheet | MoM + YoY |
| `cf` | Cash Flow (indirect, IAS 7) | MoM + YoY |
| `sce` | Statement of Changes in Equity | — |
| `tb` | Trial Balance | — |
| `gl` | General Ledger; `account=` one account, `center=cost:<id>` or `profit:<id>` one center (empty id: without one), with balances for just those entries | — |
| `journal` | Journal listing | — |
| `integrity` | Integrity checks + RE roll-forward | — |
| `ap-aging` | AP Aging (as-of end date) | — |
| `ap-control` | AP Control Reconciliation (subledger vs GL, as-of end date) | — |
| `ar` | K2 annual report composite (resultaträkning + balansräkning + noter; registry-driven, SE K2 / SG SFRS) | — |
| `sie` | SIE 4 export (PC8/CP437, IB/UB/RES/VER) — SE-only | — |

MoM/YoY apply only to `pl`, `bs`, and `cf`. YoY uses the company's defined fiscal periods. Report logic lives in DuckDB macros (`db/macros.sql`), reloaded on every server start.

**SRU / INK2 export (Skatteverket)** is served by dedicated endpoints:

| Endpoint | Purpose |
|---|---|
| `GET /api/:company/sru/ink2?year=&loss_cf=` | Generate INK2 blanketter (`blanketter.sru`); `&check=1` is a dry-run with warnings; refused (409) with `INCOMPLETE_MAPPING`, `CHOICE_NEEDED`, `UNBALANCED` or `YEAR_NOT_CHECKED` |
| `GET /api/:company/sru/info` | Generate INFO.SRU (`#IDENTITET`/`#MEDIELEV`/`#KONTAKT`); gated on required contact attributes |

Driven by `db/jurisdictions/<CC>/filings/ink2.json` descriptors + `api/src/emitters/sruLines.js`. Sweden-only (gated by the jurisdiction pack).

---

## Supported Jurisdictions

New companies load a jurisdiction pack from `db/jurisdictions/<code>/`. A `_template/` directory is provided as a starting point for adding new jurisdictions.

**The first release supports Sweden (#313).** It is the one jurisdiction with the full chain: VAT return, SIE 4 import/export and SRU/INK2. The Singapore pack stays in the repo as a **preview**: it loads, but gets no new work before launch, and its filings are not maintained.

| Code | Country | Status | Currency | Reporting standards | VAT name | Tax authority | COA standard |
|---|---|---|---|---|---|---|---|
| `SE` | Sweden | Supported | SEK | K2, K3 | Moms | Skatteverket | BAS |
| `SG` | Singapore | Preview | SGD | SFRS, SFRS-SE | GST | IRAS | SFRS |

Each jurisdiction directory contains:

- `jurisdiction.json` — pack metadata: reporting standards, tax-id format, per-year `taxAttributes` (e.g. `loss_cf`, `audited`, `consultant`), `contactAttributes` (address, postnr, postort, contact), `integrations` declarations (e.g. SE declares `sie.export`/`sie.import`), `closing` (accounts, income tax rates, where last year's result goes) and the `closeChecklist`.
- `coa.json` — chart of accounts template.
- `vat_codes.json` — VAT/GST code templates.
- `filings/` — filing descriptors (`ink2.json`, `annual-report.json`, `vat-return.json`) that drive emitters and, with their `due` rules (`api/src/due-dates.js`), the dates in Reminders.

`setup.init` auto-discovers packs by directory scan; a pack linter (`tests/jurisdiction-packs.mjs`) is a CI gate. Add a new jurisdiction by creating a directory with these files. Integration capabilities (SIE export/import, SRU) are gated by the pack's `integrations` declarations.

---

## Engineering Rules

**Specs (#314, 2026-11-22):** write a spec only for accounting logic (VAT, settlement, period close, filings). UI and keyboard changes are described in the GitHub issue itself. When a spec is fully implemented, fold what still matters into the living docs and delete it.

Standing rules carried over from the retired architecture review:

1. Every feature: API action + schema migration + contract test first, UI second.
2. The posted ledger is append-only; corrections via reversing entries, never mutation.
3. Every mutating action is idempotent (key accepted) and audited.
4. Backend warnings must have a UI channel; warnings are never silently dropped.
5. Living docs in `docs/` (and this README) are updated in the same commit as behavior changes.
6. Dead code is deleted, not commented out — including endpoints, CSS and `.bak` files.
7. Tests never touch the real database: test servers get throwaway files, and under `node --test` the server modules fall back to a temp database when `FREEBOOKS_DB_PATH` is unset.
8. No inline event handlers in markup (`onclick=`…): the Content-Security-Policy blocks them. Write `data-onclick="fn('arg', this)"` (also `data-onchange`, `data-oninput`, `data-onmouseover`, `data-onsubmit`) — fb-core.js runs it without eval, calling a function on `window` — or attach a listener. Inline `<script>` blocks get the response's nonce automatically; scripts created at run time set `el.nonce = fbNonce()` (#350).

Open backlog lives in GitHub issues, not in docs.

## License

[AGPL-3.0](LICENSE).
