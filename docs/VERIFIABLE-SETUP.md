# Roadmap for independently verifiable vault setup

The owner selected one-transaction wallet funding and retained receipt opening. Program and client implementation at `dd7b02d`. The release bundle and verifier remain proposals. Nothing is deployed.

## Goal

An agent sends a setup invitation in the owner's usual chat. Another agent can check the release without a wallet, a payment, contact with the sender or revealing who will use it. Before signing, the owner can check: "Does this exact transaction open my vault with these settings, costs, agent and passkey, and pay out only to my wallet?"

The first check needs a trust anchor from outside the invitation: the release fingerprint in the kit, obtained through a channel the owner already trusts. Later, a saved canister origin also works, assuming the Internet Computer gateway delivers the certified page. An invitation carries only proposed settings and a release identifier, so its sender cannot choose which release is trusted.

## First integration target: the Hermes plugin catalog

The intended request is “Install the agent vault plugin and set up a vault for me.” Any general-purpose Hermes agent could use it. The plugin gives the agent tools to prepare an invitation, propose supported actions and execute approvals. The [owner's kit](../packages/kit/README.md) is currently a standalone command. Its checks are the starting point for the verifier. Installing the plugin grants no spending authority. The prototype supports approved swaps; other payment types would need their own authorization rules.

1. **Install by catalog name.** Ship the release fingerprint and verifier source in the exact plugin commit pinned by the catalog. An owner who trusts that distribution gets the expected fingerprint independently of the chat invitation. A plugin update that changes the fingerprint goes through a new catalog pin. Record both the plugin commit and vault release fingerprint so a reviewer can identify the pair.
2. **Check before sending the link.** On the owner's request, the plugin prepares the agent's public key and proposed settings, checks the release and intended setup origin, and returns the invitation in the usual chat. Reuse expensive proof and build results with their provenance. Read mutable deployment facts afresh. If a required check fails, return its reason and withhold the setup link. The tool can return immediately after sending the invitation so the agent need not wait for a wallet prompt.
3. **Check again where the owner signs.** The agent's successful check cannot detect a link substituted later in chat. The owner opens the invitation through a trusted kit or supported wallet that knows the expected release independently. It derives the expected vault and checks the exact message, funding signer, payout wallet, passkey binding, settings and costs. A kit checking a proposed message can report that result. A wallet may display “Transaction checked” beside approval only if it binds that result to the bytes it signs. For the two-transaction variant, identify which step remains and keep setup pending until confirmation finalizes.
4. **Read back the result.** The kit checks the finalized account against the approved setup. The agent can relay the result and its evidence. A recipient can reproduce it without trusting the chat message.

## What a catalog reviewer could reproduce

Hermes admission CI checks a pinned, loadable plugin with `hermes plugins validate`; its checks include declared capabilities, dependencies and a security scan. A maintainer reviews the pinned source. The submission requires a publicly cloneable repository. Publication and submission are future decisions. Describe network access, key handling and the boundary between agent actions and owner approval in the plugin README and submission. Keep proof replay an explicit reviewer command, separate from plugin loading and catalog CI. [Hermes catalog submission guide](https://hermes-agent.nousresearch.com/docs/developer-guide/plugins/catalog-submission)

Provide one local demo at the proposed catalog pin, using throwaway keys and test funds. The reviewer should be able to change the payout address and observe two different protections:

| Run | Expected observation |
| --- | --- |
| Valid setup and close | The chosen opening path reaches confirmation. A finalized close pays the original wallet. Show the recipient and balance deltas. |
| Substitute a payout wallet before signing | The owner-side verifier detects the mismatch against the funding signer and refuses the proposed setup. The wallet is never asked to sign it. |
| Request a close to the wrong wallet | On a fresh, valid local vault, submit an otherwise valid close directly to the program. Record the program rejection and confirm the vault remains open and the substitute recipient receives nothing. |
| Replay the cited theorem | Report the theorem name, source revision and assumptions. Identify which parts of the demonstrated path it covers and where correspondence with Rust still relies on review. |

Export a small, unsigned run report with the pin, release fingerprint, commands, fixtures, observed outcomes and skipped checks. Keep project CI results and a reviewer's own rerun distinguishable. A reviewer can voluntarily share their report or link to their run. Catalog admission, a local integration test and proof replay each supply evidence for a different claim. Signing or logging reports remains deferred.

## Wallet-funded opening decision

Variant A measures 1,376 bytes with one starter token and 1,600 with eight in legacy format. With a single lookup table covering all ten nonsigner accounts the signed v0 packets measure 1,102 and 1,326 bytes. At the 1,232-byte limit, five fit at 1,230 bytes and six require 1,262. These measurements use the short test origin and assertion. The client checks the actual table coverage and browser bytes before wallet signing. The wire measurements can be repeated offline with `node programs/vault/test/measure-wallet.mjs`.

Tag 29 implements variant A alongside helper `open` and `confirm_creator`. Both paths commit to identical settings. Existing kit, pages and IC flows still use the receipt path. A wallet that can only send ordinary transfers can use that path.

## The claim

For every reachable vault state, each withdrawal, outward sweep and close pays only the confirmed payout wallet, including after mint enrollments and trades. This covers SOL recipients and the owners of token accounts. The confirmed wallet is the deposit signer the passkey confirmed (receipt path) or the wallet that signed the opening (wallet path).

Stated separately:

- opening allocations and their caps: agent float, cycles contribution and, on the receipt path only, a helper refund of at most 500,000 lamports
- each trade spends only its approved input and settles at or above its signed minimum
- enrolling a mint grants no spending of its own

Bad prices, worthless tokens and unavailable services can still cause loss or block an exit.

The [Lean model](../formal/README.md) covers both openings and enrollment at program revision `dd7b02d`. Its source-correspondence table maps the hand transcription and lists the remaining assumptions.

## Wallet-path design

- The funding wallet is a required signer of the opening, and the program records it as the creator.
- The opening pays the agent float and cycles contribution from that wallet. There is no helper refund.
- Variant A's passkey proof reuses the existing passkey message (network, program, vault, kind, counter, expiry) with a new kind whose payload is the setup hash and funding wallet, as for `confirm_creator`. The vault address already commits to the settings and salt and can be created only once, so no separate challenge is needed.
- Through the instructions sysvar it already reads, the program rejects any top-level instruction besides compute budget, the secp256r1 check and the opening. An added transfer then fails instead of relying on someone to notice it. Some wallets append their own instructions, so test the wallets this must support.

## Release bundle and verifier

**Manifest.** One versioned file with a deterministic encoding, whose content hash is the release fingerprint. It lists:

- the source revision, lockfiles and build container digest
- the program hash, canister module hashes and page asset hashes (from the `PAGE_HASHES` files)
- the network, program ID, canister IDs and exact passkey origin
- a claim index linking each plain-language claim to its theorem, assumptions, source entry points and tests

**Verifier.** It runs apart from the setup page, with documented inputs and output so another implementation can check a bundle. It uses `solana-verify` to rebuild and compare the on-chain program, canister status for module hashes and controllers, and certified asset hashes against `PAGE_HASHES`. It reads the program's upgrade authority, each canister's controllers, any remaining asset-write permission and every setting that affects the signing page or its target, because a locked module can still serve changeable state. It records which RPC or gateway answered, and at what slot or certified time. A new release gets a new fingerprint and an explicit opt-in. Passkeys work only at their original origin, so test that existing owners keep access to it.

| Indicator | Evidence required | Shown in |
| --- | --- | --- |
| Release matched | A pinned fingerprint, and passing checks of code, assets, configuration and authorities | Kit |
| Transaction checked | The full decoded transaction matches the settings, signer, amounts and fees | Kit, just before signing |
| Vault active | A finalized account owned by the program, with the expected passkey, payout wallet and settings | Kit or page |

The proposed transaction check is bound to the exact serialized message, and any change needs a fresh check. The invitation's author, often the agent, chose the settings, so the kit shows the ones that matter (agent key, caps, list mode, starter tokens, payout wallet) and flags values outside the release defaults. Each failure, stale reading or skipped check gives its reason.

## Cheap repeat checks

- **Release:** rebuild and replay the proofs. Reuse a result only when all its inputs match, including tool versions.
- **Setup:** check one invitation and its exact transaction.
- **Live:** read this vault's state. Never reuse a cached reading.

Each result fits in one sentence, with its command, evidence and assumptions one step away. Measure the wall time of cold and warm release checks and of a setup check, on a stated machine.

## Milestones

0. **Complete.** Variant A passed the v0 size gate. The receipt path stays available.
1. **Complete.** The certificate covers both openings, mint enrollment, the payout beneficiary and the debit paths. See the [proofs and assumptions](../formal/README.md).
2. **Local program tests complete.** LiteSVM exercised origin, credential, network, signer, extra instructions, replay, minimum funding, rollback, enrollment and the full trading and close sequence. A local validator also executed a five-starter wallet opening with a newly populated lookup table. Real wallet signing screens remain unrecorded.
3. **Bundle and verifier.** Done when the check passes the real release and fails a changed payout wallet, a changed asset and an added controller.
4. **Independent agent.** From the bundle alone and with no cache, it rebuilds, names the payout rule with its exceptions and assumptions, repeats a warm check, and catches a stale model and a changed deployment.
5. **Hermes catalog candidate.** Validate the plugin at its candidate pin. Have someone outside the project reproduce the valid close and both wrong-recipient cases from that pin, then explain which component rejected each change. Give the catalog reviewer the same command and evidence when submission is authorized.

## Deferred

- Signed verification receipts, a public log, hardware attestation and succinct proofs, until a reviewer needs evidence that local replay cannot give.
- Comparing Rust-oriented verifiers with Lean, until milestone 1 shows whether the Rust-to-model gap is the largest remaining risk.
- Detailed benchmarks (memory, download size, RPC calls) and budgets.

## Open questions

- Which wallet apps and versions should the signing-screen tests cover? Can any of them show the proposed kit transaction check at signing time?
- Which origin will passkeys use: the canister's own address or a custom domain? Passkeys stay bound to it for good, and a custom domain adds DNS to the trust chain.
