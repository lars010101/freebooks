# Security

freeBooks keeps a company's books, so security reports are welcome and handled first.

## Reporting a vulnerability

Please **don't open a public issue**. Report it privately on GitHub: the repository's **Security** tab → **Report a vulnerability**. Include what you found, how to reproduce it, and which version or commit you used.

You'll get an answer within a week. Once a fix is released, the advisory is published, with credit to you unless you'd rather not.

## Supported versions

Fixes go into the latest release and `main`. There are no backports to older releases: update to the latest.

## How freeBooks is meant to run

- On one computer, listening on `127.0.0.1` only (the default). To reach it from other devices, put HTTPS in front: see [docs/remote-access.md](docs/remote-access.md).
- Everyone signs in (password, optional two-step sign-in); scripts and agents use API tokens. See [docs/sign-in-spec.md](docs/sign-in-spec.md).
- Nothing about your books leaves the computer except what you send to an AI provider or exchange-rate service you choose. API keys are stored encrypted.

## Dependencies

Few on purpose: every dependency is code that runs with access to your books. Before adding one, check that it is maintained, widely used and has few dependencies of its own; prefer what Node already provides. Installs use the lockfiles (`npm ci`). CI fails on known high or critical vulnerabilities (`npm audit --omit=dev`), and Dependabot proposes updates weekly.
