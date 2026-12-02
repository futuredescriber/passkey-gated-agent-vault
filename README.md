# Passkey-gated agent vault

A Solana vault designed to plug into any AI agent's trading flow. No adapter
for a specific trader exists yet. This is a working name: a passkey controls
access, and its private key is never stored in the vault.

Pre-release and unaudited. So far it has been tested only on local networks.
**Do not use it with real money.**

- **[Architecture](docs/ARCHITECTURE.md):** how it works today, where it is
  meant to go, and why it works this way.
- **[Status](docs/STATUS.md):** what has been tested, known limits and what is
  next.
- **[Cycles](docs/CYCLES.md):** measured canister size, documented Internet
  Computer cycle costs and helper funding options.

- Nothing exists on-chain until the owner sends the first transfer. A helper
  reads who sent it and opens the vault. The owner's kit checks the vault
  without trusting the helper. The setup page checks it again, and there one
  tap of the owner's passkey turns the vault on and confirms that wallet.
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

| Folder | What is in it |
|---|---|
| `programs/vault` | The Solana program and its tests, including a seeded stateful fuzzer |
| `packages/vault-client` | Instruction builders and account decoding |
| `packages/kit` | The owner's command: builds a setup and checks the vault |
| `packages/helper-script` | The local script helper, and the end-to-end test |
| `canisters/helper` | The Internet Computer helper canister (PocketIC-tested locally) |
| `canisters/fueler` | A prototype canister that would sell SOL for cycles (tested locally only, not deployed, and not connected to vaults) |
| `test-vectors` | The first-sender rule, and test cases shared by every implementation |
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
