# Phone owner flow: design

Status: approved by the owner on 2026-12-07. Nothing here is built.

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

- Phantom **embedded** (server-held key, social login) accounts. Their
  signing service refuses lookup-table transactions. Supporting them means a
  table-free opening (see "Later"). This design assumes a Phantom account
  with a local key (recovery phrase or imported key).
- Other wallets. The design should not block Solflare or Backpack, but they
  are not built or tested here.
- Desktop browser extensions. The kit's `sign-opening` stays as it is.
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
- Opening size, measured on the real devnet opening (one starter mint,
  origin `http://localhost:48970`): per-vault table 909 bytes; shared agent
  table 1,002 bytes, 1,054 with the two ComputeBudget instructions Phantom
  adds; no table 1,183 bytes. Limit 1,232. A production origin
  (`https://<canister>.icp0.io`) adds about 16 bytes; each extra starter
  mint adds 32 bytes of settings (it stays in the shared table).

## Hosting (owner's decision)

For now the pages stay on the owner's computer and the phone reaches them
over the owner's existing private Tailscale network. Passkeys need HTTPS, so
the local page server is put behind Tailscale's HTTPS serving at the
machine's tailnet name (`https://<machine>.<tailnet>.ts.net`), which needs
HTTPS certificates enabled for the tailnet. That address is the release
origin for test runs. It contains a hostname, so it and every release pinned
to it stay out of the repository (throwaway pins only). No public hosting.
A public origin (the IC canister) is a later, separate decision.

## Approaches considered

How the page reaches Phantom on a phone:

- **A. Phantom's deeplink protocol from the phone's browser (chosen).** The
  page stays in Safari or Chrome, where passkeys work, and switches to
  Phantom and back for Connect and for signing. Documented by Phantom,
  supports v0 transactions with lookup tables for local-key accounts. Costs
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
the agent's public key, the address of the agent's **shared lookup table**,
the suggested amount, the starter mint list, the token-list mode, and an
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

### Shared lookup table (agent, once)

Instead of one table per vault made after the passkey exists, the agent
makes **one table ahead of time** holding the accounts that are the same for
all its vaults: the agent's key, native mint, System, Token, ATA programs,
instructions sysvar and its starter mints. The three per-vault accounts
(vault, sleeve, wrapped-SOL account) go in the transaction itself. This
removes the round trip where the agent had to wait for the owner's passkey
before making a table. The table is reused across vaults and closed only
when the agent retires it.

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
  transaction against what it checked: only ComputeBudget instructions may
  be added, and the fee they imply must stay under the fee ceiling. (Fixes
  the devnet finding that the fee paid was not the fee checked.)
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
a saved copy can be restored only through a separate "Restore refund key"
box under Details on the setup page, which checks it against the vault's
recorded refund key. The kit path is unchanged. README, ARCHITECTURE and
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
- `integrations/hermes/agent-vault`: shared table tool, setup-link tool,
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
2. Shared table and setup-link tools in the plugin; opening built with the
   shared table (measured 1,054 bytes with Phantom's additions).
3. Phone setup page.
4. Agent finds the vault and tops up the refund key.
5. Approval page with the refund key as fee payer.
6. Devnet run on the owner's phone; STATUS.

## Later (not in this design)

- **Table-free opening** for embedded Phantom accounts and any wallet that
  cannot use lookup tables: 1,183 bytes today, about 3 bytes over once a
  wallet adds ComputeBudget instructions, and about 19 over with a
  production origin. Small program-side savings (for example not sending
  the agent key and starter mints twice) would cover it.
- Solflare and Backpack mobile, Android-specific checks, a real router.

## Left to the builder

- Exact deeplink library choice (x25519 and XSalsa20-Poly1305 are needed);
  prefer the `@noble` family already pinned in the kit.
- Copy, layout and styling within "one sentence, one button, details
  folded".
- Test structure, following each folder's existing tests.
