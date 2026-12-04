# Running the pages on real phones (public test network)

What is needed before `REAL_DEVICE_CHECKLIST.md` can be run. Everything here
is on a public **test** network (devnet) with throwaway keys and test tokens:
no real funds, no mainnet. Nothing in this repository deploys or hosts
anything by itself. None of these steps has been run yet.

**Hosting the pages needs the project owner's approval first.** So does any
change to a computer's network or hosting settings. Do not start step 3
without it.

## 1. Deploy the program to devnet under a new program id

Choose distinct throwaway devnet addresses for the script helper and the
cycles recipient. Keep their key files outside the repository. Export both
public addresses in the shell used to build and pin the pages. **Never use
the public TEST helper or TEST recipient, or build with `--features test-keys`
for devnet.**

```bash
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
export AGENT_VAULT_HELPER=YOUR_DEVNET_HELPER_ADDRESS
export AGENT_VAULT_CYCLES_RECIPIENT=YOUR_DEVNET_CYCLES_RECIPIENT_ADDRESS
(cd programs/vault && cargo build-sbf)
solana-keygen new --no-bip39-passphrase -o /tmp/devnet-vault-program.json   # a NEW program id, never reused
solana-keygen new --no-bip39-passphrase -o /tmp/devnet-deployer.json
solana airdrop -u devnet 5 /tmp/devnet-deployer.json                          # repeat if the faucet limits you
solana program deploy -u devnet --keypair /tmp/devnet-deployer.json \
  --program-id /tmp/devnet-vault-program.json programs/vault/target/deploy/vault.so
```

Always use a new program id. Never upgrade a deployment that holds vaults
from an earlier version (with a different account size) to this one: no
migration code exists. Keep the upgrade authority for this test, so the
pages show "the vault program is not locked". To see the "locked" line too,
deploy a second copy and run
`solana program set-upgrade-authority -u devnet <id> --final`.

## 2. Pin the pages to that deployment

```bash
cd apps/approval-page
node tools/pin.mjs --program-id "$(solana-keygen pubkey /tmp/devnet-vault-program.json)" \
  --genesis EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG \
  --helper "$AGENT_VAULT_HELPER" \
  --cycles-recipient "$AGENT_VAULT_CYCLES_RECIPIENT"    # devnet's genesis hash, and the helper and recipient the program was built with
```

This edits `site/config.js` (the program id, its one network, the helper and
the cycles recipient), makes the copies in `setup/` again, and writes both
hash lists. It refuses the public TEST helper key and TEST recipient. With
the wrong helper or recipient, the page refuses every vault. Record the printed hashes with the test results. Never commit this
pin: the end-to-end tests run with the placeholders.

An opened vault's reserve is always wrapped SOL. To test a trade, create a
test token (`spl-token create-token -u devnet --decimals 6`) and list it when
you make the setup. The page shows it as an unlisted token unless you add it
to `TOKENS` before this step.

## 3. Serve both pages over HTTPS (needs the project owner's approval)

Each passkey works only at the page address (scheme, host and port) where it
was made. An opened vault has one passkey, so **one** address is enough. If it
changes, or you lose it, that passkey cannot be used any more.

The owner chooses where to host the pages. Serve `site/` at `/` and `setup/`
at `/setup/` of one HTTPS address, unchanged: no build step and no rewriting.
Where possible, send the headers in the README (`frame-ancestors 'none'`,
`Cross-Origin-Opener-Policy: same-origin`, `X-Content-Type-Options: nosniff`).
Then check each served copy:

```bash
mkdir -p /tmp/served/site /tmp/served/setup
for f in $(awk '{print $NF}' site.PAGE_HASHES); do curl -s --create-dirs -o "/tmp/served/site/$f" "https://<origin>/$f"; done
for f in $(awk '{print $NF}' setup.PAGE_HASHES); do curl -s --create-dirs -o "/tmp/served/setup/$f" "https://<origin>/setup/$f"; done
node scripts/page.mjs verify /tmp/served/site site && node scripts/page.mjs verify /tmp/served/setup setup
```

Do not use a page whose files do not match.

## 4. Choose two network endpoints

Use one for the kit and a **different** one for the page, so that one
endpoint cannot mislead both. The page's endpoint must accept requests from a
browser. Both endpoints must return the finalized vault and the two named
finalized transactions with their metadata. If the deposit and opening share
a slot, both endpoints must return the finalized block's signature order so
the clients can check that the deposit came first. Missing evidence blocks
confirmation. Public devnet endpoints have not been tested with this flow.

Type the page's endpoint on the page. It is then part of that page's link, so
do not share that link if the endpoint holds an API key.

## 5. Keys and test SOL from the devnet faucet

Use throwaway keys. In addition to the deployer funded in step 1, allow
devnet SOL for each of these roles.

- The source wallet sends the qualifying 0.06 SOL and pays its transfer fee.
  Withdrawals and closing pay only this wallet, so keep its key.
- Fund the compiled helper address before opening. Start the script helper
  with that key and the devnet configuration. It signs and pays for the
  opening transaction. [Script helper configuration](../../packages/helper-script/README.md)
- Fund a separate low-balance fee key for page transactions. Paste only that
  key when the page asks. **Never paste the refund key.**
- The agent key needs SOL to propose and execute the practice trade. Opening
  supplies its configured starting balance. Check that it covers fees and any
  token accounts the agent will create. A fee key or the agent key also pays
  for `agent-vault sweep-in`.
- Before using `agent-vault close`, fund the refund key's **public address**
  shown in the setup with enough test SOL for closing fees and any new payout
  token accounts. Keep its private key on the owner's computer.

## 6. Make the vault, and turn it on

The kit commands are in `packages/kit/README.md`. The kit needs the program
id, helper, cycles recipient and devnet network from steps 1 and 2, plus its RPC.

1. `agent-vault agent-key` where the agent runs. `agent-vault links --page
   https://<origin>` prints the passkey page. Open it on the phone, make the
   passkey, and copy the enrolment code.
2. `agent-vault setup` with that code and `--token` for the test token. Check
   the limits and the tokens, and keep both copies of the setup. On the phone,
   scan the Kit settings QR as text and paste it into the still-open enrolment
   tab. Review the agent, refund key and caps, then show the deposit address.
   Tap **Copy deposit address** or scan the payment QR and select devnet in the wallet.
   Compare the full recipient in your wallet with the phone. Run the Kit on your own
   computer, not the agent's: it also saves the refund key.
3. Send 0.06 test SOL **once** from the owner's test wallet to that address.
   **Send SOL only.** Any other token stays at that address until the
   vault is on, then needs `agent-vault sweep-stray`, and some tokens can
   never move. Save the wallet's transaction signature. Run
   `agent-vault status --deposit-signature SIG --helper-url URL` with that
   signature and the script helper's loopback URL. Repeat until it says
   `OPENED`. Do not send again while waiting.
4. Keep both verified receipts' signatures with the setup. The kit saves
   them beside the setup in `.depositSignature` and `.openSignature` files.
   When needed, supply them with `--deposit-signature SIG --open-signature SIG`.
   `agent-vault links` prints a `confirm` link containing `setup`, `depositSig`
   and `openSig`. Open it on the phone at the enrolment origin and type the
   page's endpoint. Compare **every character** of the qualifying deposit
   signer's address with your test wallet and read the limits and warnings.
   If it is a different wallet, stop. Do not turn on the vault or send more.
   Otherwise, enter the page fee key, type the words
   and tap "Turn on your vault".
5. Wait for `agent-vault status` to say `CONFIRMED`. Open the `check` link
   from `agent-vault links`, which must say that the vault is on. Then run
   `agent-vault refund-key` on your computer, and keep the key off the
   agent's computer. Never open or paste it on a page or on the phone.

## 7. Propose and execute a supervised practice swap

There is no standalone agent CLI. The [local demo, steps 7 and 8](test/e2e/demo.test.mjs)
shows a practice buy with a six-decimal test mint. For the phone test an
operator must adapt those instructions in a devnet driver using the deployed
program ID, the confirmed vault, its enrolled agent and its listed test mint.
`agent-vault demo` itself starts a local validator and uses a virtual passkey.

1. Prepare the agent's wrapped-SOL and test-token accounts and the sleeve's
   test-token account. Mint 2.5 test tokens to the agent. Check the sleeve
   holds at least 0.005 wrapped SOL and the setup's limits allow that spend.
2. With the agent key, submit `recordProposal` for sleeve 0, input wrapped
   SOL, output the listed mint, amount 5,000,000 lamports, minimum output
   2,000,000 base units and a future approval deadline. Read the recorded
   proposal's sequence number from the vault.
3. From `apps/approval-page`, build the link with the vault address, sequence
   and the page's RPC. On the phone, check the displayed mints, input and
   minimum, supply the page fee key, and approve with the enrolled passkey.

   ```bash
   node tools/links.mjs action --origin "$PAGE_ORIGIN" --rpc "$PAGE_RPC" \
     --do approve --vault "$VAULT" --seq "$SEQ"
   ```

4. Within the execution window, sign and send one transaction with the agent
   key following [`swapIxs`](../../programs/vault/test/harness.mjs). Sync
   the sleeve's wrapped-SOL account, call `beginSwap`, transfer 2,500,000
   test-token base units from the agent to the sleeve, then call `finishSwap`.
   The agent supplies the output tokens itself. Check the finalized sleeve
   balances (0.005 wrapped SOL spent, 2.5 test tokens received) and that the
   proposal cleared. Record the result in the [device checklist](REAL_DEVICE_CHECKLIST.md).
