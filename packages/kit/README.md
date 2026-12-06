# Kit

The owner's command, `agent-vault`. It builds a vault's setup, shows its
deposit address, and later checks the vault through your own RPC, without
trusting the helper. It has no dependencies and needs Node 20.11 or later.

Pre-release and not audited. It works only on devnet and local networks, and
refuses mainnet and testnet. Use test money only.

## Use

```bash
kit=packages/kit/bin/agent-vault.mjs
node $kit agent-key        # where the agent runs: makes its key, prints the public key
node $kit links --page https://HOST     # where to make your passkey
node $kit setup --agent-pubkey ADDRESS --passkey-code CODE --token MINT
node $kit status           # after sending
node $kit sweep-stray      # once confirmed: tokens sent to the deposit or vault address
```

For the local demo, choose SOL pairs interactively or pass `--starter-pairs usdc,usdt,jup`
with any subset. The local approval-page validator provides test mints at those
addresses. On devnet use `--token MINT` with the intended devnet addresses.
Choose `--token-list fixed` (default) or `--token-list expandable` at creation.
To enroll another mint in an expandable vault, open the approval page, choose
**Add trade token**, and review the full mint address before signing.

**Send only once.** A transfer can take a few minutes to become final and
show in `status`. If you already sent, wait and do not send again. Not seeing
a transfer proves nothing.

`node $kit help` lists every option. Every command takes `--json`, except
`refund-key`, which refuses it. `status` exits with code 2 if the state is
`stop`. `close` exits with code 0 only if the vault is closed and nothing is
left, and `sweep-stray` only if nothing is left. Any error exits with code 1.

Files are kept in `~/.config/agent-vault/devnet` (or `AGENT_VAULT_HOME`),
which must be private (0700). Its `config.json` (0600) can hold `programId`,
`helper`, `cyclesRecipient`, `network` (`devnet` or a genesis hash), `rpc`,
`helperUrl`, `helperCanister` and `helperNetwork`. `cyclesRecipient` (or `--cycles-recipient`) must be the
address the vault program was built with: `open` pays it 0.003 SOL of the
first transfer. It is saved in each setup, and can never be the creator, the
agent, the refund key or the helper. A setup saved before setups named it is
refused, with what to do.
Supply required settings in the file or on the command line. Nothing falls
back to a test key.

- **`agent-key`** makes the agent's key in a 0600 file, never replaces it,
  and prints only the public key. `setup` needs only the public key, so the
  agent can run on another computer.
- **`setup`** shows every setting and asks for your decision. It asks at
  the terminal itself, so an agent running the command cannot answer through
  standard input. `--unattended` skips the questions. It is for tests only:
  it needs `AGENT_VAULT_TEST=1`, `--copy`, and devnet or a local network.
  That variable is not protection against software that already controls
  your computer. After you type `yes`, `setup` does these in order, and
  stops at the first that fails:
  1. checks the earlier setups one last time;
  2. saves a new refund key in `refund-keys` (0600, in a 0700 folder, never
     overwritten), reads it back and checks that it is this setup's;
  3. saves the setup (0600, never overwritten) in two folders and reads both
     copies back. If this fails, the key file stays;
  4. reads the setup back from its file and runs the deposit checks again.

  It shows the deposit address only when all four have passed. If any step
  fails, no address is shown. After step 4 fails, the setup stays saved, and
  `status` can try again. The setup holds only the
  refund key's public address. Only `refund-key` ever shows the private
  key, and only at your terminal. The kit never prints the path of its
  file. **Withdrawals only go back to the wallet that signs the qualifying deposit.** Use one
  you control and have backed up, not an exchange or a wallet the agent can
  access. Until the vault is on (confirmed), send only the minimum, 0.06 SOL.
  There is no refund. Until the
  vault opens, keep both files private: anyone who knows the address can
  send first. A second `setup` makes a different address, so you could pay
  twice. It is refused while an earlier setup's address holds money (even if
  not final), or cannot be checked. Otherwise, unless every earlier vault is
  open or had its money taken out (which the program no longer allows), you
  must state that you have not sent anything (below). A setup from the older
  backup-wallet version is always refused, with its path, whatever you
  state. The kit never changes it, and cannot check its address. If you may
  have sent anything to that address, do not send again, move the file or
  run `setup` again: you could pay twice. Only if you are sure that nothing
  was ever sent to it, keep the file, move it out of the `setups` folder,
  then run `setup` again.
- **`status`** runs the check below. Once the qualifying deposit is final, it
  also gives the setup and verified deposit signature to the helper. Use
  `--deposit-signature SIG` for a wallet receipt. For both `status` and
  `links`, choose `--helper-url URL` for the script helper or
  `--helper-canister ID` for a Candid helper through `dfx`. With a canister,
  `--helper-network local|ic` selects the dfx network and defaults to `local`.
  For example, `--helper-canister ID --helper-network ic` calls that ID on
  the Internet Computer. The Solana network still comes from the setup.
  The kit shows the deposit address once the
  vault is `confirmed` with no exit in effect. Before that, it shows it only
  if you ask for it, every check in "Before an address is shown" passes
  again, and you state that you have not sent anything. The checks run again
  after you answer.
- **The statement** is typed exactly at the terminal: `I have not sent
  anything`. For `status`, add `--show-address` to be asked. With `--json`,
  it is the flag `--i-have-not-sent-anything`, so never add that flag by
  default. A default, an empty answer, other text, a closed prompt or a
  missing terminal does not count.
- **`links`** shows where to make a passkey. Once the vault is open and every
  check passes, it also gives a link for the setup page. While a receipt-opened vault is
  `opened`, that is `confirm`, where your passkey can confirm the creator.
  Once a vault is `confirmed` (receipt or wallet opening), it is `check`, which checks the vault again. The
  links hold the setup and receipt signature(s) (`depositSig` and `openSig` for receipt openings; `openSig` only for wallet openings). They never hold your RPC
  URL, program or helper: the page has its own program and helper, and asks
  for an RPC URL. Use a different RPC there, so one RPC cannot mislead both.
- **`refund-key`** shows the vault's refund key, as a line that you can save
  as a key file (0600) for `close --key-file`. It shows it only at your
  terminal, never in its output. The vault must be confirmed (it can be
  closed). The key file is read only after that check, and must match the
  setup. The key can only close the vault. It cannot choose where the money
  goes. Keep it off the agent's computer: software that controls your
  terminal can see what it shows, and the key stays in the terminal's
  scrollback. Closing can only pay the wallet shown. If that is not your
  own wallet, never use the key.
- **`close`** is only for a confirmed vault. See "Closing a vault" below.
- **`sweep-stray`** (`[--setup FILE] [--key-file FILE]`) moves tokens that
  were sent to a confirmed vault's deposit address or to the vault's own
  address to its source wallet, and closes those accounts so their rent goes
  there too. The program pays only the source wallet, so the refund key only
  pays the fees and the rent of the wallet's new token accounts. Before the
  source wallet is confirmed it sends nothing. You type `sweep` at the
  terminal; `--confirm-sweep` skips that, for tests only (`AGENT_VAULT_TEST=1`).
  It keeps no progress file, so run it again after any problem. An account
  that cannot be closed has its tokens moved without closing it, and an empty
  one is only noted. Some tokens can never move, such as ones with a transfer
  hook or that cannot be transferred at all.
- **`sweep-in`** wraps later SOL deposits sitting at the deposit address into a
  confirmed, running vault's wrapped-SOL account (using `sweep_in`). It refuses
  unconfirmed, closed, or mismatched vaults (closed vaults use `close`), refuses
  the vault's refund key as fee payer, and uses `--key-file FILE` (0600) or
  `agent.json` to pay the 5,000-lamport network fee. For receipt setups it needs only account reads. In JSON,
  `observedDepositLamports` is the deposit balance sampled before sending.
  A zero sample skips the transaction. `swept: true` means the transaction
  finalized. Another deposit or sweep can change the balance the program
  wraps at execution, even to zero.
- **`demo`** starts with SOL pairs against USDC, USDT and JUP in a fixed vault.
  Use `demo --starter-pairs jup,usdt --token-list expandable` to select another
  list and mode. The first selected mint is used for the practice trade. It runs two tests, each on a new local network with throwaway keys.
  It never connects to devnet or mainnet. The first (about 2 minutes) uses
  the real pages with a virtual passkey, from a new passkey to an approved
  practice swap (see `apps/approval-page/README.md`). The second (about 30
  minutes) is the helper's end-to-end test of attacks, failures and crashes
  (see `packages/helper-script/README.md`). It needs the Solana tools and
  Rust. The first time, it installs the page's test packages and downloads
  its own headless browser.

For a phone cross-check, leave the original passkey enrolment tab open.
After setup, scan the settings QR as text and paste the code there. JSON
output provides the same code in `phoneSettings`. Review the phone's settings
and compare its locally derived address with the full recipient in your wallet.
Keep the code private. It reveals the intake before funding.

**Send SOL only.** Tokens sent to the deposit address, or to the vault's own
address, stay there until the vault is confirmed. Then `sweep-stray` can move
most of them to the source wallet, never anywhere else.

## Check a local release and wallet opening

To write the manifest from the local test build and print its fingerprint, run
`node scripts/release-manifest.mjs --local-validator --out release.json --network GENESIS_HASH --program-id ID --upgrade-authority ADDRESS --helper ADDRESS --cycles-recipient ADDRESS --origin ORIGIN`
from the repository root. This labels the test-key binary and permits the checkout pages to retain their placeholder pins. Add `--allow-dirty` for local fixtures with uncommitted inputs. An ordinary release requires a clean checkout, deployment-matched page pins and the program in `programs/vault/target/deploy/`. Every bundle checks page copies and hash lists. Use `null` for a locked program. Get the fingerprint from a source you trust outside the invitation.

- `verify-release --manifest FILE --fingerprint HEX` checks the fingerprint, program bytes, upgrade authority and page files.
  It reads the program from the chain, so you do not need to build it.
  Pass the manifest origin as `--page-url URL` to check the hosted files and both navigation routes. The report identifies its source. Set your RPC in the kit config or pass `--rpc URL`.
- Use `setup --opening-mode wallet` to save the refund key and produce the invitation settings. Existing setups default to receipt opening.
- `prepare-table --invitation FILE` uses the key in `agent.json` to pay for a table holding the opening accounts and starter mints.
  Add the printed address as `lookupTable` before sending the invitation. An invitation that already names a table reuses it after checking its authority, contents and activation. Keep the agent's table state directory (by default `tables/` in the kit home, configurable with `--state-dir DIR`) and use the same directory for concurrent calls and retries. It saves the setup hash, table address and signed transaction identity before submission. Rerunning resumes the saved attempt or reuses the matching active table. An occupied slot can be retried at the next finalized slot.
- `close-table (--invitation FILE | --lookup-table ADDRESS) [--state-dir DIR] [--agent-key FILE] [--rpc URL]`
  deactivates an active setup lookup table (signed by `agent.json`), reports remaining cooldown slots (~513 slots) while deactivating, and closes a cooled-down table to reclaim its rent back to `agent.json` and remove the local `tables/` state files. Rerunning on an already-closed table succeeds idempotently.
Use the code saved directly from the owner's enrollment page. The invitation and proof may come from another party.

- `check-opening --manifest FILE --fingerprint HEX --invitation FILE --wallet ADDRESS --amount LAMPORTS --passkey-code CODE --proof FILE`
  checks the release, builds the opening and reads back its bytes. Add `--transaction BASE64` to check a supplied transaction.
  The default maximum network fee is 500,000 lamports. Set `--max-network-fee LAMPORTS` to choose another ceiling. The report includes the funding amount, exact message fee, total debit, preflight slot, rent and expected wrapped remainder. Account balances can change before signing.

Write the invitation as `{"release":"<fingerprint>","settings":"<kit settings code>","lookupTable":"<address>"}`.
The proof is JSON with `expiresAt` (Unix seconds), `clientDataJSON` (the exact browser text)
and `secp256r1` (base64 instruction data). The local test supplies this proof.

If a check fails, correct the reported mismatch and run it again. Before signing, review the payout wallet, fees, caps and tokens.
The wallet must sign exactly the printed message. Handing it to a real wallet is not built yet.

## Closing a vault

`close` ends a confirmed vault for good, without its passkey or a helper,
and moves what it holds to its source wallet (the creator your passkey
confirmed). It cannot pay any other wallet. Closing takes effect at once,
cannot be cancelled and has no delay. The source wallet can also close a
confirmed vault, but no tool for that is built yet.

**It cannot check whose wallet that is.** `close` shows the full address
that its RPC reports. An RPC that lies could show your own address, and
closing would still pay the real creator. **Check the full source address
with a second RPC before you type `close`.** If it is not your own wallet,
stop, and never close the vault: everything would go to that wallet.

Receipt-path recovery uses finalized account state. For wallet openings, `status`, `refund-key` and `close` verify the named finalized tag-29 transaction and match its signer to the confirmed payer and payout wallet. Pass `--open-signature SIG` or keep the verified signature cached by `status`. No deposit signature or helper is needed. Too many token accounts,
or bad ones, can still stop `close` from finishing (see "Known limits").

**Give each vault its own refund key,** as `setup` does. A key used by
several vaults links them in public, and whoever steals it can close all of
them once they are confirmed. The key only works once the vault is
confirmed, and can then only close it.

```bash
node $kit close [--setup FILE] [--key-file FILE]
```

- The setup's refund key signs. `--key-file` uses your own copy of it
  (0600), such as on another computer. Otherwise, the kit uses the one that
  `setup` saved. Nothing overwrites or deletes a key file.
- It checks the vault and the key, then you type `close` at the terminal,
  even with `--json`. `--confirm-close` skips that question. It is for tests
  only: it needs `AGENT_VAULT_TEST=1`, and devnet or a local network.
- The refund key's address needs a little test SOL for the network fees
  (a fixed 5,000 lamports, 0.000005 SOL, for each transaction: it does not
  read the fee from the network) and for the rent of new accounts (about
  0.002 SOL each). The rent goes into accounts that end up with the source
  wallet, so it does not come back to the refund key. Before each step,
  `close` checks that the key can pay for it, at today's rent, and still
  keep the minimum that Solana requires (or exactly nothing). Keep only a
  small amount of SOL on the key, added when it is needed: whoever holds the
  key can spend that SOL, and `close` leaves any balance on it.
- Dust sent to the deposit address after a run can cost the key about
  0.002 SOL on the next one, to create the wrapped-SOL account again. That
  rent reaches the source wallet when the account is swept.
- After closing the vault, it wraps SOL at the deposit address. Then it
  moves the vault's wrapped SOL (as SOL), its other SOL, the tokens in the
  setup and everything else, in that order. Each account has its own
  transaction. Junk tokens come last, so they cannot use up the key's SOL
  first. If the key cannot pay for one step, later ones that cost less
  still run.
- If an account cannot be moved, the others still are. If one cannot be
  closed, its tokens are moved without closing it, and only its rent stays.
  That is a note, not money left behind. Wrapped SOL is never moved that
  way, so it always arrives as SOL. If its transaction does not go through,
  it is in `left`, and the next run tries again. A transaction that the RPC
  refuses is only given up once it can no longer land, after a minute or
  more. Each other token account that cannot be moved can take two of those.
- At the end, it reads everything again: SOL first, then the token
  accounts. Each of those steps must be at least as new as everything read
  before it, including the vault read that showed it closed. If the RPC is
  behind that, `close` stops with an error: run it again. Whatever these
  reads show still holds money is in `left`, with the reason, even if it
  arrived during the run. `swept` lists the accounts that were moved. The
  vault account keeps its rent.
- One RPC URL can be many nodes, some behind others. `close` then stops with
  an unclear result instead of guessing, and running it again is the answer.
  A transaction counts as expired only if its status is missing at or after
  the slot of a final block that is past its end. The status answer's slot is
  a processed slot, so a node on an abandoned fork could still give a false
  "expired". Even then, money goes only to the source wallet. After 120
  status answers that are behind the final block (at least two minutes), the
  result is unclear. Otherwise, it keeps waiting while the block height has
  not passed the end, or while an up-to-date status has not become final.
  None of this has been tested with public RPC providers.
- `NOT CLOSED` (`closed: false`) means that nothing was sent. If the closing
  transaction was sent but the vault does not show as closed, the result is
  unclear, whatever happened to that transaction.
- If it cannot tell what happened, it stops and says so. If the wallet
  shown is yours, **run `close` again after any problem.** It keeps no
  progress file. It reads the vault first, never closes it twice, and moves
  what is left. An already closed vault needs the same answer.

Known limits:

- Runs can be slow, because a refused transaction is only given up once it
  can no longer land.
- A bad token that someone sends can stop `close` from ever exiting with 0.
- The rent of a new Token-2022 account is worked out for the smallest size
  (170 bytes). If a token needs more than the key has, that token is left.
- If an address has so many token accounts that the RPC cannot list them,
  `close` ends with an error, but only after it has tried the SOL, the
  wrapped SOL and the setup's tokens in their usual (associated) accounts.
- It does not move confidential Token-2022 balances.
- The last check does not include SOL sent to the address of a wrapped-SOL
  account that no longer exists, or money that arrives after that check.
- Software that controls your terminal can read the key or type `close`.
- The typed `close` question has been tested only with a simulated network.
  The tests against a real validator skip it with `--confirm-close`.

## Before an address is shown

`readSetup` is the only way to get a deposit address. It decodes the exact
bytes that are hashed and applies every configuration rule the program has.
A configuration without the agent fee and salt is refused. It also refuses
agent and refund key addresses that could never sign. `checkBeforeDeposit` then
checks that:

- the RPC is on the setup's network, and the program is there and can run;
- neither the vault nor the deposit address has ever been used, not even by
  a transfer that is not final yet;
- at today's rent, with the helper's full refund and the 0.003 SOL cycles
  contribution, a first transfer of X leaves something to wrap, and the
  agent's fee money can create its account;
- the network matches the setup.

If any of this cannot be checked, no address is shown. The checks look for
activity at `processed` (accounts) and `confirmed` (transactions), first and
last. This newer data can only hide an address. It never counts as a first
transfer, and it cannot show a transfer that the network has not seen yet.

The defaults (`DEFAULTS` in `src/setup.js`) are for devnet: 0.01 SOL per
trade, 0.05 SOL per 24 hours, 0.005 SOL for the agent's fees, a 3-day recovery
delay (required, but not used), 2 minutes to carry out an approved trade, and
an empty fixed list. **A fixed vault with no listed tokens can never trade.** It can only hold SOL and pay it
out, and `setup` says so before you decide. List tokens with `--token`.

## The check (`checkVault`)

`checkVault({ rpc, setup, expectedHelper, expectedRecipient })` returns `state`, `creator`,
`deposit`, `reasons`, `otherSenders`, `exits` and `firstSender`. `setup` is a
saved setup: `{ network, programId, bytes, depositSignature, openSignature }`.

| State | Meaning |
|---|---|
| `waiting` | not open yet, or something could not be read |
| `opened` | everything matches, and you have not decided about the creator |
| `confirmed` | everything matches, and your passkey confirmed the creator. This only describes what is on Solana. A closed vault is also `confirmed`, with its exit in `exits` |
| `stop` | something is wrong. Send nothing and confirm nothing |

`creator` and `deposit` are null unless the state is `opened` or `confirmed`.
While waiting, a transfer may be on its way, so never show an address or say
that nothing was sent.

It checks that the program owns the vault. Every byte of the account must
match the setup, except what normal use changes. The account must be 2,272
bytes: any other size, such as the 7,062 bytes of an earlier version, is
`stop`. The creator must be the
qualifying deposit signer, and the expected helper must have signed the opening, which
must name the expected cycles recipient. If it names another, the state is
`stop`, and it says the recipient is wrong (the program refuses such an
opening with error 56, unless it was built with that recipient). Only a
confirmed vault can be paid out or closed, and only to its creator. `exits`
shows a closed vault's exit: its state (`active`), its destination and its
deadline (always `null`, because it takes effect at once). Any other exit is
`stop`. If the creator is wrong, do not send more or turn on the vault. If it
is already on, take nothing out: everything goes to that creator. There is no
refund.

Policy 1 requires a single top-level ordinary System transfer from a static signer. It must be the only instruction touching the writable intake, increase its balance by the exact amount, transfer at least 0.06 SOL and start below that threshold. Other senders are not scanned (`otherSenders` is null). Subthreshold transfers that bring the intake to 0.06 SOL or more before a qualifying deposit strand the funds. There is no refund.

Before opening, `status` can check up to 32 recent candidates, or use `--deposit-signature SIG`. After opening, `status` and `links` use the deposit and opening signatures. The helper can supply these locators. Both commands check the receipts independently at finalized commitment. Supply `--open-signature SIG` if the helper no longer holds it. Successfully verified signatures are saved in adjacent `.depositSignature` and `.openSignature` files. Keep them with the setup.

The opening must contain the expected tag-21 instruction, exact setup and accounts, helper signer, recipient and creator. The deposit must be strictly earlier. Equal slots require the signatures in that order in the finalized block. The setup page ships copies of the checks and verifies both receipts on its own endpoint. Run `node apps/approval-page/scripts/page.mjs copy`, then `hashes`, after editing the shared modules.

## Tests

```bash
cd packages/kit && npm test     # also needs python3, for the terminal tests
```

They cover the shared cases (as they are, and as raw RPC answers), missing
or changed answers, every byte of the vault account, the files, and the real
command at a real terminal. `programs/vault/test/kit.test.mjs` compares the
kit's rules and vault check with the real program in LiteSVM.

Not tested: devnet, public RPC providers, real wallets or passkeys, and
Windows. Nobody independent has reviewed this.
