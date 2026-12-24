# Security

This is a pre-release, unaudited prototype. Nothing is released and no pages
are hosted. Beyond local networks and simulators, it has only been exercised in
throwaway Solana devnet test runs (recorded in [docs/HISTORY.md](docs/HISTORY.md);
not a release). **Do not use it with real money**, and do not build a deployment
that holds real money from it.

## Reporting a problem

Please report a vulnerability privately through GitHub's private
vulnerability reporting: on this repository's **Security** tab, choose
**Report a vulnerability**. Do not open a public
issue, pull request or discussion for it.

A useful report says which part and which commit it concerns, what an
attacker needs (keys, accounts, a dishonest page or RPC), the steps
or a transaction that shows it, and what it costs the owner. A failing test
is welcome. Reports are read by the project owner. There is no bug bounty,
and no response time is promised.

## Scope

In scope, at the latest commit of the default branch (or of the branch a
report names):

- `programs/vault`: the Solana program
- `formal` and `formal-extracted`: the proofs, including a description in
  [CLAIMS.md](formal/CLAIMS.md) that says more than its theorem
- `packages/vault-client` and `packages/kit`
- `apps/approval-page`: the approval and setup pages
- `integrations/hermes`: the Hermes agent plugin
- `scripts/` and `.githooks/` (leak gate, release manifest, and build/verification scripts)

Out of scope:

- Limits already listed under "Known limits" in
  [docs/STATUS.md](docs/STATUS.md) or "Where money can get stuck or be lost"
  and "What must be trusted" in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md),
  unless the report shows a worse consequence than the one listed
- Bugs in Solana, the Internet Computer, browsers, passkey providers, RPC
  providers or other dependencies themselves. Please report those to their
  maintainers
- Copies or deployments of this code that someone else runs

## What has and has not been checked

The code has had AI-assisted reviews directed by the owner. Lean 4 checks
theorems about a hand-written model of the vault ([every claim](formal/CLAIMS.md)),
and [formal-extracted/](formal-extracted/README.md) extracts the plain-data rules
of all 20 instructions and the passkey byte checks from `programs/vault/core`
with Charon and Aeneas and proves them against that model. The program's wrappers
around those rules, compilers, Solana runtime and CPIs, JavaScript code, RPCs,
and browser UI remain unverified and unaudited within this project.
[docs/STATUS.md](docs/STATUS.md) lists what was tested, on which commit, and
what was not tested.
