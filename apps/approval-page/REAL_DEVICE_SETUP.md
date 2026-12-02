# Running the pages on real phones (public test network)

What is needed before `REAL_DEVICE_CHECKLIST.md` can be run. Everything here
is on a public **test** network (devnet) with throwaway keys and test tokens:
no real funds, no mainnet. Nothing in this repository deploys or hosts
anything by itself. None of these steps has been run yet.

**Hosting the pages needs the project owner's approval first.** So does any
change to a computer's network or hosting settings. Do not start step 3
without it.

## 1. Deploy the program to devnet under a new program id

```bash
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
cd programs/vault
# Your devnet helper's own address. Never the public TEST helper key
# (test/test-helper.mjs): anyone can sign as that helper. Unset, the build fails.
export AGENT_VAULT_HELPER=YOUR_DEVNET_HELPER_ADDRESS
cargo build-sbf
solana-keygen new --no-bip39-passphrase -o /tmp/devnet-vault-program.json   # a NEW program id, never reused
solana-keygen new --no-bip39-passphrase -o /tmp/devnet-deployer.json
solana airdrop -u devnet 5 /tmp/devnet-deployer.json                          # repeat if the faucet limits you
solana program deploy -u devnet --keypair /tmp/devnet-deployer.json \
  --program-id /tmp/devnet-vault-program.json target/deploy/vault.so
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
browser. Both must keep the history since the setup was made. Public devnet
endpoints have not been tested with these checks. They limit how often you
can ask, and may have deleted old history: the checks then say that not
everything could be checked, and the button stays off.

Type the page's endpoint on the page. It is then part of that page's link, so
do not share that link if the endpoint holds an API key.

## 5. Keys and test SOL from the devnet faucet

Use throwaway keys and test wallets only:
- the owner's test wallet, which sends the first 0.06 SOL. Withdrawals and
  closing pay only this wallet, so keep its key;
- a fee key for the page, with a few cents of devnet SOL. It only pays network
  fees. Paste it when the page asks. **Never paste the refund key;**
- the helper's key. Run the helper as `packages/helper-script/README.md` says.

## 6. Make the vault, and turn it on

The kit commands are in `packages/kit/README.md`. The kit needs the program
id, helper and network from steps 1 and 2.

1. `agent-vault agent-key` where the agent runs. `agent-vault links --page
   https://<origin>` prints the passkey page. Open it on the phone, make the
   passkey, and copy the enrolment code.
2. `agent-vault setup` with that code and `--token` for the test token. Check
   the limits and the tokens, and keep both copies of the setup. Save the
   deposit address it shows: only the kit ever shows it. Run this on your own
   computer, not the agent's: it also saves the refund key.
3. Send 0.06 test SOL **once** from the owner's test wallet to that address.
   **Send SOL only.** Any other token stays at that address until the
   vault is on, then needs `agent-vault sweep-stray`, and some tokens can
   never move. Wait for `agent-vault status` to say `OPENED`. Not seeing a
   transfer proves nothing, so do not send again.
4. `agent-vault links` now prints the `confirm` link. Open it on the phone,
   at the same page address, and type the page's endpoint. Compare **every
   character** of the wallet that sent first with the test wallet you sent
   from, and read the limits and warnings. If it is a different wallet,
   stop: do not turn on the vault or send more. Otherwise, type the words
   and tap "Turn on your vault".
5. Wait for `agent-vault status` to say `CONFIRMED`. Open the `check` link
   from `agent-vault links`, which must say that the vault is on. Then run
   `agent-vault refund-key` on your computer, and keep the key off the
   agent's computer. Never open or paste it on a page or on the phone.
6. Record a swap with the agent key, and build its approval link with
   `node tools/links.mjs action --origin https://<origin> --rpc … --do approve
   --vault … --seq … --fee-file fee.json`. Use the vault address from the page.

Steps 1 to 6 also run on a local network, with the browser's virtual passkey:
`agent-vault demo`. Then run `REAL_DEVICE_CHECKLIST.md`.
