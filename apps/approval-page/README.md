# Approval page and setup page

Two static pages for the vault program (`programs/vault/`). They have no
server, no framework, no build step and no third-party code. The vault
program enforces its own rules for every action, whatever the pages say. It
cannot check who sent the first transfer, or the backup test. The kit checks
the first sender too, but only the setup page checks the backup test.

- **The approval page** (`site/`, served at `<origin>/`) is what an owner uses
  day to day. It approves a trade or a move between sleeves, withdraws, exits
  (and switches an exit's destination), locks down, starts or cancels a
  settings change, cancels a recovery exit, and shows a read-only overview.
  This is the page meant to be published once and locked.
- **The setup page** (`setup/`, served at `<origin>/setup/`) creates
  passkeys. Once a first transfer has opened a vault, it checks it, lets the
  passkey confirm or reject the wallet that sent first, and tests the backup
  wallet. It also still has the older flow for `create_vault` vaults (below).
  Opened vaults never use that flow, and nothing in the new one links to it.

Both pages must be served on the **same origin**: a passkey is bound to its
page address (scheme, host and port), and the passkey a setup page creates
is the one the approval page at that address uses.

Pre-release. Not audited. Tested only in headless Chromium with a virtual
authenticator against a local validator. See `REAL_DEVICE_CHECKLIST.md`.

## Files

- `site/`: `index.html`, `style.css`, `app.js` (the approval screens), `core.js`
  (what each passkey action says, from the signed bytes), `text.js` (links,
  amounts, times, text from outside), `ui.js` (screen helpers, loading a
  vault, the fee key, running a passkey action), `chain.js` (RPC with
  timeouts and size limits, transactions, the fee key, the local passkey
  signature check), `config.js` (program id, version, token and network
  names), `vault-client/` (an unchanged copy of `packages/vault-client/src`).
- `setup/`: `index.html`, `setup.js` (start, enrolment and the older flow),
  `setup-core.js` (links, enrolment codes, and the older flow's configuration
  and status), `opened.js` (the screens for opened vaults), `hello.js` (the
  backup test), `recover-key.js` (the public key behind a passkey signature),
  `kit/` (below), plus identical copies of the shared files above.
- `setup/kit/`: exact copies of the kit's `first-sender.js`, `history.js`,
  `check.js`, `reads.js` and `setup-rules.js`, so the page and the kit apply
  the same checks. Only `client.js` there is the page's own: it says where
  the page's vault client is. Change the kit's files, never the copies.
- `site.PAGE_HASHES`, `setup.PAGE_HASHES`: SHA-256 of every shipped file of each page.
- `scripts/page.mjs`: writes and checks the hash lists and the copies.
- `tools/links.mjs` (setup and approval links from enrolment codes and a
  configuration file) and `tools/pin.mjs` (pin a deployment, then regenerate
  the copies and hash lists): for real-device tests, see `REAL_DEVICE_SETUP.md`.
- `test/unit/` (Node only) and `test/e2e/` (real browser, local validator).

`config.js` also fixes the helper (`HELPER`) that must have signed a vault's
opening. The placeholder is the System Program, which can never sign. The
tests serve it replaced by the public TEST helper key, and `tools/pin.mjs`
refuses to pin that key.

`config.js` holds a test placeholder program id and pins it to one network
(`PINNED_GENESIS`): passkey messages are built only for an endpoint of that
network, and nothing in a link can add or change it. The placeholder pins a
genesis hash no network has, so this build refuses every real endpoint; the
end-to-end tests serve that line replaced by their local validator's
genesis hash (and, apart from it and `HELPER`, check every served byte
against the repository). A published page carries the real program id, its
network and its helper. Changing any of them changes the hashes, as it should.

## Serve them locally

Serve `site/` at `/` and `setup/` at `/setup/` of one origin, for example
with Python:

```bash
mkdir -p /tmp/pages && cp -R apps/approval-page/site/. /tmp/pages/ && cp -R apps/approval-page/setup /tmp/pages/setup
python3 -m http.server --bind 127.0.0.1 8080 --directory /tmp/pages
```

Then open `http://localhost:8080/` (approval) or `http://localhost:8080/setup/`.
Passkeys work on `localhost` without HTTPS; anywhere else the pages must be
served over HTTPS at a canonical address (`https://host[:port]`, lower case,
no default port, no path in the origin).

When publishing, the host should also send, where it can: `Content-Security-Policy:
frame-ancestors 'none'`, `Cross-Origin-Opener-Policy: same-origin` (so a page
that opened the approval page cannot later navigate it), `X-Content-Type-Options:
nosniff`, and long-lived immutable caching. Nothing may rewrite the files.

## Check a copy against this repository

```bash
node apps/approval-page/scripts/page.mjs verify <directory with the approval page's files> site
node apps/approval-page/scripts/page.mjs verify <directory with the setup page's files> setup
```

or, without Node, from inside a directory holding a copy and its hash list:

```bash
tr -d ' ' < site.PAGE_HASHES | sed 's/^\([0-9a-f]\{64\}\)/\1  /' | sha256sum -c
```

(`shasum -a 256 -c` on macOS). The hashes are written in groups of eight
characters because the repository's leak gate refuses long runs that look
like Solana addresses. To fetch a published copy, `curl` each path listed in
the hash list. After changing a shipped file, run `node scripts/page.mjs copy`
(if a shared file or the client changed) and `node scripts/page.mjs hashes`;
the unit tests fail while either is out of date. Every screen shows the
page's version next to its address.

## Links

Every parameter is in the fragment (after `#`), which browsers do not send to
the page's host. A link with a parameter before `#`, a repeated or unknown
parameter, or a malformed value is refused, and the value is never echoed.

Approval page (`<origin>/#…`):

| `do=` | parameters |
|---|---|
| `approve` | `rpc`, `vault`, `seq` (proposal number), `fee` optional |
| `withdraw` | `rpc`, `vault`, `mint`, `amount` (base units), `to`, `fee` optional |
| `exit` | `rpc`, `vault`, `to` optional, `fee` optional. While an exit is in effect, this switches it (a different signed kind). |
| `lockdown` | `rpc`, `vault`, `fee` optional |
| `change` | `rpc`, `vault`, `kind` (1-11), `data` (base64url), `fee` optional |
| `cancel` | `rpc`, `vault`, `id` (change number), `fee` optional |
| `cancelrecovery` | `rpc`, `vault`, `fee` optional |
| `overview` | `rpc`, `vault`, `fee` optional (used to sweep after an exit) |
| `apply` | `rpc`, `vault`, `id`, `fee` optional: apply a pending change once its delay has passed (anyone may; no passkey) |

Setup page (`<origin>/setup/#…`):

| `do=` | parameters |
|---|---|
| `enrol` | none: creates a passkey bound to this page address and shows its enrolment code |
| `confirm` | `setup` (the setup's bytes, base64url), `from` (a slot), `rpc` and `fee` optional: checks an opened vault, and the passkey confirms or rejects who sent first |
| `check` | the same parameters: checks the vault again and tests the backup wallet, with no passkey. It does not use `fee` |
| `setup` | (older flow) `rpc`, `cfg` (the starting configuration, base64url), `fee` optional, `more` (every starting passkey's 162-byte details, base64url; shown only where they match the configuration's hashes) |

`fee` is a throwaway Solana key (64 bytes, base58) holding a few cents. It
only pays fees (and, when needed, the rent of a token account or of a new
vault): it cannot approve, move or withdraw anything. Anyone who sees the
link can at most spend its balance. Without `fee`, the page asks the owner to
paste a key. The approval page's start screen lets the owner type their own
endpoint and vault address, to see the vault, exit or lock down when the
desk is gone.

`agent-vault links` (see `packages/kit/README.md`) makes the `confirm` and
`check` links. They hold no endpoint, program or helper, and the page refuses
a link with `program` or `helper`. Without `rpc`, the owner types an endpoint
(as on the approval page, it then goes into the fragment). It should differ
from the kit's, so that one endpoint cannot mislead both.

## Opened vaults

**This section covers only opened vaults, not the older `create_vault` flow.
Before a vault opens, the page has no setup, so it knows no address. At no
time does this flow show, copy or link to a deposit address.** Only the kit shows
it. If someone opens a link too early, the page sends its endpoint only the
vault's address. Once the vault is open, the page works out the deposit
address itself, and sends it to the endpoint to read its history.

Both links first check:

- before any request, every rule for the setup's exact bytes, its network,
  and that its passkey belongs to this page address;
- that the endpoint is on the page's network and the vault exists;
- everything in the kit's `checkVault`: the whole account against the setup,
  the first sender, the creator, the helper that signed the opening, and any
  exit. It reads finalized data. Transfers after the opening change nothing.

| Result | What the page does |
|---|---|
| waiting or stop | shows every reason in full, and nothing to confirm or reject |
| opened | `confirm` asks for a decision. `check` only shows the vault |
| confirmed | `check` offers the backup test, unless an exit is in effect |

**Deciding.** The page shows the whole creator and backup addresses, the
limits, and other senders, which warn but never block. Any pending recovery
exit, with its destination and deadline, comes before the two choices.
Confirming cancels it. Rejecting pays the backup wallet, so **do not reject
if its key may be stolen**. Once an exit's deadline passes, the creator can
no longer be confirmed. The passkey button needs a choice, the typed word, a
fee key, and checks read within the last 90 seconds. The page reads
everything again each minute, and after the signature before it sends
anything. It also compares the newest (confirmed) account with the finalized
one. If anything changed, it stops. Then it reads the vault again and gives
one of its three results: done, not done or unknown.

The setup holds only a hash of the passkey, and a browser gives no public key
when it signs. The page recovers the two keys that the signature allows, and
uses only the one whose hash is in the setup. The program checks it again.

**The backup test ("hello").** The page picks a random amount from 0.001 up
to just under 0.002 SOL (`MIN_HELLO` and twice that). It shows it with the
whole saved backup address. The owner sends exactly that, once, from the
backup wallet to the deposit address **they saved from the kit**. So a hello
sent to a false address never turns the page green.

- Before it picks the amount, the page reads the address's finalized balance
  and transactions, and the newest slot. Nothing up to then counts. The
  newest slot may not be final, so it only leaves more out. The device's
  clock is never used.
- Only a finalized, successful, ordinary System transfer of that exact amount
  counts. The first from the saved backup wallet is green. The first from any
  other wallet means stop, and do not add money. Later copies change nothing.
- Every new transaction must be in a known order, with no gap in the
  balances. `sweep_in` can run in between. If anything is missing or
  unclear, the page keeps waiting. It checks the vault again before it starts
  and before it turns green, and stops if that changed.
- The amount is only in the page's memory and on its screen. It is never in
  the URL, storage, a log or a request. A reload starts a new test.

Green shows that this backup wallet can send. It does not show that the kit
or the computer is honest. Someone who sees the transfer before it lands (its
wallet app's RPC, for example) can put a copy before it. A copy from another
wallet gives a stop. A copy from a false saved backup wallet can give a
**false green**, so compare the whole backup address on the page with your own
wallet.

A hello is not recorded on Solana, so no page knows about an earlier one.
Before every exit to an opened vault's backup wallet, the pages say that
this page has not seen it pass a test. They never block the exit.

**What `from` can and cannot do.** `from` comes from the link, so it is not
trusted. It only makes the page require that the endpoint keeps history back
to that slot. It never leaves out a transaction. A dishonest kit could give a
slot that is too late. With an endpoint that has deleted the earlier history,
that could hide an earlier sender. The page has no slot of its own to check
this with. **So compare every character of the creator with your wallet.**

## The older setup procedure (`create_vault` vaults only)

Never use it for an opened vault.

1. On each device that will hold a passkey, open `<that device's page
   address>/setup/#do=enrol`, create the passkey, and send its enrolment code
   to whoever sets up the vault. Use a different page address (a second
   host) for the second passkey if you can: losing one host must not lock
   the vault.
2. Whoever sets up builds the configuration and sends one `setup` link that
   carries every passkey's details. Ask for two destinations controlled
   independently of each other (two different wallets or exchanges), so that
   losing one never strands the vault.
3. On the first device, open the link on its own page: read every line of
   the configuration (the number of passkeys, each page address,
   every destination, the recovery key, delays, caps) and create the draft.
   Tap "Which passkey does this device hold?": the page must say "This
   device holds passkey N of M". Only then can it activate.
4. On every other device, open the same link on that device's own page
   address, do the same check (each device must name a different passkey),
   and activate.
5. Read "Before you deposit" and tick each of its six checks, including
   that an explorer or a second endpoint shows the vault active. Only then
   does the page show where to deposit.

Before trusting a page's "which passkey" answer, check that page address's
served files against the hash lists (`curl` each file, then `node
scripts/page.mjs verify`): only an honest page at a passkey's own address can
exercise that passkey. `tools/links.mjs` builds setup and approval links from
enrolment codes and a configuration file; `REAL_DEVICE_SETUP.md` walks through
a devnet test end to end.

What to check, and why: a dishonest setup page can put a key of its own in a
passkey slot, or add an extra slot. Matching configuration hashes on two
pages only show that both pages describe the same configuration, not whose
passkeys are in it. So check the **number** of passkeys against your devices,
and run "Which passkey does this device hold?" on each of your devices (on a
page copy you trust): each must name a different passkey, and a passkey no
device of yours names belongs to someone else. A planted passkey
could cancel your settings changes, cancel recovery exits, lock the vault
down, withdraw or exit to the enrolled destinations, and approve proposals
within the caps; it could not pay any wallet that is not an enrolled
destination. A draft is not inert: funds sent before every passkey has
activated are at risk (as soon as any one starting passkey activates, it can
withdraw or exit to the configured destinations, and the recovery key can
lock the vault down and cancel changes at any time). A failed activation means
abandon the vault. A vault with one passkey and a recovery key gets no
second-page check at all. Each passkey slot names its page address as well
as its key, and without a recovery key the passkeys must be on two
different page addresses (the program refuses anything else). Anyone may
have created the identical draft already: that is harmless, and the page
goes on to activation; the draft's "creator" is only who paid for it.

## What the pages can and cannot be trusted for

The program, not the page, decides what happens. An honest copy derives every
sentence from the bytes the passkey signs, or from values read from Solana
that the signature covers; anything else (a token's name from the page's own
list, a delay, a balance, whether the program is locked) is marked with a
dotted underline or listed under "Read from Solana now (not part of what you
sign)". Text from the network endpoint is shown only in a labelled box, as
plain text with unusual characters escaped. Every action except a trade or
move approval has its own banner, a one-sentence consequence and a typed word
before the passkey button works, so an owner expecting a trade cannot
approve one of them by habit.

On a page that is not honest (the design's wording, corrected for the program
as built, for `create_vault` vaults):

> **What a dishonest approval page can do.** It can get the owner to sign one
> action other than the one shown. If that action is a swap, the cost is one
> swap inside the caps. If it is a settings change, such as adding a passkey
> or a destination, nothing happens until the delay ends, the change is
> visible on-chain the whole time, and the owner (or the recovery key) can
> cancel it or lock the vault down. It can also be lock down or exit, which
> move no funds but are permanent: the owner would exit to their own
> destination and create a new vault. Theft therefore needs a dishonest page
> plus an owner who misses the alert for the whole delay. Independent alerts
> are a required setup step for this reason.
>
> **What a dishonest setup page can do.** It can show one configuration and
> draft another, put its own key in a passkey slot, or add an extra slot.
> Each other device's page shows the configuration it activates, so a wrong
> destination, recovery key or cap is visible there, but a planted passkey is
> visible only as a public key the owner must recognise. See "The older
> setup procedure".

**"One swap inside the caps" does not limit how much value can be lost.**
Selling limits use what the tokens cost, not what they are worth now. One bad
sale of tokens that have gone up can lose more than the limit for one trade.
This is also true for opened vaults.

For an opened vault, settings can never change. A dishonest setup page can
show a false creator and get the owner to confirm the wrong wallet, or to
reject the right one, which pays the backup wallet. It can also show a false
backup address, or turn green without a test.

A network endpoint that lies can make an honest page show unsigned values
wrongly. It cannot change what the program accepts: a lie about a signed value
(a minimum, a withdrawal's decimals, the current caps in a change, whether an
exit is in effect) makes the action fail on-chain. But a lying endpoint can
invent an opened vault's history or a hello. The creator is signed, so the
owner comparing it with their own wallet is the check that remains.

## Tests

```bash
cd apps/approval-page
npm test                 # unit tests: Node only, a few seconds
test/e2e/run.sh          # end to end: about 14 minutes
test/e2e/run.sh test/e2e/open.test.mjs     # one file: opened vaults
test/e2e/run.sh test/e2e/demo.test.mjs     # the local demo: setup to a practice swap
```

`run.sh` needs the Solana tools and Rust on `PATH` (see
`programs/vault/README.md`) and installs
Playwright and its headless Chromium inside this directory (git-ignored). It
starts its own `solana-test-validator` with the program at the page's program
id, serves both pages on `http://localhost:47811` and `:47812`, launches a
fresh headless browser with its own temporary profile, the DevTools virtual
authenticator and a non-UTC time zone, and never touches a browser already
running on the machine. Every passkey tap in the tests also checks that no
request starts between the tap and the WebAuthn call. `E2E_SCREENSHOTS=<dir>`
and `REVIEW_SHOTS=<dir>` save phone-width screenshots.

`open.test.mjs` uses the real kit, and opens vaults itself with the public
TEST helper key so that it can also be a dishonest helper. `demo.test.mjs`
is the first part of `agent-vault demo`, and uses the real helper script. It executes the approved swap with the practice
route of the vault's tests: the agent pays the tokens itself, so no exchange
is involved. Names with `[simulated ...]` say what is faked. Real phones,
real wallet apps, devnet and public endpoints are not tested.

CI runs the unit tests only; installing the Solana toolchain and building the program there
would take several minutes.
