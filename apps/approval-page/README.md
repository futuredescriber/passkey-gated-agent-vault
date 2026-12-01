# Approval page and setup page

Two static pages for the vault program (`programs/vault/`). They have no
server, no framework, no build step and no third-party code. The vault
program checks everything again on-chain: the pages are only a screen and a
messenger.

- **The approval page** (`site/`, served at `<origin>/`) is what an owner uses
  day to day. It approves a trade or a move between sleeves, withdraws, exits
  (and switches an exit's destination), locks down, starts or cancels a
  settings change, cancels a recovery exit, and shows a read-only overview.
  This is the page meant to be published once and locked.
- **The setup page** (`setup/`, served at `<origin>/setup/`) creates
  passkeys, writes a new vault's draft, and lets each starting passkey
  activate it on its own page. It ends with "Before you deposit".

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
- `setup/`: `index.html`, `setup.js`, `setup-core.js` (configuration, enrolment
  codes, activation status), plus identical copies of the shared files above.
- `site.PAGE_HASHES`, `setup.PAGE_HASHES`: SHA-256 of every shipped file of each page.
- `scripts/page.mjs`: writes and checks the hash lists and the copies.
- `tools/links.mjs` (setup and approval links from enrolment codes and a
  configuration file) and `tools/pin.mjs` (pin a deployment, then regenerate
  the copies and hash lists): for real-device tests, see `REAL_DEVICE_SETUP.md`.
- `test/unit/` (Node only) and `test/e2e/` (real browser, local validator).

`config.js` holds a test placeholder program id and pins it to one network
(`PINNED_GENESIS`): passkey messages are built only for an endpoint of that
network, and nothing in a link can add or change it. The placeholder pins a
genesis hash no network has, so this build refuses every real endpoint; the
end-to-end tests serve that one line replaced by their local validator's
genesis hash (and check every other served byte against the repository). A
published page carries the real program id and its network; changing either
changes the hashes, as it should.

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
| `setup` | `rpc`, `cfg` (the starting configuration, base64url), `fee` optional, `more` (every starting passkey's 162-byte details, base64url; shown only where they match the configuration's hashes) |

`fee` is a throwaway Solana key (64 bytes, base58) holding a few cents. It
only pays fees (and, when needed, the rent of a token account or of a new
vault): it cannot approve, move or withdraw anything. Anyone who sees the
link can at most spend its balance. Without `fee`, the page asks the owner to
paste a key. The approval page's start screen lets the owner type their own
endpoint and vault address, to see the vault, exit or lock down when the
desk is gone.

## The setup procedure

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
as built):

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
> visible only as a public key the owner must recognise. See "The setup
> procedure".

A network endpoint that lies can make an honest page show unsigned values
wrongly. It cannot change what the program accepts: a lie about a signed value
(a minimum, a withdrawal's decimals, the current caps in a change, whether an
exit is in effect) makes the action fail on-chain.

## Tests

```bash
cd apps/approval-page
npm test                 # unit tests: Node only, about a second
test/e2e/run.sh          # end to end: about four minutes
test/e2e/run.sh test/e2e/review.test.mjs   # one file
```

`run.sh` needs the Solana CLI (see `programs/vault/README.md`) and installs
Playwright and its headless Chromium inside this directory (git-ignored). It
starts its own `solana-test-validator` with the program at the page's program
id, serves both pages on `http://localhost:47811` and `:47812`, launches a
fresh headless browser with its own temporary profile, the DevTools virtual
authenticator and a non-UTC time zone, and never touches a browser already
running on the machine. Every passkey tap in the tests also checks that no
request starts between the tap and the WebAuthn call. `E2E_SCREENSHOTS=<dir>`
and `REVIEW_SHOTS=<dir>` save phone-width screenshots. CI runs the unit
tests only; installing the Solana toolchain and building the program there
would take several minutes.
