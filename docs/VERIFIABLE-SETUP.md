# Roadmap for independently verifiable vault setup

Design proposal for independent review. Baseline: `cdce6fc`. No public deployment exists. The first milestone is a reproducible local example.

## The experience to aim for

An agent sends an invitation in the user's usual chat. A different agent can examine the release without connecting a wallet, paying a fee, contacting the inviter, or disclosing who might use it. The user's wallet can then answer a narrower question before signing: “Will these exact instructions open my vault with this deposit, these costs, this agent, my passkey, and my wallet as the permanent payout address?”

The first use needs an independent trust anchor. For a prototype, distribute a release fingerprint with the owner's kit through a channel the owner already trusts. For a one-tap experience, a wallet could ship the same fingerprint and its own checker. A known, saved canister origin also works under the assumption that the browser and verifying gateway deliver the certified page. A first-time visitor following a chat link alone cannot distinguish the genuine page's badge from a copy. An invitation should contain proposed settings and a release identifier. Its sender gets no power to choose what counts as a trusted release.

## One claim to carry through the whole system

Start with this proposed invariant: for every reachable vault state, each withdrawal, outward sweep and close pays the wallet that signed initialization, including after a mint is enrolled and trades settle. Check the beneficiary of token accounts as well as the recipient of SOL. State opening allocations and their caps separately. Each trade can spend only its approved input and must settle at or above its signed minimum. Enrolling a mint gives no spending permission of its own. A poor exchange rate, a worthless asset, or an unavailable service can still cause loss or prevent exit.

Today the helper opens from a qualifying deposit receipt and the passkey confirms the proposed source wallet. Lean at `943fd3f` traces modeled payouts back to that confirmation. The current code also supports fixed and passkey-expandable mint lists. Those enrollment paths postdate the model. Neither the model nor a successful reproducible build establishes that the deployed executable satisfies the theorem. [Current proof and assumptions](../formal/README.md) · [Enrollment status](STATUS.md#token-list-modes)

For connected wallets, prototype a single atomic create-and-fund transaction. Take the payout address from a required funding signer. Bind the enrollment proof to that signer, the intended passkey and origin, the derived vault, network, program, agent, configuration and one-time setup challenge. Check the binding and initialize and fund the account in the same transaction. Verify that failure leaves no vault deposit, while accounting separately for network fees. Test wallet and passkey support, transaction size and compute budget before committing to this path. Exchange withdrawals and wallets capable only of ordinary transfers cannot use it. Compare the existing receipt path separately, including its pre-activation stranding risk.

## Package a release anyone can examine

Publish one versioned manifest with a deterministic encoding and a content hash. Include source revision, build inputs and tool versions, executable and frontend asset hashes, network and program IDs, canister IDs, exact passkey origin, configuration and dependencies that can affect each claim. Include a claim index mapping plain-language statements to theorem names, assumptions, implementation entry points, test cases, and pinned source and Git history links. Make the bundle mirrorable and include enough build inputs to replay the checks if the original host disappears.

The public verifier should be usable independently of the setup page. Specify its inputs and output format so another implementation can check the bundle. Read the IC module identity, controllers, certified assets and relevant configuration, including remaining asset-write permissions. Read the Solana executable, program owner and upgrade authority on the intended network. Record how chain observations were authenticated, their block or certified time, and remaining gateway and RPC assumptions. A locked module can still serve mutable state. Identify every field that affects the signing page or its target. A new release gets a new fingerprint and an explicit opt-in. Test how existing owners retain access to the exact origin their passkeys require.

| Indicator | Evidence required | Where it belongs |
| --- | --- | --- |
| Release matched | Independently pinned fingerprint and successful checks of code, assets, configuration and authorities | Trusted kit or wallet |
| Setup checked for this wallet | Full decoded transaction, all instructions and accounts, expected signer, enrollment, amounts and fees match the user's settings | Signing wallet, immediately before approval |
| Vault active | Finalized account owned by the intended program, with the expected credential, payout wallet and settings | Wallet or independently opened kit |

Bind the middle result to the exact serialized transaction message. A change requires a fresh check. If a generic wallet cannot bind the check to what it signs, label the result “kit checked proposed transaction” in the kit. Suppress the wallet-level indicator. Include an inspectable reason for a failure, stale reading or skipped check.

## Make repeated verification cheap and understandable

Separate work by what can change. A release-level run rebuilds the artifacts and checks the proofs. A subsequent agent can reuse locally verified artifacts keyed by their complete inputs, including checker and toolchain versions, or explicitly choose to rely on a named witness. A setup-level run checks the invitation and exact transaction. A finalization run checks this vault's live state. Never reuse a cached observation of mutable state as a current reading. An agent should be able to describe each result in one sentence and drill down to the assumptions, command and evidence.

Keep Lean as the baseline. First tighten the theorem statement, cover enrollment and inventory every path that can debit the vault. Then compare the cost of closing the implementation gap for one payout path using a Rust-oriented verifier or a translation with a checked correspondence argument. Compare the property each approach actually establishes, trusted components, reproducibility, diagnostics, and maintenance after one realistic code change. A shorter proof or a faster model check alone says little about coverage of the executable.

Measure cold rebuild and proof replay, warm independent checks, live deployment checks and per-invitation checks separately. Record wall time, peak memory, downloaded bytes, RPC calls, and any fees on a documented reference machine. Publish raw results with the release. Set budgets after the baseline. As a comprehension test, ask an independent agent to identify the payout rule, exceptions, assumptions and first failing check from the bundle alone. Require examples with a stale model and a changed deployment as well as a passing example.

## Leave a receipt others can verify

Start with a portable, optional signed report. Include the release fingerprint, claim and checker versions, command or run profile, evidence digests, chain observations, per-check outcomes, and whether the signer reran, reused, or skipped each check. Link to replayable inputs and record which conclusions still depend on manual review. Anyone can hash a report. A signature additionally attributes the statement to a key. Neither proves the signer actually ran an honest checker. Two signatures may even belong to the same operator.

Keep release receipts shareable and instance receipts private by default. Release receipts need no wallet address, passkey identifier or invitation. Exporting one should require no on-chain write. If public discoverability is useful, allow voluntary publication to a mirrored, append-only log. Inclusion can establish that a particular statement existed by a witnessed checkpoint. It does not establish its truth. Keep verification usable if the log vanishes.

If reviewers need stronger evidence, specify the missing claim first. A fresh challenge can bind an attestation to a request. Hardware attestation could identify a measured checker under hardware trust assumptions. A succinct computation proof could establish a specified computation over committed inputs, while chain input authenticity still needs its own check. Benchmark either only if independent replay is materially too costly or there is a concrete need for execution evidence. No verification receipt should authorize spending or override a local failure.

## Milestones and questions for the reviewer

1. **Reproduce one claim locally.** Trace a close through the model, Rust and build. Produce a passing report and a failing one for a changed payout recipient. Enumerate the gaps between the theorem, implementation and executable.
2. **Exercise the setup boundary.** Prototype atomic opening on a local validator. Try a substituted origin, changed credential, wrong network, swapped signer, extra transfer, replay, mutable frontend configuration and a legitimate mint addition followed by close. Verify rollback and record what the actual signing surface shows.
3. **Hand the bundle to an independent agent.** Have it rebuild with no verifier cache, inspect the history for the claim, repeat a warm check and explain the differences. Have it validate a signed receipt, then detect a receipt for a different release, stale chain evidence and an honestly signed report that omitted a required check.
4. **Decide from the results.** Can a wallet enforce the check at signing time? Which existing receipt-based use cases justify maintaining two opening paths? Which proof tool closes the highest-impact gap at acceptable cost? What value would a public receipt add over local replay? Record unresolved assumptions before proposing any deployment or irreversible lock.
