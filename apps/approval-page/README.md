# Approval page and setup page

Two static pages for the vault program (`programs/vault/`). They have no
server, no framework, no build step and no third-party code. The vault
program enforces its own rules for every action, whatever the pages say. It
relies on the helper to identify the signer of the qualifying deposit. The kit
and the setup page independently verify that signer's receipt.

- **The approval page** (`site/`, served at `<origin>/`) is what an owner uses
  day to day. It approves a trade, withdraws, exits, locks down, and shows a
  read-only overview. Every vault has one passkey, one sleeve and one payout
  wallet. Owners who select an expandable list at creation can approve an
  additional trade mint here. This is the page meant to be
  published once and locked.
- **The setup page** (`setup/`, served at `<origin>/setup/`) creates
  passkeys. Once the helper opens a vault, the page checks it and shows
  the wallet that signed the qualifying deposit, and one passkey tap turns the vault on.

Links that these pages made for the older `create_vault` vaults (settings
changes, recovery exits, and the setup flow that created and activated
them) are refused before anything is read or sent, with the message that
the link is for an older kind of vault. So is a vault account that was not
made by `open`.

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
- `setup/`: `index.html`, `setup.js` (start, enrolment, and refusing older
  links), `setup-core.js` (links and enrolment codes), `opened.js` (the
  screens for opened vaults),
  `recover-key.js` (the public key behind a passkey signature),
  `qr.js` (vendored `uqr` 0.1.2 QR encoder for displaying the intake address),
  `kit/` (below), plus identical copies of the shared files above.
- `setup/kit/`: exact copies of the kit's `receipts.js`,
  `check.js`, `reads.js` and `setup-rules.js`, so the page and the kit apply
  the same checks. Only `client.js` there is the page's own: it says where
  the page's vault client is. Change the kit's files, never the copies.
- `site.PAGE_HASHES`, `setup.PAGE_HASHES`: SHA-256 of every shipped file of each page.
- `scripts/page.mjs`: writes and checks the hash lists and the copies.
- `tools/links.mjs` (approval-page links; the kit makes the setup page's
  links) and `tools/pin.mjs` (pin a deployment, then regenerate the copies
  and hash lists): for real-device tests, see `REAL_DEVICE_SETUP.md`.
- `test/unit/` (Node only) and `test/e2e/` (real browser, local validator).

`config.js` also fixes the helper (`HELPER`) that must have signed a vault's
opening, and the cycles recipient (`CYCLES_RECIPIENT`) that the opening must
name. The placeholder for both is the System Program. The tests serve them
replaced by the public TEST helper key and TEST recipient, and
`tools/pin.mjs` refuses to pin either.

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
| `exit` | `rpc`, `vault`, `to` optional (only the source wallet), `fee` optional. Refused once an exit is in effect |
| `addtoken` | `rpc`, `vault`, `mint`, `fee` optional (adds one trade mint to a confirmed expandable vault) |
| `lockdown` | `rpc`, `vault`, `fee` optional |
| `overview` | `rpc`, `vault`, `fee` optional (used to sweep after an exit) |

`change`, `cancel`, `cancelrecovery` and `apply` were links for the older
vaults, and are refused.

Setup page (`<origin>/setup/#…`):

| `do=` | parameters |
|---|---|
| `enrol` | none: creates a passkey bound to this page address and shows its enrolment code |
| `wallet-open` | `setup`, `wallet`, `amount` all optional: validates wallet-mode `vault-settings-v1` settings, funding wallet address, and funding amount (no wallet connection), signs the kind-14 passkey proof, and outputs `proof.json` for `agent-vault check-opening --proof` |
| `confirm` | `setup` (the setup's bytes, base64url), `depositSig` and `openSig` (transaction signatures), `rpc` and `fee` optional: receipt-only. Checks an opened vault, and one passkey tap confirms the wallet that signed the qualifying deposit and turns it on |
| `check` | `setup`, `openSig`, optional `depositSig` (required for receipt openings, omitted for wallet openings), `rpc` and `fee` optional: checks the vault again, with no passkey. It sends nothing and does not use `fee`, but passes it on in its links |

`setup` was the older vaults' link, and is refused.

`fee` is a throwaway Solana key (64 bytes, base58) holding a few cents. It
only pays fees (and, when needed, the rent of a token account): it cannot
approve, move or withdraw anything. Anyone who sees the link can at most spend
its balance. Without `fee`, the page asks the owner to paste a key. The
approval page's start screen lets the owner type their own endpoint and vault
address, to see the vault, exit or lock down when the desk is gone.

**Never use a vault's refund key as a fee key.** No page needs its private
key, and no page connects to a wallet. If it is pasted or is in a link, the
page refuses it before it signs or sends anything. A key in a link has
already left the computer it was on: anyone who has seen that link can close
the vault. The approval page reads the vault first, to know its refund key.

`agent-vault links` (see `packages/kit/README.md`) makes the `confirm` and
`check` links. They hold no endpoint, program or helper, and the page refuses
a link with `program` or `helper`. Without `rpc`, the owner types an endpoint
(as on the approval page, it then goes into the fragment). It should differ
from the kit's, so that one endpoint cannot mislead both.

## Opened vaults

During enrolment, the owner can paste Kit settings into the same tab to
check the passkey and derive a first-payment QR locally. Refreshing the tab
discards that enrolment reference. The separate confirm and check screens
keep the intake address off screen. If someone opens a link too early, the page sends its endpoint only the
vault's address. Once the vault is open, the page works out the deposit
address itself, and checks the named deposit and opening receipts.

Both links first check:

- before any request, every rule for the setup's exact bytes, its network,
  and that its passkey belongs to this page address;
- that the endpoint is on the page's network and the vault exists;
- everything in the kit's `checkVault`: the whole account against the setup,
  the qualifying deposit signer, the creator, the helper that signed the opening, and any
  exit. A vault that is not on can have neither an exit nor a lock down. It
  reads finalized data. Transfers after the opening change nothing.

| Result | What the page does |
|---|---|
| waiting or stop | shows every reason in full. The vault cannot be turned on |
| opened | `confirm` asks "Is this the wallet you sent from?". `check` only shows the vault, and links to `confirm` |
| confirmed | says that the vault is on, and how to see its refund key |
| confirmed and closed | says that it is closed for good, and where its money goes |

If the newest (confirmed) account differs from the finalized one, the page
says only that a change is not final yet.

A setup from the older backup-wallet version is refused before anything is
sent. The page shows the kit's whole warning: the owner may have sent money
to it, and must not send again.

**Turning on the vault.** The page shows the whole address of the wallet that
signed the qualifying transfer and the limits. Other senders are not scanned. Once
the vault is on, that wallet (the source wallet) is the only place it can
send money, apart from trades the owner approves, which can still lose
money. This can never change. Losing access to the wallet can mean losing
the money.

If it is not the wallet the owner sent from, the page says: **"If this is not
the wallet you sent from, stop. Do not turn on the vault or send more. The
money already sent cannot be recovered."** It offers no way to reject it or
take the money out, because there is none.

One tap of **"Turn on your vault"** signs once (message kind 11). The passkey
already exists, because the setup holds its hash. That one signature adds it
to the vault and confirms the wallet. The button needs the typed words
"TURN ON", a fee key, and checks read within the last 90 seconds. The page
reads everything again each minute, and after the signature before it sends
anything. It also compares the newest (confirmed) account with the finalized
one. If anything changed, it stops, so a refresh can never change which
wallet is signed. Then it reads the vault again and gives one of its three
results: done, not done or unknown.

The setup holds only a hash of the passkey, and a browser gives no public key
when it signs. The page recovers the two keys that the signature allows, and
uses only the one whose hash is in the setup. The program checks it again.

**The refund key.** For an opened vault, the pages show only its public
address. It can close this vault at once and send everything to the source
wallet. It can do nothing else. It does not work until the vault is on. After
turning on the vault, run `agent-vault refund-key` on your computer (once it
is final, in about a minute), and keep the key off the agent's computer. If
the source wallet is not yours, never use the key.

**Closing.** The passkey (with an exit), the refund key or the source wallet
can close a vault that is on. The source wallet has no tool for it yet. It
takes effect at once, cannot be undone, and pays only the source wallet.
Before an exit, a withdrawal or a sweep, the pages say to stop if that is not
the owner's wallet: nothing should be taken out. Once a vault is closed, they
show the whole source address and offer no passkey action. Anyone can run
the steps that move what is left, and they can pay only that address. The
owner's command for that is `agent-vault close`, which needs the refund key.
The overview's "Send everything" button moves what the vault itself holds. It
needs only a fee key, but unlike `close`, it leaves SOL that is still at the
deposit address.

**Receipt verification.** Both signature hints are untrusted. The page verifies the exact finalized tag-21 opening against the setup, its PDAs, helper signer, creator and cycles recipient. It checks the finalized account and verifies the matching source's qualifying deposit. The transfer must have raised the balance by at least 0.06 SOL from below 0.06 SOL, with exactly one instruction touching the intake. Smaller transfers that together reach the threshold before a qualifying deposit strand the funds. The deposit must precede opening, with finalized block positions required for equal slots. Missing evidence prevents confirmation. Compare the entire creator address with your wallet.

A setup whose passkey names a page address that no browser produces could
still open, but could never be turned on: its money would be stuck. The
kit's setup rules refuse such a setup, and the page checks that the
setup's passkey belongs to its own page address before any request.

## What the pages can and cannot be trusted for

The program, not the page, decides what happens. An honest copy derives every
sentence from the bytes the passkey signs, or from values read from Solana
that the signature covers; anything else (a token's name from the page's own
list, a balance, whether the program is locked) is marked with a
dotted underline or listed under "Read from Solana now (not part of what you
sign)". Text from the network endpoint is shown only in a labelled box, as
plain text with unusual characters escaped. Every action except a trade
approval has its own banner, a one-sentence consequence and a typed word
before the passkey button works, so an owner expecting a trade cannot
approve one of them by habit.

**What a dishonest approval page can do.** It can get the owner to sign
one action other than the one shown. If that action is a swap, the cost is
one swap inside the caps. A withdrawal or an exit can pay only the source
wallet. A lock down or an exit moves no funds elsewhere, but is permanent:
the owner would then make a new vault. An expandable vault permits a signed mint enrollment.
The program fixes the passkey and payout wallet in both list modes.

**"One swap inside the caps" does not limit how much value can be lost.**
Selling limits use what the tokens cost, not what they are worth now. One bad
sale of tokens that have gone up can lose more than the limit for one trade.

**What a dishonest setup page can do.** It can show a false creator and get
the owner to confirm the wrong wallet. The vault could then pay only that
wallet. A dishonest page can also say that a
vault is on, or not closed, when that is false, or ask for the refund key.
**Never give that key to any page.**

A network endpoint that lies can make an honest page show unsigned values
wrongly. It cannot change what the program accepts: a lie about a signed value
(a minimum, a withdrawal's decimals, whether an exit is in effect) makes the
action fail on-chain. But a lying endpoint can invent an opened vault's
history. The creator is signed, so the owner comparing it with their own
wallet is the check that remains.

## Tests

```bash
cd apps/approval-page
npm test                 # unit tests: Node only, a few seconds
npm run test:phone       # Chromium, virtual passkey, local fixtures, no validator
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
request starts between the tap and the WebAuthn call. `E2E_SCREENSHOTS=<dir>`,
`LINKS_SHOTS=<dir>` and `STATES_SHOTS=<dir>` save phone-width screenshots.

`open.test.mjs` uses the real kit, and opens vaults itself with the public
TEST helper key so that it can also be a dishonest helper. `demo.test.mjs`
is the first part of `agent-vault demo`, and uses the real helper script. It executes the approved swap with the practice
route of the vault's tests: the agent pays the tokens itself, so no exchange
is involved. Names with `[simulated ...]` say what is faked. Real phones,
real wallet apps, devnet and public endpoints are not tested.

CI runs the unit tests only; installing the Solana toolchain and building the program there
would take several minutes.
