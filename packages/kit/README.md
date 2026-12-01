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
```

**Send only once.** A transfer can take a few minutes to become final and
show in `status`. If you already sent, wait and do not send again. Not seeing
a transfer proves nothing.

`node $kit help` lists every option. Every command takes `--json`. `status`
exits with code 2 if the state is `stop`, and any error exits with code 1.

Files are kept in `~/.config/agent-vault/devnet` (or `AGENT_VAULT_HOME`),
which must be private (0700). Its `config.json` (0600) can hold `programId`,
`helper`, `network` (`devnet` or a genesis hash), `rpc` and `helperUrl`.
Whatever is in neither that file nor an option is an error. Nothing falls
back to a test key.

- **`agent-key`** makes the agent's key in a 0600 file, never replaces it,
  and prints only the public key. `setup` needs only the public key, so the
  agent can run on another computer.
- **`setup`** shows every setting and asks for your decision. It asks at
  the terminal itself, so an agent running the command cannot answer through
  standard input. `--unattended` skips the questions. It is for tests only:
  it needs `AGENT_VAULT_TEST=1`, `--copy`, and devnet or a local network.
  That variable is not protection against software that already controls
  your computer. After you type `yes`, `setup` first saves a new refund key
  in `refund-keys` (0600, in a 0700 folder, never overwritten) and reads it
  back. If that fails, it saves no setup and shows no address. Then it saves
  the setup (0600, never overwritten) in two folders, reads both copies back
  and runs its checks again. If it cannot save them, the key file stays.
  Only then does it show the deposit address. The setup holds only the
  refund key's public address. The kit never prints the private key or the
  path of its file. **Withdrawals only go back to the wallet that sends
  first.** Use one you control and have backed up, not an exchange or a
  wallet the agent can access. Until the vault is on (confirmed), send only
  the minimum, 0.06 SOL. There is no refund. Until the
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
- **`status`** runs the check below. Once the first transfer is final, it
  also gives the setup to the helper. It shows the deposit address once the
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
  check passes, it also gives a link for the setup page. While the vault is
  `opened`, that is `confirm`, where your passkey can confirm the creator.
  Once it is `confirmed`, it is `check`, which checks the vault again. The
  links hold the setup and the slot it was made at. They never hold your RPC
  URL, program or helper: the page has its own program and helper, and asks
  for an RPC URL. Use a different RPC there, so one RPC cannot mislead both.
- **`demo`** runs two tests, each on a new local network with throwaway keys.
  It never connects to devnet or mainnet. The first (about 2 minutes) uses
  the real pages with a virtual passkey, from a new passkey to an approved
  practice swap (see `apps/approval-page/README.md`). The second (about 20
  minutes) is the helper's end-to-end test of attacks, failures and crashes
  (see `packages/helper-script/README.md`). It needs the Solana tools and
  Rust. The first time, it installs the page's test packages and downloads
  its own headless browser.

**Send SOL only. Any other token sent to the deposit address gets stuck.**

## Before an address is shown

`readSetup` is the only way to get a deposit address. It decodes the exact
bytes that are hashed and applies every configuration rule the program has.
A configuration without the agent fee and salt is refused. It also refuses
agent and refund key addresses that could never sign. `checkBeforeDeposit` then
checks that:

- the RPC is on the setup's network, and the program is there and can run;
- neither the vault nor the deposit address has ever been used, not even by
  a transfer that is not final yet;
- at today's rent, with the helper's full refund, a first transfer of X
  leaves something to wrap, and the agent's fee money can create its account;
- the RPC keeps history from now on.

If any of this cannot be checked, no address is shown. The checks look for
activity at `processed` (accounts) and `confirmed` (transactions), first and
last. This newer data can only hide an address. It never counts as a first
transfer, and it cannot show a transfer that the network has not seen yet.

The defaults (`DEFAULTS` in `src/setup.js`) are for devnet: 0.01 SOL per
trade, 0.05 SOL per 24 hours, 0.005 SOL for the agent's fees, a 3-day recovery
delay (required, but not used), 2 minutes to carry out an approved trade, and
no tokens. An opened vault's settings can never change. **With no tokens
listed, the vault opens but can never trade.** It can only hold SOL and pay it
out, and `setup` says so before you decide. List tokens with `--token`.

## The check (`checkVault`)

`checkVault({ rpc, setup, expectedHelper })` returns `state`, `creator`,
`deposit`, `reasons`, `otherSenders`, `exits` and `firstSender`. `setup` is a
saved setup: `{ network, programId, bytes, historyFrom }`.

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
match the setup, except what normal use changes. The creator must be the
first sender, and the expected helper must have signed the opening. Only a
confirmed vault can be paid out or closed, and only to its creator. `exits`
shows a closed vault's exit: its state (`active`), its destination and its
deadline (always `null`, because it takes effect at once). Any other exit is
`stop`. If the creator is wrong, do not send more or turn on the vault. If it
is already on, take nothing out: everything goes to that creator. There is no
refund.

The first-sender rule and its transaction format are in
`test-vectors/README.md`. The setup page carries exact copies of
`first-sender.js`, `history.js`, `check.js`, `reads.js` and `setup-rules.js`
(see `apps/approval-page/README.md`). After changing one, run
`node apps/approval-page/scripts/page.mjs copy`, then `hashes`. These files
must not use anything from Node. `src/history.js` reads the history at finalized. It uses
`historyFrom`, the slot at which the setup was made, to tell whether the RPC
has deleted any history it needs. It reads up to 50,000 signatures and 5,000
transactions, and answers "unknown" beyond that. For an opened vault, it
reads transactions only up to the opening.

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
