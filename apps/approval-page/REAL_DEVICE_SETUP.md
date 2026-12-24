# Running the pages on real phones (public test network)

What is needed before [REAL_DEVICE_CHECKLIST.md](REAL_DEVICE_CHECKLIST.md) can
be run. Everything here is on a public **test** network (devnet) with
throwaway keys and test tokens: no real funds, no mainnet. Nothing in this
repository deploys or hosts anything by itself. Throwaway devnet runs with an
iPhone (Safari + Phantom) are recorded in [HISTORY.md](../../docs/HISTORY.md);
the full cross-device checklist remains open.

**Hosting the pages needs the project owner's approval first.** So does any
change to a computer's network or hosting settings. Do not start step 3
without it.

## 1. Deploy the program to devnet under a new program ID

The vault binary is zero-config and requires no compile-time keys.

```bash
export PATH="$HOME/.local/share/solana/install/active_release/bin:$HOME/.cargo/bin:$PATH"
(cd programs/vault && cargo build-sbf -- --locked)
solana-keygen new --no-bip39-passphrase -o /tmp/devnet-vault-program.json   # a NEW program ID, never reused
solana-keygen new --no-bip39-passphrase -o /tmp/devnet-deployer.json
solana airdrop -u devnet 5 /tmp/devnet-deployer.json                         # repeat if the faucet limits you
solana program deploy -u devnet --keypair /tmp/devnet-deployer.json \
  --program-id /tmp/devnet-vault-program.json programs/vault/target/deploy/vault.so
```

Always use a new program ID. Never upgrade a deployment that holds vaults from
an earlier incompatible layout: no migration code exists. Keep the upgrade
authority for initial checks so the pages show "the vault program is not
locked". To check the "locked" line too, deploy a second copy and run
`solana program set-upgrade-authority -u devnet <id> --final`.

## 2. Pin the pages to that deployment

```bash
cd apps/approval-page
node tools/pin.mjs \
  --program-id "$(solana-keygen pubkey /tmp/devnet-vault-program.json)" \
  --genesis EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG   # devnet's genesis hash
```

This edits `site/config.js` (`PROGRAM_ID` and `PINNED_GENESIS`), regenerates
the copies in `setup/`, writes both `PAGE_HASHES` files, and runs
`scripts/page.mjs check`. Record the printed hashes with the test results.
Never commit this pin: the local end-to-end tests expect the repository's
placeholder pin.

An opened vault's reserve is always wrapped SOL. To test a trade, create a
test token (`spl-token create-token -u devnet --decimals 6`) and list it when
creating the setup. The page shows it as an unlisted token unless you add it
to `TOKENS` before running `tools/pin.mjs`.

## 3. Serve both pages over HTTPS (needs the project owner's approval)

Each passkey works only at the exact page origin (scheme, host, and port)
where it was created. The chosen default production origin is an Internet
Computer canister at `*.icp0.io`; for a devnet test, the owner chooses where
to host the static files over HTTPS. Serve `site/` at `/` and `setup/` at
`/setup/` unchanged, with no build step and no rewriting. Where possible, send
`Content-Security-Policy: frame-ancestors 'none'`,
`Cross-Origin-Opener-Policy: same-origin`, and
`X-Content-Type-Options: nosniff`. Verify each served copy:

```bash
mkdir -p /tmp/served/site /tmp/served/setup
for f in $(awk '{print $NF}' site.PAGE_HASHES); do curl -s --create-dirs -o "/tmp/served/site/$f" "https://<origin>/$f"; done
for f in $(awk '{print $NF}' setup.PAGE_HASHES); do curl -s --create-dirs -o "/tmp/served/setup/$f" "https://<origin>/setup/$f"; done
node scripts/page.mjs verify /tmp/served/site site && node scripts/page.mjs verify /tmp/served/setup setup
```

Do not use a page whose files do not match.

## 4. Choose two network endpoints

Use one devnet RPC for the kit and a **different** one for the pages, so one
endpoint cannot mislead both. The page's endpoint must accept browser CORS
requests and return finalized vault accounts and finalized tag-29 opening
transactions with metadata. The public devnet endpoint has been exercised in
throwaway runs (subject to rate limits; see [HISTORY.md](../../docs/HISTORY.md)),
while third-party public RPC providers have not been tested systematically.

Type the page's endpoint on the page. It becomes part of the URL fragment, so
do not share a link containing an endpoint with a private API key.

## 5. Keys and test SOL from the devnet faucet

Use throwaway keys kept outside the repository. In addition to the deployer
from step 1, fund devnet SOL for:

- **Source / funding wallet:** funds `wallet_open` (>= 0.06 SOL plus network
  fee). Withdrawals and closing pay only this wallet, so keep its key.
- **Agent key (`agent.json`):** pays rent for the setup address lookup table
  (`prepare-table`, reclaimed by `close-table`), plus fees for proposing and
  executing the practice trade and `agent-vault sweep-in`.
- **Page fee key:** a separate low-balance throwaway key for approval-page
  transactions. Paste only this key when the page asks. **Never paste the
  refund key.**
- **Refund key (funded only when closing):** before running
  `agent-vault close` or `agent-vault sweep-stray`, fund the refund key's
  **public address** shown in the setup with a small amount of test SOL for
  closing fees and any new payout ATAs. Keep its private key on the owner's
  computer.

## 6. Create and open the vault directly (`wallet_open`)

The kit commands are in `packages/kit/README.md`. Configure the devnet
`programId`, `network` (`devnet`), and `rpc` in `config.json` or via CLI
flags, and generate a local release manifest with
`scripts/release-manifest.mjs`.

1. Run `agent-vault agent-key` where the agent runs. Run
   `agent-vault links --page https://<origin>` to print the `#do=enrol` link.
   Open it in Safari (iOS) or Chrome (Android) on the phone, create the
   passkey, and copy the `vault-passkey:...` enrolment code.
2. Run `agent-vault setup --agent-pubkey <AGENT> --passkey-code <CODE> --token <TEST_MINT>`
   on the owner's computer. Review the limits and tokens, confirm at the
   terminal, and copy the `vault-settings-v2.<programId>.<base64url>` code.
3. Save an invitation JSON with the release fingerprint and settings code, and
   run `agent-vault prepare-table --invitation invitation.json` (paid by
   `agent.json`) to create and extend the setup's lookup table. Add the
   printed `lookupTable` address to `invitation.json`.
4. Open `https://<origin>/setup/#do=wallet-open` on the phone. Paste the
   `vault-settings-v2` code, the funding wallet's public address, and the
   funding amount (e.g. `0.06` SOL). Review every displayed setting, tap to
   sign the kind-14 passkey proof offline, and transfer the resulting
   `proof.json` back to the owner's computer.
5. Run `agent-vault check-opening --manifest manifest.json --fingerprint <HEX>
   --invitation invitation.json --wallet <FUNDING_WALLET> --amount 60000000
   --passkey-code <CODE> --proof proof.json`. Review the verified release,
   settings, fees, and wrapped remainder, then sign and submit the checked v0
   opening message with the throwaway devnet funding wallet and save the
   resulting transaction signature (`openSig`).
6. Once finalized, run `agent-vault status --open-signature <openSig>` (must
   report `CONFIRMED`), open the `#do=check` link from `agent-vault links` on
   the phone using the second RPC, and verify the full source wallet address
   and limits. Run `agent-vault refund-key` on your computer and keep it off
   the agent's computer. The agent can then run `agent-vault close-table
   --invitation invitation.json` to deactivate and (after ~513 slots) close
   the lookup table to reclaim its rent.

## 7. Propose and execute a supervised practice swap

For the phone-first flow (`#do=open`), the
[Hermes plugin](../../integrations/hermes/agent-vault/README.md) (`agent_vault_invite`,
`agent_vault_find_vault`, `agent_vault_propose_trade`, `agent_vault_execute_trade`)
can drive the agent side via `integrations/hermes/test/call_tool.py`. There is
no standalone non-Hermes agent CLI; for the kit-based manual flow below, the
[local demo](test/e2e/demo.test.mjs) shows a practice buy with a six-decimal
test mint that can be adapted for devnet using the deployed program ID,
confirmed vault, enrolled agent, and listed test mint (`agent-vault demo`
itself uses a local validator and virtual passkey).

1. Fund the trading sleeve: the opening money is in the treasury (sleeve 0),
   which never trades. With the agent key, submit `recordProposal` for a
   move (kind 3) of at least 5,000,000 lamports of wrapped SOL from sleeve 0 to
   sleeve 1, approve it on the phone as in step 4, and submit `executeMove`.
2. Prepare the agent's wrapped-SOL and test-token accounts and sleeve 1's
   test-token account. Mint 2.5 test tokens to the agent. Check sleeve 1
   holds at least 0.005 wrapped SOL and the setup's limits allow that spend.
3. With the agent key, submit `recordProposal` for sleeve 1, input wrapped
   SOL, output the listed mint, amount 5,000,000 lamports, minimum output
   2,000,000 base units, and a future approval deadline. Read the recorded
   proposal's sequence number from the vault.
4. From `apps/approval-page`, build the link with the vault address, sequence,
   and the page's RPC. On the phone, verify the displayed mints, input, and
   minimum, enter the page fee key, and approve with the enrolled passkey:

   ```bash
   node tools/links.mjs action --origin "$PAGE_ORIGIN" --rpc "$PAGE_RPC" \
     --do approve --vault "$VAULT" --seq "$SEQ"
   ```

5. Within the execution window, sign and send one transaction with the agent
   key following [`swapIxs`](../../programs/vault/test/harness.mjs): sync the
   sleeve's wrapped-SOL account, call `beginSwap`, transfer 2,500,000
   test-token base units from the agent to sleeve 1, then call `finishSwap`.
   Check the finalized sleeve balances (0.005 wrapped SOL spent, 2.5 test
   tokens received) and that the proposal cleared. Record the result in
   [REAL_DEVICE_CHECKLIST.md](REAL_DEVICE_CHECKLIST.md).
