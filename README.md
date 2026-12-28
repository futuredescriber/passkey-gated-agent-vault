# Passkey-gated agent vault

An AI trading agent needs a key to trade, and a key that can trade can
usually also withdraw: this Solana vault lets an agent propose and execute
trades, but only the owner's passkey can approve them, and the agent cannot
withdraw.

**Pre-release, unaudited prototype.** Nothing is released and no pages are
hosted. Beyond local networks and simulators, it has only been exercised in
throwaway Solana devnet test runs (recorded in [History](docs/HISTORY.md); not a
release). The first agent adapter, a
[Hermes plugin](integrations/hermes/agent-vault/README.md), can propose trades
and carry out approved ones, but it has no router of its own: the route
for a trade comes from elsewhere, such as Jupiter's API. **Do not use it with real money.** This code was written
with AI assistance, directed by its owner, and has not been independently
audited.

![Passkey-Gated Agent Vault — 1. The Big Picture](docs/diagrams/diagram-1-big-picture.jpg)

```mermaid
flowchart LR
    W["Owner's funding wallet"] -->|"1. signs wallet_open (tag 29) + funds SOL"| P["Vault program<br/>(Solana)"]
    O["Owner's passkey<br/>on the setup & approval pages"] -->|"2. kind-14 opening proof; approves each trade"| P
    K["Owner's kit"] -.->|"verifies release, opening & vault"| P
    W -.->|"later plain-SOL top-ups via intake + sweep_in"| P
    A["AI agent key"] -->|"3. prepares ALT; proposes & executes approved swaps"| P
    P -->|"4. withdrawals & closing pay only"| W
```

**What it is built to stop** (each is checked by the program and covered by
the tests below, which is not proof):

- The agent key approving a trade, withdrawing, or sending money anywhere but
  into an approved swap.
- An approval being reused, changed, or used on another vault, program, or
  action, or after it expires; a swap taking more than the approved input or
  returning less than the approved minimum.
- Opening a vault with unauthorized sibling instructions piggybacked onto the
  funding transaction (`wallet_open` allows only its `secp256r1` check plus
  `ComputeBudget`, `Lighthouse`, and `SPL Memo v2`).
- Withdrawals or closing paying any wallet other than the funding wallet
  enrolled by both the wallet signature and the owner's passkey at opening.

**What it does not stop:**

- Whoever holds the program's upgrade authority changing its rules. The
  program is not locked, so every point above holds only while nobody
  upgrades it.
- Bugs in the Solana runtime, the secp256r1 precompile, or validator
  consensus; bugs or upgrades in the programs it calls (System, SPL Token,
  Token-2022, associated-token-account) or allowlisted sibling programs.
- Losses inside an approved trade: the program reads no price feed or
  oracle, so the outside programs in a swap's route can return anything down
  to the approved minimum, and a bad trade the owner approves still loses
  money.
- A dishonest page, browser, kit, or RPC misleading the owner about what they
  sign. The program never sees the browser's screen, and the kit and pages
  rely on their RPCs.

**Latest recorded test runs.** The commits and the full details are in
[Status](docs/STATUS.md#what-has-been-tested).

| Layer | Passed | What it covers |
|---|---|---|
| Program: Rust host tests | 76 and 5 | Passkey bytes, account layout, the daily limit, positions, token checks |
| Program: LiteSVM suite and fuzzer | 250 of 250, plus 50,000 fuzzer steps with no violation | All 22 instructions, accepted and refused |
| Program: local validator | 6 of 6 | Opens, trades and closes vaults on a real local node |
| Client and kit | 36 of 36, 233 of 233 | Transaction builders, release and opening checks, close and sweeps, against a simulated network |
| Hermes plugin | 92 Node, 41 Python; end to end 2 of 2 | Invitations, proposals, approval watching, execution |
| Pages | 139 unit, 84 browser | Setup, opening and approval screens, with a virtual passkey |
| Lean proofs | 55 and 37 certified claims | See [What is proved](#what-is-proved) |

[Status](docs/STATUS.md) lists everything tested and not yet tested (mainnet,
locked authorities, second-machine rebuilds, Android, and real swap routers).

## What is proved

**[Every claim, in plain words](formal/CLAIMS.md)**, with its theorem, the code
it covers, its limits and the command that checks it. Agents reviewing this
repository should start there.

Lean 4 checks 55 model claims about a hand-written model of the vault: where
money can go, what needs the owner's passkey, that no approval works twice, and
what the agent key can do alone. Another 37 extracted claims are about the Rust
rules themselves, translated with Charon and Aeneas. Most of them carry the
model's results over to those rules.

| Check it yourself | Needs |
|---|---|
| `node scripts/check-claims.mjs`: every claim is listed and its code references exist | Node |
| `scripts/check-extracted.sh`: the Lean matches the Rust, and the proofs hold | Docker |
| `node scripts/reviewer-demo.mjs`: rebuilds the program and runs the main checks | [Verifiable setup](docs/VERIFIABLE-SETUP.md) lists it |

Not proved:

- the code around those rules, the compilers, Solana, calls to other programs,
  RPCs and the pages;
- that a swap's route never pays from the vault's own account for the token
  being bought. This is assumed, because only the vault program can sign for
  that account;
- that a sleeve sells only what it bought, over a whole vault's life. The daily
  limit on buys is proved; one trade and sales have no limit;
- anything about prices or whether a trade is a good one.

This prototype is unaudited.
[Model and assumptions](formal/README.md) ·
[Rust rules and assumptions](formal-extracted/README.md)

## Read next

- **[Architecture](docs/ARCHITECTURE.md):** how it works today, where it is
  meant to go, and why it works this way.
- **[Review guide](programs/vault/REVIEW_GUIDE.md):** each promise of the
  program, where it is enforced and which tests attack it.
- **[Status](docs/STATUS.md):** what has been tested, what has not, known
  limits, and what must happen first. [History](docs/HISTORY.md) has every
  older test run.
- **[Verifiable setup](docs/VERIFIABLE-SETUP.md):** release manifests, lookup
  tables, opening checks, reviewer demo, and roadmap.
- **[Security](SECURITY.md):** how to report a problem and what is in scope.
- **[Diagrams](docs/diagrams/):** eight visual overviews covering the [big picture](docs/diagrams/diagram-1-big-picture.jpg), [user flow](docs/diagrams/diagram-2-user-flow.jpg), [on-chain accounts](docs/diagrams/diagram-3-onchain-accounts.jpg), [direct wallet opening](docs/diagrams/diagram-4-wallet-open.jpg), [trading loop](docs/diagrams/diagram-5-trading-loop.jpg), [exits and sweeps](docs/diagrams/diagram-6-exits-and-sweeps.jpg), [IC passkey pages](docs/diagrams/diagram-7-ic-passkey-pages.jpg), and [verification chain](docs/diagrams/diagram-8-verification-chain.jpg).

## How it works

- **Direct wallet-signed opening (`wallet_open`, tag 29):** The funding wallet
  and the owner's passkey (kind-14 assertion at counter 0) open, fund, and
  activate the vault in one atomic v0 transaction using a per-setup address
  lookup table (10 fixed accounts + up to 8 starter mints per sleeve). There is no
  helper service, no protocol opening fee, no unconfirmed intermediate state,
  and no compile-time key configuration.
- **Zero-config binary:** `programs/vault` compiles with plain
  `cargo build-sbf -- --locked` (or `programs/vault/test/build.sh` /
  `scripts/reproducible-build.sh`) with no address environment variables.
- **Single payout wallet:** Opening pays only Solana account rent shortfalls
  and the agent's starting fee float, wraps the remainder as wrapped SOL, and
  permanently enrolls the funding wallet as the sole destination for all
  withdrawals and closing proceeds. There is no backup wallet.
- **Later plain-SOL top-ups:** After opening, sending plain SOL to the vault's
  deposit (`intake`) address lets anyone wrap it into the treasury via `sweep_in`
  (tag 23) or `agent-vault sweep-in`.
- **A treasury that never trades:** Sleeve 0 only receives, holds, moves and
  pays out money; the program refuses any swap in it. Trading happens in up to
  three other sleeves, each with its own token list (or none, if the owner chose that), funded by moves
  that the passkey approves one by one ([design](docs/SLEEVES.md)).
- **Passkey-approved trading:** An agent can propose trades in a trading
  sleeve and execute approved ones, and cannot approve trades or withdraw. Expandable sleeves also allow
  passkey-approved mint additions (`add_token`, tag 28) and removals
  (`remove_token`, tag 34).
- **A daily limit the owner sets:** In any 24 hours, buys can spend at most this
  much more than sales bring back, for the whole vault, in SOL and in USDC. The
  passkey can lower it at once or raise it a day later, never above the maximum
  chosen at the opening. Single trades and sales have no limit
  ([what that leaves open](docs/ARCHITECTURE.md#trading)).
- **Immediate exit to source wallet:** The passkey (`exit`), the source
  wallet, or the per-vault refund key created by the kit (`close_to_source` /
  `agent-vault close`) can close the vault immediately and sweep all tokens
  and SOL exclusively back to the source wallet.

## Folders

| Folder | What is in it |
|---|---|
| `programs/vault` | The Solana program (3,968 lines of Rust: 1,681 in `src/` and 2,287 in `core/`, counted as in [Status](docs/STATUS.md#what-is-built)), LiteSVM tests, 10k-step fuzzer, local validator suite, and `Dockerfile.reproducible` |
| `packages/vault-client` | Zero-dependency instruction builders, passkey challenges, and account decoding |
| `packages/kit` | The owner's CLI (`agent-vault`): builds setups, manages ALTs, checks releases/openings, closes vaults, sweeps top-ups and stray tokens |
| `apps/approval-page` | The static approval and setup pages (`#do=open`, `#do=enrol`, `#do=wallet-open`, `#do=check`, approval screens) and Playwright E2E suite |
| `integrations/hermes` | The Hermes agent plugin (`agent-vault/`), verifier copy script, and Node/Python/local-validator tests |
| `formal` | Machine-checked Lean 4 specification, and the [index of every claim](formal/CLAIMS.md) |
| `formal-extracted` | The plain-data rules of all 22 instructions and the vault account's fields, extracted from the Rust with Charon and Aeneas, with proofs against the model's steps (in CI, and one command in a pinned container) |
| `scripts` | Leak gate, release manifest generator, reviewer demo, and reproducible build/verification wrappers |

The earlier receipt/helper/Fueler prototype is preserved on the
`archive/dual-opening-with-helper` tag. See each folder's README for how to
build and test it, and [AGENTS.md](AGENTS.md) before changing anything.

## Licence

MIT, see [LICENSE](LICENSE).
