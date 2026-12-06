# Roadmap for independently verifiable vault setup

A design proposal for independent review. None of it is built. Baseline: `cdce6fc`. Nothing is deployed. The pages, the helper and the Fueler will run on the Internet Computer.

## Goal

An agent sends a setup invitation in the owner's usual chat. Another agent can check the release without a wallet, a payment, contact with the sender or revealing who will use it. Before signing, the owner can check: "Does this exact transaction open my vault with these settings, costs, agent and passkey, and pay out only to my wallet?"

The first check needs a trust anchor from outside the invitation: the release fingerprint in the kit, obtained through a channel the owner already trusts. Later, a saved canister origin also works, assuming the Internet Computer gateway delivers the certified page. An invitation carries only proposed settings and a release identifier, so its sender cannot choose which release is trusted.

## First integration target: the Hermes plugin catalog

Keep the vault usable by anyone building an agent integration. Hermes gives the prototype an initial audience, a distribution channel with commit pins, and a place to invite independent reproduction. Reviewers may choose to run the vault checks and share their findings. Catalog admission alone establishes no result about the payout logic.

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

## Decide first: a wallet-funded opening

Today the helper verifies an ordinary deposit and opens the vault, and the passkey confirms the sender. If the owner's wallet signed the opening instead, the program would see the payout wallet directly. Those vaults would need no helper and no deposit-receipt rules, and could not strand small deposits or record a wrong creator. This reverses a choice in [Architecture](ARCHITECTURE.md#3-why-it-works-this-way), so the owner decides it before any proof or verifier work. Exchange withdrawals and wallets that can only send ordinary transfers cannot use it.

- **A · One transaction.** The wallet signs the opening and funding, and a passkey proof in the same transaction confirms the setup. A setup whose passkey does not work never receives money. It probably does not fit: `open` is 886 bytes with one token and 1,228 with eight, the passkey proof adds about 460 (`confirm_creator` is 761, `close_to_source` 302), and the limit is 1,232. Address lookup tables shorten only account addresses. Measure this first.
- **B · Two transactions.** The wallet signs the opening and funding, then the existing `confirm_creator` passkey tap follows. Nothing can leave the vault in between, as today. A passkey that does not work strands the deposit, which the phone's enrolment check already guards against. It should fit about as well as today's `open`.

In both, the settings, including the starter tokens and token-list mode, are fixed at opening: the vault's address is derived from them, and the passkey's confirmation signs their hash. Under an expandable list, each later mint still needs its own passkey approval. Also decide whether to keep the receipt path. Keeping both doubles the opening code to prove and review.

## The claim

For every reachable vault state, each withdrawal, outward sweep and close pays only the confirmed payout wallet, including after mint enrollments and trades. This covers SOL recipients and the owners of token accounts. The confirmed wallet is the deposit signer the passkey confirmed (receipt path) or the wallet that signed the opening (wallet path).

Stated separately:

- opening allocations and their caps: agent float, cycles contribution and, on the receipt path only, a helper refund of at most 500,000 lamports
- each trade spends only its approved input and settles at or above its signed minimum
- enrolling a mint grants no spending of its own

Bad prices, worthless tokens and unavailable services can still cause loss or block an exit.

The [Lean model](../formal/README.md) covers the receipt path at `943fd3f`. [Enrollment](STATUS.md#token-list-modes) and the wallet path came later and are not covered. The model is a hand transcription of the Rust, so neither it nor a reproducible build shows that the deployed program satisfies the claim.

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

The transaction check is bound to the exact serialized message, and any change needs a fresh check. The invitation's author, often the agent, chose the settings, so the kit shows the ones that matter (agent key, caps, list mode, starter tokens, payout wallet) and flags values outside the release defaults. Each failure, stale reading or skipped check gives its reason.

## Cheap repeat checks

- **Release:** rebuild and replay the proofs. Reuse a result only when all its inputs match, including tool versions.
- **Setup:** check one invitation and its exact transaction.
- **Live:** read this vault's state. Never reuse a cached reading.

Each result fits in one sentence, with its command, evidence and assumptions one step away. Measure the wall time of cold and warm release checks and of a setup check, on a stated machine.

## Milestones

0. **Owner decision.** Measure variant A's size. Choose A or B, and whether to keep the receipt path.
1. **Model the current code.** Re-freeze the Lean model at the chosen design. Add enrollment and the wallet path, list every path that can debit the vault, and trace a close through model, Rust and build. Done when the certificate passes and the remaining gaps are written down.
2. **Wallet path on a local validator.** Try a substituted origin, changed passkey, wrong network, swapped signer, extra instruction, replay, and a mint addition followed by a close. Done when each is refused or pays only the confirmed wallet, and real wallets' signing screens are recorded.
3. **Bundle and verifier.** Done when the check passes the real release and fails a changed payout wallet, a changed asset and an added controller.
4. **Independent agent.** From the bundle alone and with no cache, it rebuilds, names the payout rule with its exceptions and assumptions, repeats a warm check, and catches a stale model and a changed deployment.
5. **Hermes catalog candidate.** Validate the plugin at its candidate pin. Have someone outside the project reproduce the valid close and both wrong-recipient cases from that pin, then explain which component rejected each change. Give the catalog reviewer the same command and evidence when submission is authorized.

## Deferred

### Possible grant milestone: a second agent platform

A grant could pay an independent implementer to build and document a second adapter and reproduce the payout experiment. Choose the platform with an interested maintainer. Keep installation, tool registration and chat delivery specific to each host. Specify the invitation format, release fingerprint, verifier inputs and results, and passing and failing fixtures once. Each adapter must explain how its user obtains the expected fingerprint independently of the invitation. The owner keeps the same signing flow and the Solana program enforces the same rules.

Deliver the adapter source, a short integration guide, and a reproducible run report. On a clean machine without Hermes, the implementer should be able to check the same release, send an invitation, complete a local setup and close, and reproduce both wrong-recipient rejections above. Record the revisions, commands, outcomes and any places the guide depended on Hermes. This gives funders a concrete measure of portability and leaves the next platform a working example. Platform selection, funding and external review remain open.

### Other deferred work

- Signed verification receipts, a public log, hardware attestation and succinct proofs, until a reviewer needs evidence that local replay cannot give.
- Comparing Rust-oriented verifiers with Lean, until milestone 1 shows whether the Rust-to-model gap is the largest remaining risk.
- Detailed benchmarks (memory, download size, RPC calls) and budgets.

## Open questions

- Can any wallet show the kit's transaction check at signing time? Standard wallets do not run third-party checkers, so the kit is the check for now.
- Which origin will passkeys use: the canister's own address or a custom domain? Passkeys stay bound to it for good, and a custom domain adds DNS to the trust chain.
