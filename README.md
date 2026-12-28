# freeBooks

**Open-source double-entry bookkeeping for companies that want to own their books.** Everything is in one file on your own computer or server: no cloud, no subscription.

- **One engine, any country.** National rules (chart of accounts, tax codes, returns, due dates) are [country packs](#country-packs) that plug in. Use one that exists, improve it, or add your own.
- **AI with a human in the loop.** AI reads bills and bank statements and proposes bookings; a person reviews and approves each one before it reaches the ledger. freeBooks works without AI too.
- **Several companies, currencies and people** in one installation, each person with their own sign-in and role.
- **Built for the keyboard**, with language packs for the interface.

**License:** AGPL-3.0 · **Stack:** Node.js, Express, DuckDB · [Install](#getting-started)

## Who it's for

Whoever keeps the books: an owner, a bookkeeper, an accounting department, or someone who looks after several companies. It fits best where the work is supplier bills, bank lines, currencies and closing.

**Customer invoicing** is new, and off until you turn it on under Settings → Bookkeeping. It covers customers, invoice settings, making and issuing invoices (numbered, checked and booked), the printed invoice, saved as PDF by the browser, with a payment QR code if you turn it on, payments (in parts, too much, small differences, foreign currency), credit notes and refunds, and matching the bank file’s payments to invoices for you to approve, aging, and a check of open invoices against the ledger. Not included: payment reminders and sending by email. The invoice rules are checked for Sweden only; Settings → Invoicing says how it is for your country. Sales to the Swedish public sector need an e-invoice, which freeBooks doesn't make, and ROT/RUT isn't covered.

**Not built yet:** payroll, inventory, and approval by two people. Bookings for the first two are made by hand or imported.

### How large can the books be?

freeBooks runs as one program with one database file. That keeps it simple to run and quick for reports, and it sets the limits:

| Vouchers per year | How it fits |
|---|---|
| Up to about 20,000 | **Recommended.** Balance sheet, profit and loss and trial balance open at once; a whole year's ledger or the reconciliation of a busy bank account takes about a second. |
| 20,000–100,000 | **Works, with care.** The statements stay quick, but a whole year's ledger takes up to 5 seconds and the program can use 2 GB of memory. Open the ledger by month. |
| Over 100,000 | **Not recommended.** Book daily totals from the shop or till system instead of every sale. |

People: a handful working at the same time. It isn't made for running on several servers.

*Measured on 2026-12-26 on a desktop with 8 cores, with five years of made-up books and three lines per voucher. A smaller computer is slower.*

## What it does

The same in every country:

- **Bookkeeping:** vouchers with account search, corrections by reversal, locked periods, attached documents, and a log of every change.
- **Supplier bills:** drafts, credit notes, part payments, one payment for several bills, duplicate warnings, aging. Invoice or cash method.
- **Bank:** import a CSV, PDF or picture of a statement. Lines are matched to open bills and your own rules first, then AI proposes the rest for your approval. Reconcile against the bank's balance.
- **Reports:** profit and loss, balance sheet, cash flow, changes in equity, trial balance, general ledger, VAT/GST return; compared over months or years.
- **Currencies:** rates from the ECB or Open Exchange Rates, exchange differences on payment, revaluation at the end of a period.
- **Year end:** a checklist that goes through the closing in order, with a button for each step.
- **Reminders:** what to file and when, from the country pack.
- **Cost and profit centers**, and **withholding tax**, when you turn them on.
- **People and roles:** view only, bookkeeping or owner, per company.
- **Backups:** daily, with restore from the app.
- **For agents:** an [MCP server](#mcp-server-agent-access) and an API where agents propose and people approve.

Every feature in detail: [docs/features.md](docs/features.md).

## Country packs

The bookkeeping itself knows no country. A company picks its country when it is created, and what is national comes from that country's folder in `db/jurisdictions/`.

A pack is never finished: rates, forms and dates change every year, and each pack covers some returns and not others. The table shows what is there today. Check the figures before you file, and [report](https://github.com/lars010101/freebooks/issues) or send a change for what is wrong or missing.

| Covers today | Sweden (`SE`) | Singapore (`SG`) | A new country |
|---|---|---|---|
| Status | In use | Preview: not maintained for filing | [Start from the template](db/jurisdictions/_template/README.md) |
| Chart of accounts | BAS | SFRS | `coa.json` |
| Profit & Loss, Balance Sheet | In K2's form, by BAS account number | General form | `statements.json` |
| Reporting standards | K2, K3 | SFRS | `jurisdiction.json` |
| Tax codes and return | Moms, on screen and as a file for Skatteverket; not margin scheme or withdrawals | GST F5, on screen; no InvoiceNow | `vat_codes.json` |
| Due dates | VAT, income tax, annual report | GST, ECI, income tax, annual return | `filings/` |
| Income tax return | INK2 as SRU files, for fiscal years ending September 2022 – August 2027 | – | needs work in the app |
| Move books in and out | SIE 4 (Fortnox, Visma, Bokio, Gredor) | – | needs work in the app |
| EU sales list | Per customer, with a file for Skatteverket | – | `filings/`, `emitters/` |
| Withholding tax codes | – | Common payments to non-residents | `wht_codes.json` |
| Tax on the year's result, closing | Suggested and booked | Suggested with the partial exemption, and booked | `jurisdiction.json` |

### Add or improve a country

For a new country, copy `db/jurisdictions/_template`, fill in the chart, tax codes and dates, and run `node tests/jurisdiction-packs.mjs`, which names what doesn't fit. A tax authority's own file format takes a few lines of code in the same folder. The [guide](db/jurisdictions/_template/README.md) goes through it file by file, and [docs/jurisdiction-pack.md](docs/jurisdiction-pack.md) describes every field. A test in the suite does the same with a made-up country, from new company to closed year.

A pack can contain code that reads everything in the books, so only use packs that come with freeBooks or that you have read.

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
| `FREEBOOKS_PACKS_DIR` | `db/jurisdictions` | Another folder of country packs, for developing one. Packs can contain code. |
| `FREEBOOKS_ADMIN_TOKEN` | Bearer token for `POST /api/admin/query` (SQL for diagnostics). **If unset, the endpoint is disabled (403).** When set it answers on this computer only, one statement at a time, read-only (SELECT-type statements, run in a transaction that is rolled back), and never reaches files, extensions or settings (COPY, ATTACH, INSTALL/LOAD, PRAGMA, SET, read_csv(), `FROM 'file'`). `FREEBOOKS_ADMIN_SQL_WRITE=1` also allows INSERT / UPDATE / DELETE (the test servers use it). Example: `FREEBOOKS_ADMIN_TOKEN=$(openssl rand -hex 32) node api/src/index.js`, then send `Authorization: Bearer <token>`. |
| `FREEBOOKS_BIND` | Bind address (default `127.0.0.1` — loopback only). Keep it: to reach freeBooks from other devices, put HTTPS in front with Tailscale, Caddy or Cloudflare Tunnel (`docs/remote-access.md`). A network address serves plain HTTP. |
| `FREEBOOKS_AUTH` | `off` turns sign-in off — refused unless freeBooks listens on this computer only (`FREEBOOKS_BIND` loopback). Then everyone who can open it is owner; roles apply to API tokens and the agent only. (`FREEBOOKS_AUTH_MODE=trust` means the same; `token-remote` is retired.) |
| `PORT` | HTTP port (default 3000). |
| `TZ` | Time zone for "today" (e.g. `Europe/Stockholm`). Default: the computer's own; a container runs in UTC unless you set it (`-e TZ=…`). |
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
│       ├── jurisdiction-packs.js  # cached jurisdiction-pack loader + integration gating
│       ├── report-registry.js  # report-type registry (pl, bs, cf, …, ar, sie)
│       ├── nav-registry.js     # sidebar nav registry (g-prefix page navigation)
│       ├── inbox.js            # unified inbox.list aggregator (Class A + Class B items)
│       ├── sie-export.js       # SIE 4 export (PC8/CP437)
│       ├── sie-import.js       # SIE 4 import (types 1-4, dryRun default true)
│       ├── reports.js          # mounts HTML report routes + page modules
│       ├── views.js            # shared view helpers
│       ├── boot-state.js       # startup state / agent-loop boot check
│       ├── bank-receipts.js    # which customer invoice a bank line pays
│       ├── settlement.js       # settlement helpers
│       ├── periods-page-service.js  # periods grid page service
│       ├── scheduler.js        # background job scheduler (scanners + GCs; FREEBOOKS_SCHEDULER=off)
│       ├── *-scanner.js        # notification scanners: fx, reminder, attachment-integrity, bills-due, reconciliation
│       ├── notifications.js    # notifications bell (raise/dedupe by issue_key)
│       ├── search.js           # global `/` search
│       ├── chat.js             # Chat with AI
│       ├── invoicing.js        # customer invoices: the on/off switch, the company's invoice settings, logo
│       ├── invoices.js         # customer invoices and credit notes: drafts, what they must contain, issuing
│       ├── receipts.js         # customer payments, open credit, refunds, write-offs, bad debts, year end on the cash method
│       ├── sales-list.js       # EU sales list: when one is due, what is in it, the file
│       ├── invoice-document.js # the printed invoice (A4), kept as issued
│       ├── payment-qr.js       # payment QR codes: UsingQR (Sweden), PayNow (Singapore)
│       ├── addresses.js        # how each country writes an address, and which parts it needs
│       ├── centers.js / wht.js / period-close.js  # cost/profit centers, withholding tax, year-end close
│       └── pages/              # one module per UI page (bank, payables, receivables, bill-edit, settings, inbox, documents, calendar, chat, reports-hub, …)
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
│   └── jurisdictions/          # jurisdiction packs (per pack: jurisdiction.json, coa.json, vat_codes.json, statements.json, account-defaults.json, filings/ descriptors, emitters/ file writers)
│       ├── SE/                 # Sweden — K2/K3, BAS, SIE + SRU integrations, ink2/annual-report/vat-return filings
│       ├── SG/                 # Singapore — SFRS, SFRS-SE
│       └── _template/          # starting point for adding new jurisdictions
├── locales/                    # language packs: en.json (catalog, generated from the code), sv.json, …; README.md for translators
├── tests/                      # integration + browser (Playwright) tests; lib/test-server.mjs
├── scripts/                    # fallback scripts (B9 in-process loop is primary)
│   └── freebooks-feed-watch.sh # fallback folder watcher (inotifywait)
├── reports/
│   ├── statement-layout.js     # a country's own P&L and Balance Sheet, from its pack's statements.json
│   ├── render.js               # shared report HTML rendering (P&L, BS, CF, SCE, TB, GL, …)
│   ├── generate.js             # CLI report generator
│   └── sources/                # report source data
├── docs/                       # living references
│   ├── features.md              # every feature in detail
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
| `vouchers` | One row per posted voucher: date, journal, number, text, source, what it reverses, who booked it and when. A number is used once per journal and fiscal year |
| `voucher_lines` | Its lines: account, debit/credit + `*_home` home-currency columns, FX rate, VAT, centers, bill link |
| `journal_entries` | View of the two together, one row per line. Read only: use it for reports and queries |
| `journals` | Journal types per company (MISC, BANK, ADJ, AP, …) |
| `journal_sequences` | Per-journal, per-year auto-incrementing reference counters |
| `journal_proposals` | Agent-proposed journals awaiting human review (`proposed`/`approved`/`rejected`); carries `_match_meta` JSON |
| `bills` | Accounts Payable bills (partner_name, amounts, currency, FX rate, status, `amount_paid`) |
| `invoices`, `invoice_lines`, `invoice_sequences`, `invoice_documents`, `company_logos` | Customer invoices (being built): the invoices with their lines, the number series (credit notes included), the printed invoices as issued, and the logo |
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
| `ar-aging` | AR Aging: what customers owe (as-of end date) | — |
| `ar-control` | AR Control Reconciliation: open invoices vs GL (as-of end date) | — |
| `ar` | K2 annual report composite (resultaträkning + balansräkning + noter; registry-driven, SE K2 / SG SFRS) | — |
| `sie` | SIE 4 export (PC8/CP437, IB/UB/RES/VER) — SE-only | — |

MoM/YoY apply only to `pl`, `bs`, and `cf`. YoY uses the company's defined fiscal periods. Report logic lives in DuckDB macros (`db/macros.sql`), reloaded on every server start.

**SRU / INK2 export (Skatteverket)** is served by dedicated endpoints:

| Endpoint | Purpose |
|---|---|
| `GET /api/:company/sru/ink2?period=&loss_cf=` | Generate INK2 blanketter (`blanketter.sru`); `&check=1` is a dry-run with warnings; refused (409) with `INCOMPLETE_MAPPING`, `CHOICE_NEEDED`, `UNBALANCED` or `YEAR_NOT_CHECKED` |
| `GET /api/:company/sru/info` | Generate INFO.SRU (`#IDENTITET`/`#MEDIELEV`/`#KONTAKT`); gated on required contact attributes |

Driven by `db/jurisdictions/<CC>/filings/ink2.json` descriptors + `db/jurisdictions/SE/emitters/sruLines.js`. Sweden only. `GET /:company/tax-return?period=` is a page to read the whole return through before filing: every row with its name on the form and last year's amount, printed or saved as PDF by the browser.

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
