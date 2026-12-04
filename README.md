# Passkey-gated agent vault

An AI trading agent needs a key to trade, and a key that can trade can
usually also withdraw: this Solana vault lets an agent propose and execute
trades, but only the owner's passkey can approve them, and the agent cannot
withdraw.

**Pre-release, unaudited, local-only prototype.** It has been tested only on
local networks and in simulators, nothing is deployed, no adapter for a
specific agent exists yet, and outside the tests no tool proposes or
executes trades yet. **Do not use it with real money.** This code was
written with AI assistance, directed by its owner, and has not been
independently audited.

```mermaid
flowchart LR
    W["Owner's source wallet"] -->|"1. first SOL transfer"| D["Deposit address"]
    H["Helper<br/>(script or IC canister)"] -->|"2. verifies deposit receipt, sends open"| P
    D --> P["Vault program<br/>(Solana)"]
    K["Owner's kit"] -.->|"checks the vault"| P
    O["Owner's passkey<br/>on the setup and approval pages"] -->|"3. turns the vault on; approves each trade"| P
    A["AI agent key"] -->|"4. proposes trades; executes approved ones"| P
    P -->|"5. withdrawals and closing pay only"| W
```

**What it is built to stop** (each is checked by the program and covered by
the tests below, which is not proof):

- The agent key approving a trade, withdrawing, or sending money anywhere but
  into an approved swap.
- An approval being reused, changed, or used on another vault, program or
  action, or after it expires; a swap taking more than the approved input or
  returning less than the approved minimum.
- Withdrawals or closing paying any wallet other than the source wallet
  confirmed by the owner's passkey.

**What it does not stop:**

- Whoever holds the program's upgrade authority changing its rules. The
  program is not locked, so every point above holds only while nobody
  upgrades it.
- Bugs in the Solana runtime, the secp256r1 precompile or validator
  consensus; bugs or upgrades in the programs it calls (System, SPL Token,
  Token-2022, associated-token-account); and faults of the Internet Computer
  subnet that would run the helper canister.
- Losses inside an approved trade: the program reads no price feed or
  oracle, so the outside programs in a swap's route can return anything down
  to the approved minimum, and a bad trade the owner approves still loses
  money.
- A dishonest page, browser, kit or RPC misleading the owner about what they
  sign, which wallet they confirm, or the deposit address. The program never
  sees the browser's screen, and the kit, page and helper believe their RPCs.

**Historical baseline tests** (local runs on 2026-12-02 on `79f328a`; details in
[Status](docs/STATUS.md)):

| Layer | Passed |
|---|---|
| Program: Rust unit tests | 38 |
| Program: instruction tests in LiteSVM, including the fuzzer's tests | 246 |
| Program: seeded stateful fuzzer, default seed | 10,000 steps, 23,434 vault checks, 0 broken invariants |
| Client, kit and script helper unit tests | 25, 389 and 35 |
| Internet Computer helper: host tests, and PocketIC | 13 + 17, and 17 (0 `ic-cdk` panics or timer warnings) |
| Fueler prototype: host tests, PocketIC, and transaction vectors in LiteSVM | 25, 40 and 6 |
| Pages: unit tests, and end-to-end in headless Chromium with a local validator | 172, and 72 |

For the receipt-based helper and client verification results, see [Status](docs/STATUS.md#policy-1-verification). Suites omitted from the earlier release-hygiene run included the local-validator tests,
the script helper's end-to-end suite (last run in full, 25 of 25, on
`b1bfb30`, before later helper and kit fixes) and the mainnet-fork tests.
[Status](docs/STATUS.md) has their last results and everything not yet
tested.

A machine-checked Lean 4 specification models the vault, receipt helper and fueler at `943fd3f`. Its payout proof covers an adversarial helper and its concrete trace reaches confirmation, swap settlement, withdrawal and close. The proofs apply to the model. Compilers, Solana runtime and CPIs, RPCs and browser UI are outside their scope. This prototype remains unaudited. [Specification and trust boundaries](formal/README.md)

## Read next

- **[Architecture](docs/ARCHITECTURE.md):** how it works today, where it is
  meant to go, and why it works this way.
- **[Status](docs/STATUS.md):** what has been tested, known limits and what is
  next.
- **[Cycles](docs/CYCLES.md):** measured canister size, documented Internet
  Computer cycle costs and helper funding options.
- **[Security](SECURITY.md):** how to report a problem, and what is in scope.

## How it works

- The helper opens the vault from a finalized deposit receipt. Policy 1 requires one ordinary signed transfer of at least 0.06 SOL into an intake that held less than 0.06 SOL. Other senders are not scanned. If smaller transfers together reach the threshold before a qualifying deposit, the funds are stranded.
- The kit and setup page independently verify the finalized vault, its tag-21 opening and the earlier deposit. Keep both transaction signatures. The owner's passkey then confirms the source wallet.
- That wallet (the source wallet) is then the only wallet that withdrawals
  and closing can pay. (At opening, the agent's fee money, the helper's
  network-fee refund and a contribution towards running costs also leave,
  and so do the inputs of approved trades.)
  There is no backup wallet and no refund: money sent before the vault is on
  can get stuck. A refund key, made by the kit, can only close a vault that
  is on, which pays the source wallet.
- Every trade needs a passkey approval from the owner. The program checks it.
- An agent can propose trades and execute approved ones. It cannot approve or
  withdraw.

## Folders

| Folder | What is in it |
|---|---|
| `programs/vault` | The Solana program and its tests, including a seeded stateful fuzzer |
| `packages/vault-client` | Instruction builders and account decoding |
| `packages/kit` | The owner's command: builds a setup and checks the vault |
| `packages/helper-script` | The local script helper, and the end-to-end test |
| `canisters/helper` | The Internet Computer helper canister (PocketIC-tested locally) |
| `canisters/fueler` | A prototype canister that would sell SOL for cycles (tested locally only, not deployed, and not connected to vaults) |
| `test-vectors` | Historical test cases for the first-sender rule that preceded Policy 1 |
| `apps/approval-page` | The approval and setup pages |

See each folder's README for how to build and test it, and `AGENTS.md` before
changing anything.

Every build of the program needs `AGENT_VAULT_HELPER`, the address of the
only key that can open vaults, and `AGENT_VAULT_CYCLES_RECIPIENT`, the address
`open` pays each vault's contribution to, and fails without either. The tests
use a public test key that anyone can sign with and a public TEST recipient.
**Never deploy a build made with either, not even on devnet.** The
recipient is meant to be a separate canister's address. No such canister is
deployed. A prototype, the Fueler (`canisters/fueler`), is built and tested
locally only, and whether it, or another route, will turn that SOL into
cycles is undecided ([Cycles](docs/CYCLES.md)).

## Licence

MIT, see [LICENSE](LICENSE).
