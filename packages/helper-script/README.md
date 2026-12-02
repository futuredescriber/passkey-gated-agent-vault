# Script helper

Opens vaults. Someone gives it a setup. It finds who sent the first transfer
to the deposit address and opens the vault with that wallet as its creator.
It can do nothing else with a vault, and the owner's kit checks its work
independently. It has no dependencies, and shares the kit's code. It needs
Node 20.11 or later.

Pre-release and not audited. It runs only on devnet and local networks.

## Run

```bash
node packages/helper-script/bin/helper.mjs --config FILE
```

`FILE` must be private (0600) and hold every one of these:

| Setting | Value |
|---|---|
| `port` | port on 127.0.0.1 (0 picks a free one) |
| `rpc` | a list of different RPC URLs. They must all agree, so use independent ones |
| `programId`, `network` | the program, and `devnet` or a local network's genesis hash |
| `cyclesRecipient` | the address the program was built with, which `open` pays the 0.003 SOL cycles contribution to. It cannot be the helper |
| `historyFrom` | a slot from before the program was first deployed on this network. Every RPC must keep history from then on. 0 always works, but needs RPCs that keep all of it |
| `keyFile` | the helper's key (0600). It must be the key the program was built with, and it pays the network fees |
| `stateFile` | where it keeps its state, in a private folder (0700). Only one helper can use it |

Never use the public TEST helper key outside a local network. Run only one
helper with each key.

## API

It listens only on 127.0.0.1 and refuses web pages (any `Origin` header or
another `Host`, with no CORS). There is no admin request. Request bodies must be
JSON of at most 4 KB and arrive within 10 seconds.

- `POST /open {"setup": "<base64url>"}` checks the setup before any network
  call.
- `GET /status/<deposit address>`

Both answer `{ address, state, reason }`.

| State | Meaning |
|---|---|
| `none` | not stored. `reason` may say why, such as no first transfer yet, a refund, or RPCs that disagree |
| `queued` | the first sender is known, and no transaction that could still land exists |
| `sent` | the signed transaction is saved, and has probably been sent |
| `done` | every RPC shows the vault open, at finalized |
| `parked` | stopped after too many problems. `POST /open` tries again after a minute's pause |
| `busy` | (only from `POST /open`, with status 503) too many requests or no room. Nothing changed |

## How it avoids paying twice

- **Save, then send.** The signed bytes are saved, in one step and safely on
  disk, before they are first sent. Until their blockhash expires, only those
  exact bytes are sent.
- **Before signing again,** every RPC must show, at finalized, that the block
  height is past the old transaction's end, and that the vault did not exist
  at or after that point. Then the whole history is checked again.
- **After a crash** it carries on from the saved state. The program also
  opens each setup only once.
- **A damaged state file** stops it from starting and is left unchanged.
  Start with a new one only once every RPC's finalized block height is past
  the last valid block height of anything the old helper signed, and a fresh
  finalized check shows that the vault still does not exist.
- **State from the older backup-wallet version** is not moved to this one. A
  helper will not start with it. If you kept local test state, check your old
  setups first, then start with a new state file. The vault account is now
  2,272 bytes, and the kit refuses the earlier 7,062-byte vaults, so start
  local test networks and helper state again after that change too.

| What the RPCs say | How it is used |
|---|---|
| The vault, the first sender, whether money was taken out | finalized. All must give the same answer. Otherwise it retries, and parks the item after 8 problems in a row |
| Other senders | not used to decide, so not compared: more can arrive between reads |
| Block heights | finalized. Not compared, but every RPC must be past the end |
| Blockhashes | confirmed. Not compared. It uses the latest end that any RPC gives, and a different RPC's blockhash for each try. Ends more than 300 blocks apart count as a problem |

A new setup is stored only once every RPC agrees on its first sender. If they
disagree before then, the answer is `none`, and nothing is parked. An item
refunded while it waits is dropped. After 5 transactions that never open the
vault, it is parked. At most 5 items and 5 new checks run at once. At most
500 items are stored. Finished ones make room first, then parked ones with
no transaction. New checks are limited to 60 a minute, and one every 3
seconds for each address. A failing item waits longer before each try, so it
does not hold up the others.

Its refund is two network fees (10,000 lamports): its own, and one more for a
transaction that fails. The cycles contribution goes to the cycles recipient,
not to the helper. It adds no priority fee or compute-budget instruction, so
on a busy network it may be slow. If the program refuses `open` with error 56,
the parked item says that `cyclesRecipient` is probably not the one the
program was built with.

State saved before the cycles recipient (version 1) is refused, and left
unchanged. Start with a new state file under the same conditions as for a
damaged one.

**Known limit:** the program cannot see history, and there is no refund. If
the helper never opens a vault, or someone floods its deposit address with
transactions, the money there is stuck (see `docs/STATUS.md`). The helper
still drops an item whose history shows money leaving the address, although
before opening nothing but `open` can do that now.

## Tests

```bash
cd packages/helper-script
npm test            # a simulated chain, the API, and the real command
npm run test:e2e    # a real local validator
```

`test:e2e` (also the second part of `agent-vault demo`) needs the Solana tools from
`programs/vault/README.md`. It builds the program for the tests (never the
deployable file), starts its own validator on free local ports, and removes
everything when it ends. It takes about 30 minutes. CI does not run it. It uses the
real program, kit command, helper processes and transactions, with software
passkeys. Crashes are real (SIGKILL). A proxy between the helper and
validator chooses the moment, and also fakes faulty RPCs. The names of those
tests say what is simulated.

Not tested: devnet, public RPC providers, real passkeys, long runs, and power
loss. Nobody independent has reviewed this.
