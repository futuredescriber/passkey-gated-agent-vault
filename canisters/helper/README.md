# Internet Computer opening helper

Pre-release, unaudited, local-only prototype. The helper verifies a finalized Solana deposit and signs a tag-21 opening for the compiled vault program and cycles recipient. Nothing is deployed.

## Interface and receipts

`poke_open(setup_bytes, deposit_signature)` accepts a canonical base58 encoding of a 64-byte signature. The update checks the setup locally, verifies the candidate and checks the intake balance before reserving queue space. A rejected candidate can be replaced on a later request. Once admitted, the verified deposit stays bound to the setup. `status(deposit_address)` returns the deposit signature and, once signed, the opening signature. A sent signature can change after proven expiry. Completed entries retain both locators until bounded eviction. Clients should keep the verified receipts. `health()` reports queue, signing quota and cycle balance. See [the Candid interface](helper.did).

## Policy 1

The binary decoder accepts legacy and v0 transactions. It matches the first signature, resolves unique static and loaded keys, validates signer and writable ranges, lookup counts and instruction indices, and checks successful metadata with an explicit inner-instruction list. Exactly one instruction may touch the writable intake, including as a program or inside a CPI. It must be a top-level ordinary System transfer from an allowed static signer. Its amount must be at least 60,000,000 lamports, the prior intake balance must be below that threshold and the exact balance increase must equal the transfer.

One finalized account batch at or after the receipt slot must show an absent or System-owned empty prefunded vault and a System-owned empty intake. Both must be non-executable when present. The intake must still hold the receipt's post-balance and enough to cover vault rent (2,272 bytes), token-account rent (165 bytes), the agent fee, the helper refund, the 3,000,000-lamport contribution and one remaining lamport.

Other senders are not scanned. If individually subthreshold payments take the intake to 0.06 SOL or more before a qualifying receipt, later deposits cannot qualify. That setup's funds are stranded. There is no pre-open refund.

## Transport and signing

The adapter implements the [SOL RPC v1.4.0 interface](https://github.com/dfinity/sol-rpc-canister/tree/sol_rpc_canister-v1.4.0). Installation selects Devnet, its genesis hash, the threshold key name and an optional SOL RPC principal (default `tghme-zyaaa-aaaar-qarca-cai`). The mock principal is used locally. Both the quote and paid call have a 300-second timeout. Before each call the helper checks that its attached cycles, transmission and response/callback reservations leave the configured floor intact. The helper requires two-of-three consensus. The base64 transaction estimate defaults to 64 KiB, configurable from 16 to 512 KiB. A response-size rejection permits one retry at up to four times the estimate, capped at 512 KiB. Genesis and rent use `jsonRequest`.

Finalized slot and block reads supply a produced blockhash and height, with bounded fallback for skipped slots. The typed Ed25519 signing interface accepts only the 11-account tag-21 opening. The network-fee refund, including priority fees, cannot exceed 500,000 lamports. Admission cooldowns, queue limits, a daily signing quota and cycle floor bound work. Signed bytes enter state before sending. Resends reuse those bytes. Signature status includes historical search. Confirmation requires a matching finalized vault at or beyond the status slot. Expiry requires a finalized produced height strictly above the signing height plus 150 and a vault read at or beyond the produced slot. A matching vault together with finalized signature success completes the item. An unresolved or contradictory result cannot authorize a fresh signature. Sanitized send errors accompany parking, including the error-56 cycles-recipient hint.

Stop the canister before upgrading. Stable state version 3 carries receipts and validated RPC configuration. Restoration consumes its snapshot by writing a tombstone. Older state has no migration.

## Local verification

Use Rust 1.100.1 with `wasm32-unknown-unknown`, Node and PocketIC server 16.1.0. From this directory, with dependencies available locally:

```sh
export AGENT_VAULT_PROGRAM_ID=VauLtProgram1111111111111111111111111111111
export AGENT_VAULT_CYCLES_RECIPIENT="$(node ../../programs/vault/test/test-recipient.mjs)"
scripts/build.sh --features test-keys
cargo test --locked --features test-keys --lib --test witness --test pure_vectors
cargo build --manifest-path tests/mocks/Cargo.toml --locked --release --target wasm32-unknown-unknown --target-dir target
cargo test --locked --features test-keys --test pocket_ic -- --test-threads=1
```

The test build emits a warning and is for local use only. The default build rejects public TEST keys, including a spoofed Cargo feature environment variable. PocketIC uses the real helper Wasm and local threshold signatures with a mock SOL RPC canister. Live RPC agreement, live subnet costs and deployment remain untested.
