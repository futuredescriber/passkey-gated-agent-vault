# Working in this repository

This repository holds a pre-release, unaudited prototype. Everything
committed here, including commit messages, author names and emails, and
old revisions, must be fit to publish. "Passkey-gated agent
vault" is a working name; commands and settings still say "agent-vault".

## What it is

A Solana vault designed for any AI trading agent to plug into. The first
adapter is a Hermes plugin (`integrations/hermes/agent-vault`). Nothing is
released and no pages are hosted (only throwaway devnet test runs recorded in
`docs/HISTORY.md` exist). The vault does not
exist until its owner funds and opens it directly (`wallet_open`, tag 29) in
one transaction signed by both the funding wallet and the owner's passkey. The
funding wallet becomes the vault's sole payout wallet, and the owner's passkey
approves every trade. Agents can propose and execute approved trades, but not
approve them. Keep trading strategies and analysts out of this repository. (The
earlier receipt/helper/Fueler prototype is preserved on the
`archive/dual-opening-with-helper` tag.)

Read `docs/ARCHITECTURE.md`, then `docs/STATUS.md`. If they disagree with the
code or tests, trust the code and tests, and report the difference.

## Keeping the docs right

- `docs/ARCHITECTURE.md` says how it works. Change "What is built" only when
  the code changes, and "Where it is meant to go" only when the owner decides
  something. Never describe a goal as if it were built.
- `docs/STATUS.md` is the current state, and stays short: the latest result of
  each check with its commit, what is not tested, and every open limit. Update
  it in place when a task ends. Remove a limit only when it no longer holds.
  Never list a test that was not run.
- `docs/HISTORY.md` is the record. Add an entry at the top of its test runs when
  a task ends (commands, results, what was not run), and never rewrite old ones.
- Folder README files have the exact rules and commands. Link to them
  instead of repeating them.
- `SECURITY.md` says how to report a problem. `LICENSE` is MIT.

## Layout and checks

- Top-level areas: `programs/vault` (with its pure rules crate in
  `programs/vault/core`), `packages/vault-client` (no folder README; run
  `npm test`), `packages/kit`, `apps/approval-page`, `formal`, and
  `formal-extracted` (the Charon/Aeneas extraction of `programs/vault/core`
  and its proofs in `formal-extracted/Proofs/`, on the same Lean version as
  `formal`, which it uses as a path dependency;
  `formal-extracted/README.md`), and `integrations/hermes` (the Hermes plugin
  in `agent-vault/`, with its README; its scripts and tests sit beside it).
- `integrations/hermes/agent-vault/verifier` holds exact copies of
  `packages/kit` and `packages/vault-client`. After changing either, run
  `node integrations/hermes/scripts/verifier.mjs copy`, then `check`.
- `.github/workflows/checks.yml` has the fast baseline commands (JS unit tests,
  page file checks, Rust host tests, leak gate, and Lean 4 checks). Run the
  relevant checks for every area you change. Heavy suites (LiteSVM, fuzzer,
  Playwright, local validator) are documented in each folder's README.
- `apps/approval-page` ships copies of shared checking/client code and
  `PAGE_HASHES`. After changing `packages/vault-client`, `packages/kit`
  verification logic, or `apps/approval-page`, run `node scripts/page.mjs check`
  in `apps/approval-page`.
- `formal/` holds a hand-written Lean 4 model of the program (`formal/README.md`).
  Never claim its proofs cover unmodeled Rust or JS changes.
- `formal/CLAIMS.md` says what each certified theorem means. After changing a
  theorem, or renaming Rust that it names, update it and run
  `node scripts/check-claims.mjs`.
- After changing `programs/vault/core`, `formal` or `formal-extracted`, run
  `scripts/check-extracted.sh` (needs only Docker; it runs
  `formal-extracted/extract.sh --check` and `formal-extracted/check.sh` in a
  pinned container), or report that it was not run.

## Rules

- Never change the GitHub repository's visibility without the owner's
  explicit approval.
- Fresh history only. Code arrives as cleaned copies: never copy `.git` data,
  merge, or cherry-pick from another repository.
- Nothing personal: no owner names (except the owner's public attribution in
  `LICENSE`), local account names, assistant names, hostnames, chat or user
  ids, personal wallet addresses, `/Users/<name>` paths, secrets or tokens, or
  private plans and reviews.
- Commit with a GitHub noreply email, and with `TZ=UTC` set.
- Never commit key files. Throwaway devnet keys live outside the repository.
- Keep to the scope the owner has approved; ask before adding a feature.
- Every commit message ends with a `Co-Authored-By:` trailer for the
  committing agent.

## Limits for agents

- Local networks and Solana devnet only: throwaway keys, fake funds. No
  mainnet transactions and no real money. Creating an Internet Computer
  canister, buying cycles, or hosting a page publicly each needs the owner's
  approval first.
- The program must never hold real money as it is: it is unaudited,
  nothing is locked yet, and `docs/STATUS.md` lists what must happen first.
- No `sudo`, no system services, no one's API keys. Do not read `.env` or key
  files other than this project's own throwaway test keys. Toolchains may be
  installed in user space from their official sources.
- Report what was not tested. Never call anything here safe or audited.

## Leak gate

- Once per clone: `git config core.hooksPath .githooks`. The hooks check
  staged content, the commit identity, messages and pushed history, and also
  load `~/.config/agent-vault/leak-patterns-private.txt` when it exists. That
  file is never committed.
- Run `scripts/leak-gate.sh` and `scripts/leak-gate.sh --history` before
  pushing (set `LEAK_GATE_EXTRA=~/.config/agent-vault/leak-patterns-private.txt`
  when that file exists, as manual runs do not source `.githooks/leak-gate-env.sh`).
  Never weaken a pattern to get a commit through, and never use `--no-verify`.
- The leak gate flags any 32+ character base58 string not in
  `scripts/leak-patterns.txt`'s `[allow]` list; in new tests and docs, use
  readable `...111111111111` placeholders rather than random base58 addresses.
