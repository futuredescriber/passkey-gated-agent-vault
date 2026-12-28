# Approval page and setup page

Two static pages for the vault program (`programs/vault/`). They have no
server, no framework, no build step, and no third-party code. The vault
program enforces its own rules for every action, whatever the pages say.

- **The approval page** (`site/`, served at `<origin>/`) is what an owner uses
  day to day. It approves a trade, withdraws, exits, locks down, enrolls a new
  mint on an expandable vault, and shows a read-only overview. A trade shows
  one sentence and one button (`Buy <token> with <amount>? You get at least
  <min>.`, `Approve with Face ID`); everything else is under `Details`. Under
  the sentence, without opening `Details`, the card shows the traded token's
  full address in groups of four (with its symbol only when it is on
  `config.js` `TOKENS`, and a line when it is not), both amounts with units,
  and the worst-case price the signed amount, minimum and decimals imply (six
  significant digits, rounded against the owner; the program checks the
  signed decimals against the mints). It warns when the minimum is 1 base
  unit or less, and, for a sell under half its recorded purchase cost, says
  that cost came from the network endpoint. The page has no price feed and
  asks the owner to compare with a source they opened themselves. Every vault has
  one passkey, one payout wallet, a treasury and up to three trading sleeves. This is the page meant to be
  published once and locked.
- **The setup page** (`setup/`, served at `<origin>/setup/`) opens a vault on
  the owner's phone from the agent's link (`#do=open`, with the Phantom app),
  creates passkeys (`#do=enrol`), signs offline kind-14 wallet-opening proofs
  into `proof.json` (`#do=wallet-open`, without any wallet connection), and
  checks finalized wallet-opened vaults (`#do=check`).

Links from older vault versions (`change`, `cancel`, `cancelrecovery`, `apply`
on the approval page; `setup` and receipt-mode `confirm` on the setup page)
and `vault-settings-v1` codes are refused before anything is read or sent.

Both pages must be served on the **same origin**: a passkey is bound to its
page address (scheme, host, and port), and the passkey a setup page creates is
the one the approval page at that address uses.

Pre-release. Not audited. Automated suites run in headless Chromium with a
virtual authenticator against a local validator; iOS Safari + Face ID and
Phantom deeplinks have also been exercised in throwaway devnet test runs
(recorded in [HISTORY.md](../../docs/HISTORY.md)). Android, Firefox, and other
wallets remain untested. See [REAL_DEVICE_CHECKLIST.md](REAL_DEVICE_CHECKLIST.md).

## Files

- `site/`: `index.html`, `style.css`, `app.js` (the approval screens), `core.js`
  (what each passkey action says, from the signed bytes), `text.js` (links,
  amounts, times, text from outside), `dollars.js` (dollars to SOL and USDC, and
  reading the SOL price), `ui.js` (screen helpers, loading a
  vault, the fee key, running a passkey action), `chain.js` (RPC with
  timeouts and size limits, transactions, the fee key, the local passkey
  signature check), `config.js` (program ID, genesis pin, version, token and
  network names), `vault-client/` (an unchanged copy of
  `packages/vault-client/src`), `inapp.js` (telling a chat app's own
  browser, and the link back to the phone's browser).
- `setup/`: `index.html`, `setup.js` (start, enrolment, `#do=wallet-open`,
  and refusing older links), `open.js` (the phone flow, `#do=open`, and the
  `Restore a refund key` screen), `phantom.js` (Phantom's encrypted deeplinks),
`extension.js` (a Wallet Standard browser extension: discovery, connect, sign),
  `endpoint-store.js` (the endpoint the owner chose, shared by both pages),
  `flow-store.js` and `refund-store.js` (what the phone flow keeps in the
  browser), `vendor/` (tweetnacl 1.0.3, pinned by SHA-256 in `VENDOR.json`,
  for the deeplinks' encryption), `limits.js` (the daily limit fields of step 1), `setup-core.js` (links, enrolment codes,
  `vault-settings-v2` parsing, the phone flow's link and setup, and kind-14
  proof creation), `opened.js` (the
  `#do=check` verification screen for wallet-opened vaults), `recover-key.js`
  (the public key behind a passkey signature), `kit/` (below), plus identical
  copies of the shared files above.
- `setup/kit/`: exact copies of the kit's `receipts.js`, `check.js`,
  `reads.js`, `setup-rules.js`, `opening-rules.js` and `v1.js`, so the page and the kit apply the same
  checks. Only `client.js` there is the page's own: it points to the page's
  vault client. Change the kit's files, never the copies.
- `site.PAGE_HASHES`, `setup.PAGE_HASHES`: SHA-256 of every shipped file of
  each page.
- `scripts/page.mjs`: copies shared files, writes both hash lists, and checks
  or verifies copies.
- `tools/links.mjs` (approval-page links; the kit makes setup links) and
  `tools/pin.mjs` (pins `--program-id` and `--genesis`, then regenerates the
  copies and hash lists): for real-device tests, see
  [REAL_DEVICE_SETUP.md](REAL_DEVICE_SETUP.md).
- `canister/`: the pinned asset canister and PocketIC (`asset-canister.json`)
  and the local replica deployment (`local-replica.mjs`); see below.
- `test/unit/` (Node only), `test/phone/` (offline Chromium virtual
  authenticator test for `#do=wallet-open`, and `screens.test.mjs`, below),
  `test/e2e/` (real browser, local validator), and `test/canister/` (local
  replica).

`config.js` holds a placeholder program ID and pins it to one network
(`PINNED_GENESIS`): passkey messages are built only for an endpoint of that
network, and nothing in a link can add or change it. The placeholder pins a
genesis hash no network has, so this checkout refuses every real endpoint; the
end-to-end tests serve that line replaced by their local validator's genesis
hash (and check every other served byte against the repository). A published
page carries the real program ID and genesis hash pinned with `tools/pin.mjs`.
Changing either changes the hashes, as it should.

**Mainnet builds.** A build is for Solana mainnet only when `PINNED_GENESIS`
is mainnet's genesis hash; nothing in a link, an endpoint's answer or the
browser's storage is read for it. `tools/pin.mjs` writes a mainnet pin only
with `--allow-mainnet`, and refuses testnet:

```sh
node tools/pin.mjs --program-id <program-id> --genesis 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d --allow-mainnet
```

A mainnet build shows one fixed warning at the top of both pages, names
`mainnet-beta` to the Phantom app and `solana:mainnet` to a wallet extension,
and refuses every other network. Any other build refuses mainnet as before.
This is an unaudited prototype: mainnet means real funds, and using it there
is the owner's own decision. Covered by `test/unit/mainnet-pin.test.mjs` on
scratch copies only; no mainnet build has been opened in a browser or used
with a wallet. Never commit a mainnet pin or a real program id.

## Look

One screen at a time: the step's sentence, one button, and `Details` folded
under it, on a card on wider screens and straight on the background on a
phone. The setup page's five steps show a quiet `n of 5`; while a passkey,
the wallet or the network works, the button (or, with no button, a ring under
the sentence) turns. System fonts only, light and dark from the phone's
setting, no images. Light washes from stone to sand, with walnut ink, lapis
buttons and accents, and the welcome lines and `Details` on a tinted panel;
dark is espresso with light lapis. Every page uses the same `style.css`, including the
computer kit's own screens, which the phone flow never links to: the setup
start screen (a heading, a line, and one row per action), `#do=enrol`,
`#do=wallet-open`, the endpoint question and `#do=check`. Each has a heading,
at most one short line, its fields, and the rest under `Details`.

- Step 1 of the phone flow starts with a short welcome (three lines) above the
  step's sentence and button; it adds no tap.
- A small row at the top of the card names this page's host. On the approval
  page and the overview it says whether one of the vault's passkeys (read from
  Solana) was made on this page address, or warns that it was not, and so
  does the setup page's `#do=check`; elsewhere on the setup page it only
  names the address (`the address your agent sent`, or on the kit's screens
  `the address your kit links to`). On the kit's screens its `How you're
  protected` names that address, and `agent-vault verify-release` on the
  owner's computer as what checks the page's files (on the agent's links:
  the agent, before it sends a link). Its `How you're protected` screen
  says what the passkey and the agent check, and that the address bar is the
  owner's one check: a copy of the page can print the same row.
- A result is one short sentence on the card; every word of it (`Done —
  confirmed on Solana …`, `Not done — …`, `Unknown — …`) is under `Details`.
- `Restore a refund key` is its own screen with `Back`, offered only by a
  button on the setup start screen (also at `setup/#do=restore`). No other
  screen offers it; the approval page never links to it.
- On a phone (under 600 px wide) the content is centred vertically between
  the wordmark and the button, so it may sit at a different height from step
  to step; opening `Details` does not move it (the tap fixes its top, and
  `Details` grows downward). The step's main button (`#open-go`, `#go`,
  `#sweep`, `#inapp-go`, and on the kit's screens `#enrol-go`, then
  `#enrol-copy`, and `#endpoint-go`) is pinned at the bottom, above the home bar, and the content
  scrolls above it; it is never hidden. On a lock-down or exit screen it
  stays full width right under the typed word, so an on-screen keyboard
  never covers it; other fields have their own button beside them, and the
  wallet-opening proof (four fields) keeps Review, Sign and Copy inline
  under its fields. Waiting
  and result screens have no pinned button. Other buttons stay inline; wider
  screens, and browsers without `:has()`, keep the card and the button in
  it.

Phone-size screenshots of every owner screen, light and dark (375 by 812,
scale 3), and the kit's screens and the extension path of `#do=open` also in
a computer's window (`d-` shots, 1280 wide), on a local validator; not a
test of behaviour, and skipped without `SCREENS_DIR`:

```bash
SCREENS_DIR=<directory outside the repository> test/e2e/run.sh test/phone/screens.test.mjs
```

The `-keyboard` shots focus a field in a 375 by 420 viewport, about what an
on-screen keyboard leaves; the `seq-` shots are the first screen of steps 1,
2 and 4 and of an approval, closed and with `Details` open. With
`SCREENS_CSS=<name>[,<name>...]` as well, the shots add each
`test/phone/<name>.css` in turn, for comparing a design change the pages do
not ship (none is kept in the folder).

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

When publishing, the host should also send, where it can:
`Content-Security-Policy: frame-ancestors 'none'`,
`Cross-Origin-Opener-Policy: same-origin` (so a page that opened the approval
page cannot later navigate it), `X-Content-Type-Options: nosniff`, and
long-lived immutable caching. Nothing may rewrite the files.

## The page canister (Internet Computer)

Nothing is hosted on the Internet Computer yet. The plan is one canister
running the official asset canister Wasm, serving `site/` at `/` and `setup/`
at `/setup/`.

- **Pinned Wasm.** `canister/asset-canister.json` pins `assetstorage.wasm.gz`
  from the dfx 0.33.1 release by SHA-256. A canister running it reports that
  same SHA-256 as its module hash (installed gzipped, as released), so the
  expected module hash needs no build: download the file and hash it. This
  repository does not rebuild that Wasm from source.
- **Upload.** Each file goes up with `content_encoding` `identity` and the
  headers recommended above. The certified hash of each path is the SHA-256 of
  the file, which is the one in `site.PAGE_HASHES` and `setup.PAGE_HASHES`.
  The asset canister also certifies aliases of the HTML files (`/`, `/index`,
  `/setup`, `/setup/`, `/setup/index`) with their file's hash.
- **Locking.** The asset canister grants its installer a `Commit` permission
  of its own. Removing the controllers alone leaves that permission, and the
  former controller can still change the pages (the local test shows it). To
  lock: revoke the installer's `Commit`, then remove every controller.
  `agent-vault verify-release` checks both (see
  [packages/kit/README.md](../../packages/kit/README.md#commands)).

`canister/local-replica.mjs` does this on a local PocketIC replica, never on
the IC: it downloads PocketIC 16.1.0 and the Wasm into `canister/.cache`
(git-ignored), checks both against the pinned SHA-256, starts a replica
(an NNS and an application subnet, so certificates carry a subnet
delegation), installs, uploads, and locks. `POCKET_IC_BIN` overrides the
binary.

```bash
cd packages/kit && npm ci && cd ../../apps/approval-page
node canister/local-replica.mjs demo   # deploy, lock, run the four canister checks, stop
npm run test:canister                  # the checks' pass and fail cases on a local replica
```

The replica stops when the command ends; PocketIC also exits by itself 60 s
after its last request and 15 minutes after launch.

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
characters because the repository's leak gate flags long runs that look like
Solana addresses. After changing a shipped file, run
`node scripts/page.mjs copy` (if a shared file, client, or kit file changed),
`node scripts/page.mjs hashes`, and `node scripts/page.mjs check`; the unit
tests fail while either is out of date. The page's address, version and program
are the last row (`About this page`) of each screen's `Details`, for comparing
with these files; a copy of the page could print anything there.

## Links

Every parameter is in the fragment (after `#`), which browsers do not send to
the page's host. A link with a parameter before `#`, a repeated or unknown
parameter, or a malformed value is refused, and the value is never echoed.

Approval page (`<origin>/#…`):

| `do=` | parameters |
|---|---|
| `approve` | `vault`, `seq` (proposal number): a trade, or a move between two sleeves of the vault ("Move 10.00 USDC from Treasury to Sleeve 2? It stays in this vault."). `names` optional (below) |
| `withdraw` | `vault`, `mint`, `amount` (base units), `to` |
| `exit` | `vault`, `to` optional (only the source wallet). Refused once an exit is in effect |
| `addtoken` | `vault`, `mint`, `sleeve` optional (`1` to `3`, default `1`; the treasury never trades and has no list): adds one trade mint to that trading sleeve's expandable list. The passkey signs the mint and the sleeve. `names` optional (below) |
| `removetoken` | `vault`, `mint`, `sleeve` and `names` as for `addtoken`: takes the mint off that sleeve's expandable list. Refused while the sleeve holds the token, or an approved trade of it there is still in time; a trade of it still waiting for approval is cancelled |
| `daylimit` | `vault`, `mint` optional (which reserve asset, wrapped SOL or USDC; the owner can also pick it on the page). The new limit is typed on the page: a link that carries an amount is refused. A lower limit works at once; a higher one asks for the word RAISE and starts 24 hours later; a raise that waits is shown with a button that cancels it |
| `lockdown` | `vault` |
| `overview` | `vault` (used to sweep after an exit). `names` optional (below) |

`names` carries the owner's own names for sleeves, by number
(`names=0:Home base,1:Meme,3:Blue chip`). They are labels only: the page
shows the default first and the name after it in quotes (`Sleeve 1
("Meme")`), says "Names in quotes come from the link and are not checked. You
sign the sleeve number.", and leaves them out of the full signed sentence
under `Details`. A name is 1 to 24 letters, digits, spaces, `-` or `_`; the
page refuses a link with a longer or other name, one that starts with
"Treasury" or "Sleeve", or the same name twice.

Every approval-page link may also carry `rpc` and `fee`. `rpc` is required
only when the page pins no endpoint (`PAGE_RPC` is `null`). A page that pins
one uses it and ignores the link's, unless the owner chose another on the
page: under `Details` (on every screen a link opens, including an error), in
the start screen's endpoint field, or under `Details` of the phone setup. That choice is kept at this page
address (`agent-vault:rpc` in `localStorage`) until the owner taps `Use this
page's own endpoint`; nothing in a link can set it. On a page that pins none,
`Details` replaces the link's `rpc`.

`change`, `cancel`, `cancelrecovery`, and `apply` were links for older vaults
and are refused.

Setup page (`<origin>/setup/#…`):

| `do=` | parameters |
|---|---|
| `open` | `agent`, `salt` (the agent's invitation id, 32 bytes base64url), `amount` (lamports), `mints` (comma list, may be empty), `mode` (`fixed` or `expandable`; a link cannot ask for no token list, which only the owner can tick under Details in step 1, and the page then says above every step until the vault is open what is given up), all required, then optional `name` and `sleeves` (the trading sleeves after the treasury, one to three of `sol` or `usdc`, comma-separated; default one `sol`; the first takes `mints` and `mode`, the others open with an empty expandable list): the phone flow (below). No endpoint and no limits: the owner chooses the daily limit and its maximum in step 1 |
| `enrol` | none: creates a passkey bound to this page address and shows its enrolment code |
| `wallet-open` | `setup`, `wallet`, `amount` all optional: validates a `vault-settings-v2.<programId>.<base64url>` code, funding wallet address, and funding amount offline (no wallet connection, no RPC call), signs the kind-14 passkey assertion, and outputs `proof.json` for `agent-vault check-opening --proof` |
| `restore` | none: the `Restore a refund key` screen, the same as the setup start screen's button |
| `check` | `setup` (setup bytes, base64url) and `openSig` (finalized `wallet_open` signature), `rpc` and `fee` optional: independently verifies the finalized vault account and tag-29 opening transaction on Solana, with no passkey. Sends nothing and does not use `fee`, but passes it on in its links |

`setup` and `confirm` were links for older vault versions and are refused.

**Who pays the network fee.** On the phone that opened the vault (`#do=open`),
the approval page pays with the vault's refund key that the phone keeps
(`agent-vault:refund:<vault>`): the `approve` instruction and the other
passkey actions need no particular signer. The key only signs the
transaction in the page; it is never sent anywhere else. If it holds less
than its rent minimum plus the fee, the page says so in one sentence and asks
for a fee key under `Details`. Without a kept key (another browser or phone,
cleared site data, a vault set up with the kit), the page uses the link's
`fee`; else the button stays off and one sentence says "This browser doesn't
have this vault's key. Open the link in the browser you set the vault up
in." (each browser keeps its own storage: a link opened from another app may
land in the phone's default browser). On iOS a link to the same address
follows it: `Open in Safari` (`x-safari-https:`) from any other browser,
or a quiet `Open in Chrome` (`googlechromes:`) from Safari. Pasting a fee
key under `Details` stays as the advanced fallback. `fee` is a throwaway Solana key
(64 bytes, base58) holding a few cents. It only pays fees (and, when needed,
token-account rent): it cannot approve, move, or withdraw anything. The
approval page's start screen lets the owner type their own endpoint (filled
with the page's own, if it pins one) and vault address to see the vault,
exit, or lock down when the desk is gone.

**Never give a vault's refund key to a page as a fee key.** If it is pasted or
is in a link of the approval page, the page refuses it before signing or
sending anything. Only the setup page's phone flow gives the pages the key:
it makes the key and keeps it in the browser, and its `Restore a refund key`
screen takes a saved copy back. The only
wallet any page talks to is the one that pays in the phone flow: the Phantom
app through its deeplinks, or a Wallet Standard browser extension, asked only
to connect and to sign. No page reads an injected provider (`window.solana`,
`window.phantom`).

`agent-vault links` (see `packages/kit/README.md`) prints `#do=enrol`,
`#do=wallet-open`, and—once verified—`#do=check` links. Links never carry an
RPC URL or program ID, and the page refuses links containing `program` or
`helper`. The page uses its pinned endpoint, or asks the owner for one (use a
different RPC than the kit's so one endpoint cannot mislead both).

## Amounts in dollars

The setup page (step 1) and `#do=daylimit` take the daily limit in US dollars.
The page converts it to an exact amount of SOL or USDC, shows that amount, and
the passkey signs only that. A SOL amount is cut down to 0.0001 SOL, so the
limit is never above the dollars typed. One USDC counts as one dollar.

The SOL price comes from Pyth's public SOL/USD account
(`7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`), read through the network
endpoint the page uses (pinned, typed by the owner, or, on an approval page that pins none, from the link), on mainnet and devnet. If it is missing, more than ten minutes old, or less precise
than 2%, the field stays empty and the owner types the price. The owner can always change it. A price is
used for ten minutes and never saved, so reopening an unfinished setup starts without one. A dishonest endpoint can give
a wrong price, and the setup's maximum is permanent, so both pages ask the owner to compare the price with another source. The vault keeps the SOL
amount, so its dollar value moves with SOL's price until the limit is set again.

## Releases must pin an endpoint

A release must set `PAGE_RPC` (`tools/pin.mjs ... --page-rpc <https URL>`) to
an endpoint its publisher trusts. The page reads the vault's state and the SOL
price from it, and not from an endpoint in the link.
`scripts/release-manifest.mjs` refuses to make a release manifest for pages
that pin none.

## Phone setup (`#do=open`)

The agent's plugin sends the owner one link. On the phone the page shows one
sentence and one button per step, with every value under `Details`:

```
Open a vault for agent Dg…xLJk with 0.1 SOL        [Create passkey]
Passkey ready. Now connect the wallet that pays.   [Connect Phantom]
Wallet 25…p43B. Sign to open the vault.            [Confirm with Face ID]
Approve the transaction in Phantom.                [Open Phantom]
Vault open. You can go back to the chat.
```

A link tapped in a chat app often opens in the app's own browser, where
passkeys do not work. Both pages, on every link, first look for one: a phone
browser with no WebAuthn at all (`PublicKeyCredential` missing, as in
Telegram's iOS browser), Telegram's injected proxy (`TelegramWebviewProxy`),
or the user-agent markers of Telegram, Facebook, Instagram, LINE, WeChat,
Snapchat, LinkedIn, X, Discord and Android's WebView (`; wv)`). If so,
nothing of the flow renders. On iOS the page tries once to reopen the same
address, fragment included, in Safari (`x-safari-https://…`, iOS 17 and
later), and 1.5 s later, if it is still there, shows `Open in your browser`.
On Android it shows that screen first, then tries once with an
`intent://…#Intent;scheme=https;S.browser_fallback_url=…;end` link with no
package (the default browser), as a new history entry: if the app's browser
shows an error page for it, Back returns to the screen, whose button tries
again, and the page does not try by itself a second time (the tab's name
holds the time of the attempt for ten minutes). The screen names the
app when known and has `Copy link`, the app's own menu, and on iOS (in
Telegram or an unnamed app) Telegram's setting for good: Telegram → Settings
→ Data and Storage → Open Links In → Safari. It also appears instead of an
error if a passkey call finds no WebAuthn (on a computer it says "this
browser"). Safari's in-app view and Chrome Custom Tabs, where passkeys work,
are not flagged. This is best effort, with known limits:

- An app may refuse both links, and no web API promises either.
- The guard against repeating the attempt lives in the tab's name, so a
  new tab that is itself flagged (for example a page served over plain
  `http://` from a LAN address, where browsers hide WebAuthn) tries once more.
- Phantom opens its return address in the phone's default browser. On iOS the
  page wraps that address in the scheme of the browser it runs in, so the
  owner comes back to the same one: `x-safari-https:` (Safari),
  `googlechromes:` (Chrome), `microsoft-edge-https:` (Edge). Other iOS
  browsers (Firefox and the rest) still come back to the default browser,
  and Brave, which says it is Safari, is sent to Safari. There, and on
  Android, a return to another browser shows "Open the agent's link again in
  the browser you started in."
- If Safari is in Private Browsing, a link opened from a chat app lands in a
  private tab, whose storage is separate, so the setup cannot continue there:
  use a normal tab.

The page builds the setup itself: the link's agent, mints, mode and salt, the
new passkey, a new refund key (WebCrypto Ed25519), the daily limits the owner
chose in step 1 ([in dollars](#amounts-in-dollars)), and the release default for the agent fee. Before the passkey signs, it checks that the wallet
holds the amount plus the network fee (`Your wallet needs <x> SOL more.`).
After the passkey's kind-14 proof it builds the opening as one v1 transaction
and checks it as `agent-vault check-opening` does; Phantom is asked only to
sign it, the page refuses a signed transaction that differs from the checked
one by a single byte (`Phantom changed the transaction, so nothing was
sent.`), and sends it itself. A proof that expired while the owner was in
Phantom is not sent: the page asks for Face ID again. Phantom's error replies
are shown as a fixed sentence and Phantom's code only.

Phantom answers by opening `<origin>/setup/?flow=<id>`, on a phone in a new
tab, which resumes the flow (`You can close the other tab.`). A browser that
does not hold the flow says `Open the agent's link again in the browser you
started in.` and builds nothing. Opening the link again after the vault is
open says `This vault is already open.`

**A browser wallet extension.** When a Wallet Standard wallet that has
`solana:signTransaction` and the release network's chain (`solana:devnet`
for devnet; `solana:mainnet` only in a build pinned for mainnet;
`solana:localnet` for a network the page does not name; never testnet) is registered in the page, as in a desktop browser with the Phantom extension,
step 2 reads `Connect wallet` and connects to it in the same tab
(`standard:connect`, `setup/extension.js`). After Face ID the page asks it
at once to sign the same v1 transaction (`solana:signTransaction`); step 4
reads `Approve the transaction in your wallet.` with no button, as the
extension prompts by itself. The signed transaction is checked as on the
deeplink path (`The wallet changed the transaction, so nothing was sent.`)
and sent by the page. `Start over` is hidden while the wallet is asked, and
nothing is sent if the flow was started over meanwhile. A refusal, a rejection (`The wallet did not sign, so
nothing was sent.`) or an expired proof sends nothing and asks for Face ID
again. Without such a wallet, the page uses Phantom's deeplinks as above.

**The endpoint.** `PAGE_RPC` in `config.js` is the endpoint a release pins for
its network, so the agent's link cannot choose it; `null` (this checkout) asks
the owner for one. The owner may replace it under `Details`. Pin it with
`tools/pin.mjs ... --page-rpc <https URL>`: the URL is published with the
pages, so a query string or user name is refused. `#do=check` reads through the
pinned endpoint too, or the one the owner put in its place. With `PAGE_RPC` left `null`,
the approve, overview, exit, withdraw and lockdown links each need `&rpc=<URL>`
or the page stops with `The link is missing "rpc".`

**The fee key on the way out.** The exit, "Send everything", withdraw and
lockdown screens need a key that pays the network fee. A vault opened from the
phone uses the refund key that browser keeps. A vault opened with the kit on a
computer has none in any browser: under `Details`, paste a separate Solana key
that holds a little SOL. The vault's own refund key is refused there.

**What is kept on the phone,** in the page origin's `localStorage`, at this
page address only: while the flow runs, its state (`agent-vault:flow:<id>`)
and Phantom's session and the page's encryption key for it
(`agent-vault:phantom:<id>`), both removed when the vault is open or the owner
taps `Start over`. `Start over` first reads what is kept now: in a tab left
behind (Phantom answers in a new tab), it removes nothing once another tab has
sent the opening (`This vault is being opened in another tab, so this setup
cannot be started over. You can close this tab.`) or opened the vault (it
then says the vault is open); per link, its flow id or, once open, the vault's address
and opening (`agent-vault:link:<salt>`); and the vault's refund key
(`agent-vault:refund:<vault>`, first under the setup hash until the opening
lands; a key already kept for the vault is never replaced, and a vault that
opened while this browser lost its key ends with `Vault open, but this
browser no longer has its refund key.`). The finished screen shows the program's
address under `Details` and asks the owner to save it: `agent-vault recover` needs it.
The refund key can only close the vault and pay the source wallet.
`Save a copy of the refund key` under `Details` shows it once; the `Restore
refund key` box at the bottom of every setup page takes a copy back, only if
a vault of this page's program records its address as its refund key (read
with `getProgramAccounts`, then each match again with `getMultipleAccounts`),
and never in place of a different key already kept for that vault. It reads
through the endpoint the owner types in the box, or else the phone flow's
endpoint or `PAGE_RPC`; never an endpoint from a link.
Clearing the site's data loses what the phone keeps; the passkey and the
source wallet can still close the vault.

## Wallet opening and verification screens

- **Enrolment (`#do=enrol`):** creates a discoverable passkey bound to this
  exact origin and prints `vault-passkey:...`. Copy that code to `agent-vault
  setup` and keep it for `agent-vault check-opening --passkey-code`.
- **Signing the opening proof (`#do=wallet-open`):** works completely offline
  with zero network requests. Paste (or pre-fill via fragment) the
  `vault-settings-v2` code, the funding wallet's public address, and the
  funding amount (in SOL or lamports, at least 0.06 SOL). The page validates
  the setup against the pinned program and the network guard (testnet never;
  mainnet only in a build pinned for mainnet), displays
  the full agent key, refund key, daily limits, token list, and funding wallet
  warning, and asks the passkey to sign the kind-14 challenge. The passkey
  signs the setup and the funding wallet; the amount is shown for review but
  is signed only by the funding wallet. The proof is valid for 10 minutes; a
  review with less than 2 minutes left is not signed, and editing any input
  clears the review and any proof shown. The page checks that the passkey's
  client data carries this challenge and origin, recovers the public key from
  the signature, verifies it matches the setup's committed passkey slot, and
  outputs `proof.json` for `agent-vault check-opening --proof`.
  `vault-settings-v1` codes and wrong-passkey assertions are rejected.
- **Checking an opened vault (`#do=check`):** verifies the setup bytes and
  origin locally, then reads the finalized vault account and finalized tag-29
  transaction (`openSig`) via the owner's RPC using the exact same `checkVault`
  logic as the kit (accepting `ComputeBudget`, `Lighthouse`, and `SPL Memo v2`
  siblings).

| Result | What `#do=check` shows |
|---|---|
| `waiting` or `stop` | Shows every reason in full |
| `confirmed` | Shows the full verified funding/source wallet, limits, tokens, refund key public address, and how to view the refund key via `agent-vault refund-key` |
| `confirmed` and closed | Shows that the vault is closed for good and names the full source wallet receiving proceeds |

**The refund key.** For a vault set up with the kit, pages show only its
public address: run `agent-vault refund-key` on your computer and keep it off
the agent's computer. For a vault opened on the phone, the phone keeps it
(above).

**Closing.** The passkey (`exit`), the refund key (`agent-vault close`), or
the source wallet can close an open vault at once and for good, paying only
the source wallet. Once closed, the pages show the full source address and
offer no passkey approvals. The overview's "Send everything" button sweeps
what every sleeve holds (leaving any plain SOL still at the deposit
address; `agent-vault close` sweeps both).

## What the pages can and cannot be trusted for

The program, not the page, decides what happens. An honest copy derives every
sentence from the bytes the passkey signs or from values read from Solana that
the signature covers; unsigned values (token names from the page's list,
balances, upgrade lock state) are marked with a dotted underline or listed
under "Read from Solana now (not part of what you sign)". External text is
shown only in a labelled box with unusual characters escaped. Every action
except a trade approval has its own banner, a one-sentence consequence, and a
typed confirmation word before the passkey button activates. A trade's one
sentence names the token by its listed name or shortened address, and says
`Buy` or `Sell` from the sleeve's reserve read from Solana; the full signed
sentence is the first line under `Details`.

**What a dishonest approval page can do.** It can get the owner to sign one
action other than the one shown. If that action is a buy, the cost is up to
what is left of the daily limit; if a sale, up to what the position is worth. It can
also raise the daily limit, after 24 hours and up to the maximum, and it can show a wrong SOL price. A withdrawal or exit can pay only the source wallet. A lock
down or exit is permanent. An expandable vault permits a signed mint
enrollment; the program fixes the passkey and payout wallet in both modes.
On a phone that keeps the vault's refund key, it can also read that key and
close the vault, which pays only the source wallet.

**What a dishonest setup page can do.** It can mislead the owner during
`#do=wallet-open` (the owner's independent `agent-vault check-opening`
re-verifies the proof, enrollment code, settings, and funding wallet before
the wallet signs), show a false status on `#do=check`, or ask for the refund
key. In the phone flow it builds the transaction Phantom signs and holds the
refund key, so a dishonest setup page could open a vault with other settings
than it shows, or keep a copy of the refund key; the program still pays only
the source wallet. Give a refund key only to the `Restore a refund key` screen of the
release's own page address.

A network endpoint that lies can make an honest page show unsigned values
wrongly, or fabricate `#do=check` history. Use a second RPC when verifying.

## Tests

```bash
cd apps/approval-page
node scripts/page.mjs check        # copies and PAGE_HASHES up to date
npm test                           # unit tests: Node only, a few seconds
npm run test:phone                 # Chromium, virtual passkey, offline #do=wallet-open test
test/e2e/run.sh                    # full end-to-end suite (local validator + Chromium)
test/e2e/run.sh test/e2e/wallet-open.test.mjs  # one file: wallet-open + #do=check
test/e2e/run.sh test/e2e/demo.test.mjs         # local demo: setup to practice swap
AGAVE_BIN=DIR test/e2e/run.sh test/e2e/open-phone.test.mjs  # the phone flow, with a fake Phantom app
AGAVE_BIN=DIR test/e2e/run.sh test/e2e/open-extension.test.mjs  # the same, with a fake browser wallet extension
```

`run.sh` requires the Solana tools and Rust on `PATH` (see
`programs/vault/README.md`; `open-phone.test.mjs` and `open-extension.test.mjs` send a v1 transaction, so
its validator must be Agave 4.5 or later, and `AGAVE_BIN` names that
validator's bin directory when it is not first on `PATH`) and installs Playwright and its headless Chromium
inside this directory (git-ignored). It starts its own `solana-test-validator`
with `programs/vault/target/deploy/vault.so` at the page's program ID, serves
both pages on `http://localhost:47811` and `:47812`, launches a fresh headless
browser with a temporary profile, DevTools virtual authenticator, and a
non-UTC time zone, and checks that no network request starts between a passkey
tap and the WebAuthn call. `E2E_SCREENSHOTS=<dir>`, `LINKS_SHOTS=<dir>`, and
`STATES_SHOTS=<dir>` save phone-width screenshots.

`demo.test.mjs` is what `agent-vault demo` runs: virtual passkey enrolment,
`wallet_open` setup, and a practice swap where the agent supplies the output
tokens itself (no exchange is involved). `open-phone.test.mjs` answers
Phantom's deeplinks with a fake Phantom app; `open-extension.test.mjs`
injects a fake Wallet Standard wallet before the page loads. The automated
suites do not test real phones, real wallet apps/extensions, devnet, or public
endpoints (see [HISTORY.md](../../docs/HISTORY.md) for the recorded manual
throwaway devnet runs with iOS Safari and Phantom).

`npm run test:canister` runs the canister checks against a local PocketIC
replica (see above).

CI runs `page.mjs check` and `npm test` (unit tests only).
