# Running the pages on real phones (public test network)

What is needed before `REAL_DEVICE_CHECKLIST.md` can be run. Everything here
is on a public **test** network (devnet) with throwaway keys and test tokens:
no real funds, no mainnet. Nothing in this repository deploys or hosts
anything by itself; each step below is run by the owner.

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

Keep the upgrade authority for this test, so the pages show "the vault
program is not locked". To see the "locked" line too, deploy a second copy
and run `solana program set-upgrade-authority -u devnet <id> --final`.

## 2. Pin the pages to that deployment

```bash
cd apps/approval-page
node tools/pin.mjs --program-id "$(solana-keygen pubkey /tmp/devnet-vault-program.json)" \
  --genesis EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG    # devnet's genesis hash
```

This edits `site/config.js` (the program id and its one network), copies the
shared files and the client into `setup/`, and regenerates both hash lists.
Record the printed hashes with the test results. Do not commit this pin: the
end-to-end tests run with the placeholder.

`config.js` names only mainnet USDC and wrapped SOL. For a devnet test, use a
wrapped-SOL reserve, or create a test mint (`spl-token create-token -u devnet
--decimals 6`) and add it to `TOKENS` before step 2's regeneration. Note that
the program accepts only USDC (mainnet mint) or wrapped SOL as a sleeve's
reserve, so on devnet every sleeve's reserve must be wrapped SOL; a test mint
can be a traded token.

## 3. Serve both pages over HTTPS on two page addresses

Each passkey is bound to one page address (origin). Use **two** origins the
phones can reach, so the two-passkey setup and checklist item 13 can run:

- **Two static-hosting sites** (two subdomains of a host you control, or two
  projects on a static host): upload `site/` as the site root and `setup/` as
  `/setup/` to each, unchanged.
- **A private tailnet HTTPS address on two ports**: serve the two copies on two
  local ports and expose each with the tailnet's HTTPS serve feature on its
  own port (`https://<machine>.<tailnet>:8443` and `:9443`). Each port is a
  different origin. Only devices on the tailnet can reach them.

Either way: no build step, no rewriting by the host, and where possible the
headers in the README (`frame-ancestors 'none'`, `Cross-Origin-Opener-Policy:
same-origin`, `X-Content-Type-Options: nosniff`). Then check each served copy:

```bash
mkdir -p /tmp/served/site /tmp/served/setup
for f in $(awk '{print $NF}' site.PAGE_HASHES); do curl -s --create-dirs -o "/tmp/served/site/$f" "https://<origin>/$f"; done
for f in $(awk '{print $NF}' setup.PAGE_HASHES); do curl -s --create-dirs -o "/tmp/served/setup/$f" "https://<origin>/setup/$f"; done
node scripts/page.mjs verify /tmp/served/site site && node scripts/page.mjs verify /tmp/served/setup setup
```

Do this for both origins. A page whose files do not match must not be used
for the "which passkey does this device hold?" check.

## 4. Choose a network endpoint that accepts browser requests

The public devnet endpoint `https://api.devnet.solana.com` answers browser
requests (rate-limited). A provider endpoint works too, with a key restricted
to the two page origins; that key belongs to the owner and is not part of
this repository. Use the same endpoint in every link.

## 5. Keys and funds from the devnet faucet

Throwaway keys, each with a little devnet SOL from `solana airdrop -u devnet`:
- a fee key for the links (`--fee-file`), about 0.1 SOL (it also pays the vault's rent at creation);
- the proposer and the executor (the desk's side, used with the test harness);
- optionally a recovery key;
- two destination wallets.

## 6. Enrol on each phone, build the setup link

1. On phone 1, open `https://<origin 1>/setup/#do=enrol`, create the passkey,
   copy the enrolment code. On phone 2, the same on `<origin 2>`.
2. Write a configuration file (see the comment at the top of
   `tools/links.mjs`) with the proposer, executor, recovery key, delays, both
   destinations and wrapped-SOL sleeves, then:

   ```bash
   node tools/links.mjs setup --rpc https://api.devnet.solana.com --config cfg.json \
     --fee-file fee.json 'vault-passkey:…' 'vault-passkey:…'
   ```

   It prints the vault address, the configuration hash and one setup link per
   origin. Send each phone the link for its own origin.
3. On each phone: open its link, create the draft (the first one only), tap
   "Which passkey does this device hold?", type ACTIVATE, activate.
4. Proposals: record them with the vault test harness against devnet (the
   desk's side); build approval links with `node tools/links.mjs action
   --origin https://<origin 1> --rpc … --do approve --vault … --seq … --fee-file fee.json`.

Then run `REAL_DEVICE_CHECKLIST.md`.
