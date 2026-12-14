# Sign-in Spec

Issues: #334 (user logins), #335 (authenticate every route), #346 (Access roles mean nothing in the browser). Draft 2026-12-13, for review.

## 0. Why

Today freeBooks trusts every request that reaches it. The browser never says who is using it, so:

- anyone who can open the page is, in effect, owner of every company;
- the roles on Settings → Access only restrict API tokens and the agent;
- the action API also takes a `userEmail` in the request body as given — a caller can claim to be anyone;
- pages, file downloads (`/api/attachments/…`), report endpoints and the backup download need nothing at all.

The DNS-rebinding and foreign-origin checks (2026-12-11) stop other websites, not people. Before freeBooks is opened to a network, every request must come from a signed-in person, an API token, or the in-process agent.

## 1. What exists today

| Piece | Where | Keeps |
|---|---|---|
| Roles per company: owner, data_entry, viewer, agent | `user_permissions` (email, company_id, role) | yes — sign-in adds *who*, roles stay *what* |
| API tokens (Bearer), hashed | `api_tokens`, `auth.resolveToken` | yes, unchanged |
| `FREEBOOKS_AUTH_MODE=token-remote` (non-loopback callers need a token) | `auth.remoteTokenRequired` | replaced by §6 |
| Host / Origin checks | `security.requestGuard` | yes (also the CSRF defence, §4) |
| Self-asserted `userEmail` in the action body | `handleApiRequest` | **removed** for browser calls |

## 2. Accounts

New table `users`:

| Column | |
|---|---|
| `email` | primary key, lower-cased |
| `password_hash` | scrypt (Node's built-in `crypto.scrypt`, N=2^15, r=8, p=1, 16-byte salt), stored as `scrypt$N$r$p$salt$hash` — no new dependency |
| `must_change_password` | set when an owner sets or resets it |
| `created_at`, `last_login_at`, `disabled_at` | |

- A person is someone with a row in `users`; what they may do in each company stays in `user_permissions`.
- Agents (role `agent`) have no password and can't sign in; they use API tokens or run in-process, as today.
- Passwords: at least 10 characters, no composition rules (NIST 800-63B); refuse the 1 000 most common passwords (a list shipped in the repo).

## 3. First run and existing installs

When no `users` row has a password, every page goes to **Create the owner account** (email, password twice).

- From this computer (loopback), the form is enough.
- From anywhere else, it also asks for a **setup code** that the server prints to its own log/terminal at start (like Jupyter's token). Whoever reaches a fresh install over the network first can't claim it.
- The account becomes owner of every existing company (`company_id = '*'`). On an existing install the email is pre-filled with the existing owner (`owner@me.me` on yours).

Other users are added on Settings → Access as today, now with **Set password…**; they must change it at first sign-in.

## 4. Sessions

- Sign-in creates a random 32-byte session id; only its SHA-256 is stored (new table `sessions`: id_hash, email, created_at, last_seen_at, expires_at, user_agent).
- Cookie `fb_session`: `HttpOnly`, `SameSite=Strict`, `Path=/`, `Secure` when the request came over HTTPS.
- Lifetime: ends after **12 hours unused** or **14 days** in all — both are settings (Settings → Access, owners of every company; stored for the install in `auth-settings.json` next to the database), with those defaults. Sign out deletes the row; changing a password ends every other session of that person.
- CSRF: `SameSite=Strict` plus the existing Origin check on every state-changing request.

## 5. What needs sign-in

A middleware before every route:

| Route | Without a session |
|---|---|
| `/login`, `/logout`, `/setup`, `/health`, `/public/*` (CSS/JS/fonts) | open |
| pages (`/`, `/:company/…`) | redirect to `/login?next=…` |
| `/api/*` (action API, attachments, reports, downloads) | `401` JSON |
| `/db/*` (static folder: today it serves the whole `db/` source folder — schema, migrations, import scripts) | narrowed to `/db/currencies.json`, the one file pages fetch; behind sign-in like the rest |

Who the caller is, in order: a Bearer token → that token's email; else a session → its email; else the in-process agent; else nobody. The action body's `userEmail` is ignored for all of these (kept only for the in-process agent's own dispatch).

Role checks then run as today, now for browser users too. Install-wide actions (restore, backup folder, backup download) keep needing an owner of every company.

## 6. Turning it off

- **Default: on**, for every install.
- `FREEBOOKS_AUTH=off` turns it off, and is **refused unless freeBooks listens on this computer only** (127.0.0.1 / ::1). Settings → Access then says: "No sign-in: everyone who can open freeBooks on this computer is owner."
- `FREEBOOKS_AUTH_MODE=token-remote` is retired (sign-in covers it); `trust` maps to `FREEBOOKS_AUTH=off`.

## 7. Brute force

- Per email and per IP address: after 5 failed sign-ins, each further try waits (1 s, 2 s, 4 s … up to 60 s); after 20 in an hour the email is locked for 15 minutes.
- The answer never says whether the email exists ("Wrong email or password").
- Counters live in memory (a restart resets them); a lock is also written to the log.

## 8. Forgotten passwords

freeBooks sends no email (privacy rule), so:

- an owner sets a new temporary password for another user on Access (they change it at next sign-in);
- a lost owner password is reset from the computer itself: `node api/src/index.js --reset-password you@example.com` prints a temporary one. Having the machine is the proof.

## 9. Screens

- **Sign in**: email, password, "Sign in". No "remember me" (the session already lasts).
- **Create the owner account** (§3), **Change password** (forced, or from the user menu).
- Topbar: the person's initial as a user menu — Change password, Sign out.
- Settings → Access: a Sign-in column shows only exceptions (No password yet, Temporary password, Disabled); per row **Set a temporary password** (P; shown once, they choose their own at next sign-in) and **Disable / Enable** (D; disabling ends their sessions). Not on your own row, not for agents. Owners of every company only. A person with a grant for all companies shows once. — built 2026-12-13 (phase 2).

## 10. Later (separate issues)

- Two-step sign-in with an authenticator app (TOTP) — #349, built 2026-12-14: optional per person (account menu → Two-step sign-in; QR drawn on the server), code asked after the password (5 tries, then the password again), each code works once, 10 recovery codes shown once and stored hashed; turning it off needs the password; an owner of every company turns it off for someone else (S on Access).
- Sign-in audit log — #341.
- Who posted each voucher — #325, which this unblocks (created_by from the session).

## 11. Tests

- The test helpers start servers with `FREEBOOKS_AUTH=off` unless a test asks for sign-in, so the existing suite keeps working; a new `auth.test.js` covers §3–§8 with sign-in on.
- Contract: every route in the app's route table, called without a session, answers 401/redirect except the §5 open list (a test walks Express's router so a new route can't be forgotten).

## 12. Decisions (2026-12-13)

1. A purely local install may skip sign-in (§6), with the warning on Access.
2. Session lifetimes are settings, defaults 12 h unused / 14 days.
3. Build the security part first — §3–§8 with a single owner account, the session settings and sign out — then the multi-user screens on Access (§9's Set password, disable).
