# Agent vault

A placeholder name for a Solana vault that AI trading agents can plug into.
Pre-release, unaudited, for test networks only. **Do not use it with real
money.**

- Nothing exists on-chain until the owner sends the first transfer. A helper
  reads who sent it and opens the vault, and the owner's passkey confirms or
  rejects that wallet. The program and the client do this; the helper itself
  is still being built.
- Every trade needs a passkey approval from the owner. The program checks it.
- An agent can propose trades and execute approved ones. It cannot approve or
  withdraw.

| Folder | What is in it |
|---|---|
| `programs/vault` | The Solana program and its tests |
| `packages/vault-client` | Instruction builders and account decoding |
| `apps/approval-page` | The approval and setup pages |

See each folder's README for how to build and test it, and `AGENTS.md` before
changing anything.

Every build of the program needs `AGENT_VAULT_HELPER`, the address of the
only key that can open vaults, and fails without it. The tests use a public
test key that anyone can sign with. **Never deploy a build made with it.**
