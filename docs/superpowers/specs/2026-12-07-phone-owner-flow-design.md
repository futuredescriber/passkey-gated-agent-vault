# Phone owner flow: design

Status: approved by the owner on 2026-12-07; amended the same day after
the spike (see "Spike results"): the opening is a v1 transaction with no
lookup table. Nothing here is built.

## Why

The first devnet run (see `docs/STATUS.md`, "First devnet run") worked end
to end, but the owner found the owner side far too long: about 15 actions
across the setup page, the command-line kit and the chat, with codes and a
`proof.json` copied between them, a fee key pasted on every approval, and
pages full of text. The owner wants the fewest steps the design allows.

The owner's real setting: **on a phone, chatting with their agent, holding
SOL in the Phantom app.** The agent sends a link in the chat; everything
the owner does starts from that link.

## Goals

- Setup from one chat link, on a phone, with no computer and no copying:
  1. tap the agent's link (opens in the phone's browser);
  2. create a passkey (Face ID or equivalent);
  3. connect Phantom (Phantom opens, tap Connect, back to the page);
  4. confirm the opening (Face ID: the kind-14 proof);
  5. approve in Phantom (Phantom opens, tap Approve, back to the page:
     "Vault open").
  Steps 2 and 4 cannot merge: the proof must cover the new passkey (through
  the setup hash) and the wallet address.
- Each trade from one chat link: tap the link, read one sentence, Face ID,
  done. No fee key.
- Pages show one sentence and one button per step; every detail (addresses,
  caps, hashes, program warnings) is still on the page, folded under
  "Details".
- The agent learns that the vault is open without the owner sending
  anything back.

## Non-goals

- Lookup tables for the phone opening. Phantom's social-login (embedded)
  accounts cannot sign them (see "Spike results"); the v1 format makes them
  unnecessary. The kit's table path for computer users stays as it is.
- Other wallets. The design should not block Solflare or Backpack, but they
  are not built or tested here.
- Desktop browser extensions as an owner path. The kit's `sign-opening`
  stays as it is. (The setup page does learn to ask a Wallet Standard
  extension to sign the same v1 opening, for the Chrome rehearsal below; it
  is a test path, not a supported owner path.)
- Program changes. None are needed for this design.
- Mainnet. Devnet and local networks only, as everywhere in this repository.

## Anti-goals (would make it a failure even if it works)

- The owner signs something the page did not show them in plain words.
- The refund key, agent key or anything that can move money to another
  wallet ends up on the agent's computer.
- A step the owner must perform that the agent could do instead.
- An approval or opening proof that works on a page address other than the
  release's own (the passkey stays bound to the page origin, as today).

## Constraints

- The passkey is bound to the release's page origin (`https://`), so the
  pages must be served over HTTPS at that origin. `http://localhost` does
  not reach a phone. **Hosting a page publicly (an IC canister or any other
  host) needs the owner's approval** (AGENTS.md).
- The pages stay static: no server of ours, no analytics, strict CSP. Any
  new dependency (for Phantom's encrypted deeplinks) is pinned and copied
  like the existing shared code, and covered by `PAGE_HASHES`.
- The page now does on the phone what the kit's `check-opening` did on a
  computer: it builds and checks the exact opening before Phantom signs.
  The independent "check from a computer" stays available through the kit
  and `#do=check`, but is optional.
- Opening size: about 1,230 bytes with no starter mint and 33 more per
  mint, with a 50-character origin (measured with today's encoder, in the v0
  format with Phantom's two added ComputeBudget instructions; v1 is a few
  bytes smaller). That is over the 1,232-byte limit of legacy and v0
  transactions with one mint or more, and far under v1's 4,096 with all 8.

## Hosting (owner's decision)

For now the pages stay on the owner's computer and the phone reaches them
over the owner's existing private Tailscale network. Passkeys need HTTPS, so
the local page server is put behind Tailscale's HTTPS serving at the
machine's tailnet name (`https://<machine>.<tailnet>.ts.net`), which needs
HTTPS certificates enabled for the tailnet. That address is the release
origin for test runs. It contains a hostname, so it and every release pinned
to it stay out of the repository (throwaway pins only). No public hosting.
A public origin (the IC canister) is a later, separate decision.

## Spike results (2026-12-07, owner's iPhone, Safari, Phantom app)

A throwaway page at the tailnet HTTPS origin, devnet:

- Passkey create and sign on the tailnet origin: works.
- Phantom deeplink round trip: works. Phantom returns to the same browser
  but in a **new tab**; the page's origin storage is intact there. The flow
  state must live in `localStorage` (not `sessionStorage`), and the page
  should say the old tab can be closed.
- The owner's Phantom is a social-login (embedded) wallet, and every
  account in it, including new ones, is embedded. Its signing goes through
  Phantom's server, which refuses any transaction that uses a lookup table
  (`-32603 Unexpected error`; reported publicly as phantom/docs issue 540,
  open). Legacy and v0 without a table sign. Importing a recovery phrase in
  that app did not add an account.
- **v1 transactions** (SIMD-0385; no lookup tables, up to 4,096 bytes;
  active on devnet and mainnet) sign through the deeplink: a 228-byte and a
  1,464-byte v1 transfer both landed. Phantom returned them **byte for byte
  unchanged** (no fee instructions or config added), where it adds two
  ComputeBudget instructions to legacy and v0 transactions.
- The local `solana-test-validator` 4.4.2 has the SIMD-0385 feature active
  but its RPC refuses v1 transactions; devnet runs 4.5.0-rc.1.

## Approaches considered

How the page reaches Phantom on a phone:

- **A. Phantom's deeplink protocol from the phone's browser (chosen).** The
  page stays in Safari or Chrome, where passkeys work, and switches to
  Phantom and back for Connect and for signing. Documented by Phantom,
  and signs v1 transactions (see "Spike results"). Costs
  two app switches and new code (encrypted deeplink sessions); test one
  round trip on a real phone first.
- **B. Open the page inside Phantom's in-app browser.** No app switching
  and the existing Wallet Standard code works, but passkeys most likely do
  not work in that browser. Not chosen.
- **C. Hand off to a desktop.** Brings the computer back. Not chosen.

The owner picked A, with the parts below.

## The design

### Setup link (agent → owner)

The agent's plugin makes the setup link. It carries only public values:
the agent's public key, the suggested amount, the starter mint list, the token-list mode, and an
**invitation id that becomes the setup's 32-byte salt** (builder's call,
below). The link carries no RPC for the opening. The page treats every value as a suggestion it shows plainly:
caps or an agent fee above the release defaults are refused or shown as a
warning before anything is signed (the kit's current rule).

### RPC (builder's call)

The page reads and submits through an RPC pinned in the release's page
config for its network, not one from the agent's link, so the agent does
not choose the endpoint the owner's checks read from. The owner can replace
it under Details. The independent "check from a computer" (kit, `#do=check`)
keeps using an endpoint of the owner's choosing.

### Opening transaction format (amended after the spike)

The phone opening is one **v1 transaction** (SIMD-0385) with no lookup
table: the funding wallet as fee payer and only signer, the secp256r1
proof, then `wallet_open`, with every account in the transaction. Its
config sets a compute-unit limit and a loaded-accounts data size and no
priority fee. The program needs no change: it reads the proof through the
instructions sysvar, which works the same for v1. The agent makes no table.

### Setup page (owner, on the phone)

One page, five steps, each one sentence and one button:

```
Open a vault for agent Dg…xLJk with 0.1 SOL        [Create passkey]
Passkey ready. Now connect the wallet that pays.   [Connect Phantom]
Wallet 25…p43B. Sign to open the vault.            [Confirm with Face ID]
Approve the transaction in Phantom.                [Open Phantom]
Vault open. You can go back to the chat.
                                         ▸ Details (every value, as today)
```

- The page builds the settings itself (the kit's `setup` logic, shared as
  code like the other copied files): agent key, the new passkey, a fresh
  salt and a fresh **refund key**, caps and mints from the link.
- **The refund key lives on the phone,** in the page's local storage at the
  release origin. It can only close the vault to the source wallet (the
  program already enforces this), and it pays approval fees (below). If the
  phone's site data is cleared, the owner still has the passkey exit and
  closing with the source wallet. The page offers an optional "save a copy"
  under Details, never as a step.
- Before Phantom signs, the page runs the checks `check-opening` runs today
  (decode every instruction and account, amounts, fee ceiling) and shows the
  result as one line, details folded.
- Phantom is asked to **sign** (deeplink `signTransaction`), and the page
  submits through the page RPC. This lets the page check the signed
  transaction against what it checked: the signed message must equal the
  checked message byte for byte, and the signature must verify. (Phantom
  changed nothing in the spike's v1 transactions; if it ever does, the page
  refuses and says so. Fixes the devnet finding that the fee paid was not
  the fee checked.)
- Deeplink state (the page's encryption key pair, the Phantom session,
  where the flow is) survives the app switches in the origin's storage,
  keyed by a random id carried in the redirect link, and is deleted when
  setup ends.

### Agent learns the vault is open

The opening sends the agent its starting fee, so the opening transaction
names the agent's key. The plugin looks at the agent's own address for a
finalized `wallet_open`, reads the settings from it, and runs the existing
read-back (`checkVault` and the receipt check). The owner sends nothing
back.

- **Matching (builder's call).** Anyone can open a vault that names the
  agent's key. The plugin accepts a found vault only if its salt equals an
  invitation id it issued and has not used, and its caps, mints and agent
  fee equal that invitation's. Issued invitations are stored in the
  plugin's data folder (public values only) and expire after 24 hours.
  Other vaults naming the agent are ignored.
- **When it looks (builder's call).** After sending a setup link the agent
  schedules a Hermes cron job that checks every minute for 30 minutes (a
  check, never a wait, so it is allowed in unattended runs) and messages the
  owner "Your vault is open" when it finds it. It also checks whenever a
  vault tool is called. If the job expires, the next owner message finds it.
- **Refund-key top-up (builder's call).** Once per matched invitation the
  agent sends a fixed small amount (0.005 SOL on devnet, a setting) to the
  vault's refund key. It refills only when that key holds less than the cost
  of a few approvals, at most once a day per vault. A vault that did not
  come from its own invitation gets nothing, so strangers cannot drain the
  agent.

### Trade approvals (owner, on the phone)

The agent's approval link opens one screen:

```
Buy test token with 0.001 SOL? You get at least 0.001.   [Approve with Face ID]
                                                          ▸ Details
```

The page pays the network fee with the refund key from local storage (the
`approve` instruction needs no particular signer). If that key is missing
(another phone, cleared data), the page falls back to today's pasted fee
key, folded under Details.

**Refund key on the page (builder's call).** The stored key pays fees for
every passkey action on that phone (approve, withdraw, exit, lock down, add
token). Pasting the refund key into the fee-key box stays refused, as today;
a saved copy can be restored only through the setup page's separate
"Restore a refund key" screen, which checks it against the vault's recorded
refund key. **Owner's decision (2026-12-08):** that screen is offered only by a
quiet button on the setup page's start screen (with Back); no other screen
shows it, and the approval page never links to it, even when this phone keeps
no refund key (there the pasted fee key under Details stays the fallback).
The kit path is unchanged. README, ARCHITECTURE and
SECURITY wording that says "never give the refund key to any page" is
rewritten for the phone path.

### What changes where

- `apps/approval-page`: new phone setup flow (replaces the owner's use of
  `#do=enrol` and `#do=wallet-open`; those stay for the kit path), Phantom
  deeplink module, refund key storage, approval page without the fee-key
  step, folded details. Page hashes and copies updated.
- `packages/kit`: settings building and opening checks reused by the page
  (moved into the shared copied files where needed). The kit's own commands
  keep working.
- `integrations/hermes/agent-vault`: setup-link tool,
  "find my vault" by watching the agent address, refund-key top-up,
  approval links unchanged in shape. Fix the wallet-open link bug found on
  devnet (`setup=` must carry only the base64url part).
- Docs: ARCHITECTURE ("What is built") and STATUS when built.

## Where it is built (builder's call)

On a feature branch from `main` in a worktree under `.worktrees/`. Devnet
deployments and release pins used for testing stay throwaway (a local test
branch, as for the first devnet run) and are not committed to `main`.

## Order of work

1. **Spike (throwaway):** one Phantom deeplink round trip (connect, then
   sign a devnet transfer) from a phone browser to a page at the tailnet
   HTTPS origin, and a passkey on that origin. Answers: does Phantom's redirect
   return to the same browser tab; does storage survive; does a lookup
   table transaction sign. **If any
   answer is no, work stops and the findings go back to the owner** with
   the options (for example `signAndSendTransaction`, approach B, or the
   table-free opening) before anything else is built.
2. Setup-link tool in the plugin; opening built as a v1 transaction.
3. Phone setup page.
4. Agent finds the vault and tops up the refund key.
5. Approval page with the refund key as fee payer.
6. **Chrome rehearsal (owner's decision, 2026-12-07):** a hands-free devnet
   run in the agent computer's Chrome before the phone run: the page on
   `http://localhost`, a CDP virtual authenticator in place of the owner's
   passkey, and the Phantom extension with "Auto-Confirm on localhost" on.
   It covers the plugin, the v1 opening, the finder, the top-up and
   approvals; it does not cover Phantom's app deeplinks, Safari or real
   Face ID, which only the phone run does.
7. Devnet run on the owner's phone; STATUS.
8. **Clean-up pass (owner's decision, 2026-12-07):** five taps are fine;
   each screen must be clean and obvious. After the Chrome rehearsal and
   the phone run, redesign every owner screen from what the runs showed,
   show the owner, apply their changes, and re-run on the phone.

## Later (not in this design)

- Packing the opening smaller (the passkey record, agent key and
  wrapped-SOL mint are sent twice, about 130 bytes), should a wallet ever
  need a legacy or v0 opening without a table. A program change.
- Solflare and Backpack mobile, Android-specific checks, a real router.

## Left to the builder

- Exact deeplink library choice (x25519 and XSalsa20-Poly1305 are needed);
  prefer the `@noble` family already pinned in the kit.
- Copy, layout and styling within "one sentence, one button, details
  folded".
- Test structure, following each folder's existing tests.
