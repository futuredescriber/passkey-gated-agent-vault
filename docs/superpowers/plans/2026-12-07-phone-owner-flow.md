# Phone Owner Flow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The owner sets up a vault from one chat link on a phone (passkey, Phantom app, five taps) and approves each trade with one passkey tap, while the agent issues the link, finds the opened vault itself and keeps the owner's fee key topped up.

**Architecture:** Browser-safe opening rules move into the kit's shared files (copied into the setup page and the plugin's verifier). The phone opening is one v1 transaction (SIMD-0385) with no lookup table, which Phantom's social-login accounts can sign. The setup page gains a `#do=open` flow that talks to the Phantom app through Phantom's encrypted deeplinks and keeps the vault's refund key in the page origin's storage. The Hermes plugin gains an invitation tool whose id becomes the setup salt, and a vault finder that matches openings to its own invitations. No program changes.

**Tech Stack:** Plain ES modules (Node 20.19+ for the kit and bridge, current Safari/Chrome for the pages), WebAuthn, WebCrypto Ed25519, tweetnacl 1.0.3 (vendored, pinned by SHA-256) for Phantom's deeplink encryption, Python 3 (Hermes plugin handlers), Playwright (page tests), `solana-test-validator` from Agave 4.5 or later (end-to-end; 4.4.2's RPC refuses v1).

**Spec:** `docs/superpowers/specs/2026-12-07-phone-owner-flow-design.md` (approved, `9a83b42`; amended after the spike).

## Global Constraints

- Local networks and Solana devnet only; throwaway keys; no mainnet. No program changes.
- The phone opening is a v1 transaction (version byte 129): the funding wallet is the only signer and fee payer; instructions are exactly `[secp256r1 proof, wallet_open]`; config mask `0b1100` with compute-unit limit 400,000 (Task 1 measures the opening's use on the local validator and sets the constant to at least twice it) and loaded-accounts data size 4,194,304; no priority fee. Phantom must return the message byte for byte unchanged (it did in the spike); anything else is refused with `Phantom changed the transaction, so nothing was sent.`
- Flow state lives in `localStorage` (Phantom returns to the same browser in a new tab); after a return the page says `You can close the other tab.` under the step sentence.
- Pages stay static: no server, no analytics, CSP unchanged except that `setup/index.html` may load `vendor/nacl-fast.min.js` (still `script-src 'self'`).
- Every new page file is covered by `PAGE_HASHES` (`node apps/approval-page/scripts/page.mjs hashes`, then `check`).
- After changing `packages/kit` or `packages/vault-client`: `node apps/approval-page/scripts/page.mjs copy` (when a shared file changed), `node integrations/hermes/scripts/verifier.mjs copy`, then `check` for both.
- Setup page copy, one sentence and one button per step (exact strings): `Open a vault for agent <short agent> with <amount> SOL` / `Create passkey`; `Passkey ready. Now connect the wallet that pays.` / `Connect Phantom`; `Wallet <short wallet>. Sign to open the vault.` / `Confirm with Face ID`; `Approve the transaction in Phantom.` / `Open Phantom`; `Vault open. You can go back to the chat.` Everything else sits under a `Details` fold. `<short x>` is the first 4 and last 4 characters joined by `…`.
- Approval copy: `<Buy|Sell> <token> with <amount>? You get at least <min>.` / `Approve with Face ID`, details folded.
- The setup link carries no RPC and no caps. Caps and agent fee are the release defaults (`manifest.defaults`). The page reads through `PAGE_RPC` from its `config.js`; the owner may replace it under Details.
- Invitation ids expire 24 hours after issue. Refund-key top-up: `refund_topup_lamports` setting, default 5,000,000 (0.005 SOL); refill only when the refund key holds less than its rent-exempt minimum (`getMinimumBalanceForRentExemption(0)`) plus 30,000 lamports, at most once per 24 hours per vault (Ruling C; `refund_topup_lamports` below that sum is refused); never for a vault that did not match an invitation.
- The finder job: every 60 seconds for 30 minutes, message `Your vault is open.`
- Releases pinned to a tailnet origin, and the origin itself, are never committed (hostname). Commits: `TZ=UTC`, GitHub noreply identity, `Co-Authored-By:` trailer; leak gate (`scripts/leak-gate.sh`) passes; use `...111111111111` placeholders in tests and docs.
- Work on branch `phone-owner-flow` in `.worktrees/phone-owner-flow`.

## Review Focus

1. Phantom sends the owner back in a new tab (normal, seen in the spike) or in a different browser (iOS opens the default browser): a new tab resumes the flow from `localStorage`; a browser without the flow must say `Open the agent's link again in the browser you started in.` and never build a second setup silently. Test both in Task 5.
2. The owner opens the same setup link again after the vault is open: the page must say `This vault is already open.` and offer nothing to sign. Test in Task 5.
3. The kind-14 proof expires (600 s) while the owner is in Phantom: on return the page must not submit, and must ask for Face ID again with a fresh proof. Test in Task 5.
4. The Phantom wallet holds less than the amount plus fee: the page says so before the second Face ID. Test in Task 5.
5. The phone lost the stored refund key (cleared site data, another phone): approvals fall back to the pasted fee key under Details, and a pasted refund key is still refused. Test in Task 6.

---

### Task 0: Spike: Phantom deeplink round trip from the owner's phone (done 2026-12-07)

Done; results in the spec's "Spike results". Passkey on the tailnet origin: yes. Deeplink return with storage intact: yes (same browser, new tab). Lookup-table transaction: no for the owner's social-login Phantom; v1 transactions without a table (228 and 1,464 bytes) signed unchanged and landed. The owner chose v1 with no table.

### Task 1: Browser-safe v1 opening in the kit

**Files:**
- Create: `packages/kit/src/v1.js`, `packages/kit/src/opening-rules.js`
- Modify: `packages/kit/src/opening.js` (use `opening-rules.js` for the shared checks; its v0 table path for `sign-opening` keeps working), `packages/kit/src/receipts.js` (accept v1 transactions: `maxSupportedTransactionVersion: 1`, `version === 1` with no loaded addresses), `packages/kit/src/setup.js` and `packages/kit/src/setup-rules.js` (move `DEFAULTS` into `setup-rules.js`, re-exported from `setup.js`), `apps/approval-page/scripts/page.mjs` (`KIT_SHARED` gains `opening-rules.js`, `v1.js`)
- Test: `packages/kit/test/v1.test.mjs`, `packages/kit/test/opening-rules.test.mjs`, `packages/kit/test/receipts.test.mjs` (or the existing receipts test file), and one local-validator case that opens a vault with a v1 transaction (in `packages/kit/test/e2e/` or wherever the kit's validator tests live)

**Interfaces:**
- Produces:
  - `v1.js` (no imports besides `./client.js`): `encodeV1Message({ payer: string, instructions: [{ programAddress, accounts: [{ address, signer?, writable? }], data }], lifetime: string, config: { computeUnitLimit?: number, loadedAccountsDataSize?: number, priorityFeeLamports?: bigint, heapSize?: number } }): Uint8Array` (account order as SIMD-0385: writable signers, readonly signers, writable unsigned, readonly unsigned; payer first); `decodeV1Message(bytes): { header: [n, n, n], config: {...}, lifetime, addresses: string[], instructions: [{ programIndex, accounts: number[], data: Uint8Array }] }` (refuses anything SIMD-0385 calls a sanitization failure: duplicate addresses, an index out of range, one bit of the priority-fee pair, trailing bytes, more than 64 addresses or instructions); `v1Wire(message, signatures: Uint8Array[]): Uint8Array` (message then signatures, no length prefix); `splitV1Wire(wire): { message, signatures }`.
  - `opening-rules.js` (imports only `./client.js` and `./v1.js`; no `node:`, no `Buffer`):
    - `OPENING_CONFIG = { computeUnitLimit: 400_000, loadedAccountsDataSize: 4_194_304 }`
    - `buildOpening({ setup, wallet, amount: bigint, passkeyInstruction: Uint8Array, approval: { expiresAt: number, clientDataJSON: Uint8Array }, blockhash: string }): { message: Uint8Array, wire: Uint8Array }` (`setup` is a `readSetup` result; `wire` = message plus one zeroed signature)
    - `checkOpeningMessage({ message: Uint8Array, setup, wallet: string, amount: bigint, origin: string }): { passkeyInstruction: Uint8Array, clientDataJSON: Uint8Array, expiresAt: bigint }` (the structural checks `opening.js` does today for v0, for a v1 message: exactly two instructions, the accounts and data `walletOpen` would produce, config equal to `OPENING_CONFIG`, no priority fee)
    - `setupBytesFromOpening({ data: Uint8Array, accounts: string[] }): Uint8Array` (splices the starter mints back, as the program does)
    - `checkSignedOpening({ checkedMessage: Uint8Array, signedWire: Uint8Array, wallet: string, verify: (publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array) => Promise<boolean> }): Promise<{ signature: string }>` (the signed message must equal `checkedMessage` byte for byte, one signature, and `verify` must pass; else throws `Phantom changed the transaction, so nothing was sent.` or `The wallet's signature does not check out.`)
  - `setup-rules.js`: `DEFAULTS` (unchanged values)

- [ ] **Step 1: Local v1 toolchain.** Install an Agave release at or above devnet's (4.5.x) in user space from the official installer (`agave-install init <version>` or the release's install script), keeping 4.4.2 available. Check: a 1,464-byte v1 transfer is accepted by its `solana-test-validator`. Check whether the repo's LiteSVM (1.6.2; latest 1.6.3) runs v1 transactions; if not, the program's LiteSVM suites stay on v0 (the program does not see the format) and the v1 opening is tested on the local validator only. Record both answers in the report.
- [ ] **Step 2: Write the failing tests:**
  - `v1.test.mjs`: round trip of a two-instruction message with each config field; the 1,464-byte devnet transfer from the spike encodes to the same bytes (rebuild it from its parts); each sanitization failure above is refused.
  - `opening-rules.test.mjs` (setups from `sample.mjs`, 0 and 8 starter mints): `buildOpening` → `wire.length <= 4096` with 8 mints and a 96-byte origin; `checkOpeningMessage` passes; it refuses (one test each): a changed amount, a third instruction (System transfer), a priority fee, a different compute limit, the passkey instruction removed, a different wallet as payer, the agent made writable-signer. `checkSignedOpening`: accepts the same message signed by the wallet (WebCrypto Ed25519 `verify`); refuses one changed byte, a second signature, a bad signature. `setupBytesFromOpening` round-trips `setup.bytes`.
  - receipts: a v1 `wallet_open` transaction in `getTransaction` form is read like the v0 one.
- [ ] **Step 3:** Run `node --test packages/kit/test/v1.test.mjs packages/kit/test/opening-rules.test.mjs`. Expected: FAIL (modules not found).
- [ ] **Step 4:** Implement `v1.js`, `opening-rules.js`, the receipts change; move shared code rather than copying it (`opening.js` imports the shared checks).
- [ ] **Step 5:** Run `npm test` in `packages/kit`. Expected: all pass (existing tests unchanged). Run the local-validator case: a v1 opening built by `buildOpening`, signed by a throwaway wallet, opens a vault and `checkVault` says `confirmed`.
- [ ] **Step 6:** Add both files to `KIT_SHARED`; in `apps/approval-page` run `node scripts/page.mjs copy`, `hashes`, `check`, `npm test`; then `node integrations/hermes/scripts/verifier.mjs copy` and `check`. Expected: all pass.
- [ ] **Step 7: Commit** `Build and check the phone opening as a v1 transaction`.

### Task 2: Plugin: setup invitations, link fix

**Files:**
- Modify: `integrations/hermes/agent-vault/bridge.mjs`, `tools.py`, `plugin.yaml`, `README.md`
- Test: `integrations/hermes/test/bridge.test.mjs`, `integrations/hermes/test/test_plugin.py`

**Interfaces:**
- Produces:
  - Bridge tool `invite` → Hermes tool `agent_vault_invite` (args: `amount_sol: string`, `starter_mints: string[]`, `token_list: 'fixed' | 'expandable'`): runs `verifyRelease` as `prepare` does (no link if any check fails); writes `invitations/<salt hex>.json` = `{ salt, agent, mints, mode, amount, issuedAt, expiresAt, used: false }`; returns `{ link, invitation: { id, expiresAt }, followUp: { tool: 'agent_vault_find_vault', everySeconds: 60, forMinutes: 30, message: 'Your vault is open.' } }`.
  - Link shape: `<origin>/setup/#do=open&agent=<address>&salt=<base64url 32 bytes>&amount=<lamports>&mints=<comma list>&mode=<fixed|expandable>`.
  - `prepare` link fix: `setup=<base64url part of the settings code>`.

- [ ] **Step 1: Write the failing tests** (bridge, simulated network):
  - `invite makes a link and records the invitation`: link parses to the shape above; the invitation file exists with `expiresAt - issuedAt === 86400`; no `rpc` and no cap parameters in the link.
  - `invite refuses`: more than 8 mints; wrapped SOL as a mint; amount below `V.X`; a failed release check (no link, invitation file not written).
  - `prepare link carries only the base64url part`: `new URLSearchParams(link.split('#')[1]).get('setup')` equals the settings code's third field.
  - Python: the new tool is registered and listed in `provides_tools`.
- [ ] **Step 2:** Run `node --test integrations/hermes/test/*.test.mjs` and `python3 -m unittest discover -s integrations/hermes/test -p 'test_*.py'`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement the bridge tool, its `tools.py` entry (needs the key) and `plugin.yaml` entry; add the setting `refund_topup_lamports` (int, default 5000000) to `config_schema` now (used in Task 3). Fix the `prepare` link.
- [ ] **Step 4:** Rerun both test commands and `npm test` in `packages/kit`. Expected: PASS. Run `verifier.mjs copy` and `check`.
- [ ] **Step 5:** Check how a Hermes agent schedules a job (`hermes tools list` and the cron tool's description) and write the README's "After sending a setup link" paragraph telling the agent to schedule `agent_vault_find_vault` per `followUp`; README tool list and disclosures updated (new state files, new RPC reads).
- [ ] **Step 6: Commit** `Add phone setup invitations to the plugin`.

### Task 3: Plugin: find the opened vault, top up and refill the refund key

**Files:**
- Modify: `integrations/hermes/agent-vault/bridge.mjs`, `tools.py`, `plugin.yaml`, `README.md`
- Test: `integrations/hermes/test/bridge.test.mjs`, `integrations/hermes/test/e2e/e2e.test.mjs` (new phone-path case)

**Interfaces:**
- Consumes: `setupBytesFromOpening` (Task 1); invitation files (Task 2); `checkVault` (kit).
- Produces:
  - Bridge tool `find` → Hermes tool `agent_vault_find_vault` (no args, never waits): reads `getSignaturesForAddress(agent)` (finalized, 50 per request, paging with `before` back to a signature in `seen.json` or one older than the oldest unused invitation; final fix wave), decodes each tag-29 instruction to the release's program, and accepts a vault only if: its salt is an unused invitation id (an expired one too: Ruling F); agent is this agent; mints and mode equal the invitation's; caps and agent fee equal `manifest.defaults`; `checkVault` says `confirmed`. Then writes `vaults/<vault>.json` = `{ settings, openSignature, refundKey, lastTopUpAt }`, and only then marks the invitation used, sends `refund_topup_lamports` to the refund key once. Returns `{ found: [{ vault, settings, openSignature, sourceWallet, toppedUp }], pendingInvitations: number }`.
  - `propose` gains a refill: if `vaults/<vault>.json` exists, the refund key holds less than rent(0) + 30,000 lamports (Ruling C) and `lastTopUpAt` is over 24 hours ago, send `refund_topup_lamports` first; result gains `refundTopUp: { sent: boolean, lamports: string }`.

- [ ] **Step 1: Write the failing tests** (simulated network):
  - `finds its own vault`: an opening built from an issued invitation → `found[0].vault` correct, invitation marked used, one top-up transfer of 5,000,000 lamports to the refund key.
  - `ignores strangers`: openings naming this agent with (a salt never issued, an expired invitation, different mints, a cap above the default, a used invitation) → `found` empty and the agent's lamports unchanged.
  - `does not top up twice`: a second `find` → no transfer.
  - `refills only when low and once a day`: refund key at rent(0) + 29,999 lamports and last top-up 25 h ago → transfer; at rent(0) + 30,000 → none; at rent(0) + 29,999 and 23 h ago → none.
- [ ] **Step 2:** Run `node --test integrations/hermes/test/bridge.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement the `find` tool, its `tools.py` entry (needs the key) and `plugin.yaml` entry, and the refill in `propose`.
- [ ] **Step 4:** Rerun; then add the e2e case in `e2e.test.mjs` (local validator): invite → a v1 opening built with `buildOpening` from the link's values and the test passkey, signed by a throwaway wallet → `find` confirms it and the refund key receives 5,000,000 lamports. Run `integrations/hermes/test/e2e/run.sh`. Expected: PASS (both the existing and the new case).
- [ ] **Step 5:** README: `agent_vault_find_vault`, the refill, disclosures (`getTransaction` on the agent's history, top-up transfers).
- [ ] **Step 6: Commit** `Find vaults opened from the agent's invitations and keep their fee key funded`.

### Task 4: Page library: Phantom deeplinks, refund key storage, flow storage

**Files:**
- Create: `apps/approval-page/setup/vendor/nacl-fast.min.js` (tweetnacl 1.0.3, unmodified), `apps/approval-page/setup/vendor/VENDOR.json` (`{ name, version, sha256, source }`), `apps/approval-page/setup/phantom.js`, `apps/approval-page/setup/flow-store.js`, `apps/approval-page/site/refund-store.js` (added to `SHARED`, copied to `setup/`)
- Modify: `apps/approval-page/scripts/page.mjs` (`check` also verifies `VENDOR.json`'s SHA-256), `apps/approval-page/scripts/page.mjs` `SHARED`
- Test: `apps/approval-page/test/unit/phantom.test.mjs`, `apps/approval-page/test/unit/stores.test.mjs`

**Interfaces:**
- Produces:
  - `phantom.js` (uses `globalThis.nacl`): `PHANTOM_BASE = 'https://phantom.app/ul/v1'`; `newSession(storage, flowId): { dappPublicKey: string }`; `connectUrl({ appUrl, redirectLink, dappPublicKey }): string` (always `cluster=devnet`); `readConnectReply(params: URLSearchParams, storage, flowId): { wallet: string, phantomSession: string }` (keeps the shared key in `storage`); `signTransactionUrl({ wire: Uint8Array, storage, flowId, redirectLink }): string`; `readSignReply(params, storage, flowId): Uint8Array`. A reply with `errorCode` throws `Phantom: <errorMessage>`.
  - `flow-store.js`: `saveFlow(storage, flowId, state)`, `loadFlow(storage, flowId): object | null`, `dropFlow(storage, flowId)`; keys `agent-vault:flow:<id>`; bigints and byte arrays survive a round trip.
  - `refund-store.js`: `savePendingRefundKey(storage, setupHashHex, secret: Uint8Array)`, `promoteRefundKey(storage, setupHashHex, vault)`, `loadRefundKey(storage, vault): Uint8Array | null`; keys `agent-vault:refund:<vault>`, `agent-vault:refund-pending:<setup hash>`.

- [ ] **Step 1: Write the failing tests:** load tweetnacl into the test with `vm` from the vendored file; a fake Phantom made with tweetnacl:
  - `connect url has the exact parameters` (`app_url`, `dapp_encryption_public_key`, `cluster=devnet`, `redirect_link`).
  - `connect reply decrypts` to the fake's wallet and session.
  - `sign request decrypts at Phantom` to `{ transaction: base58(wire), session }`; `sign reply returns the signed wire`.
  - `error reply throws "Phantom: User rejected the request."`; `tampered data throws`; `a reply for an unknown flow id throws "Open the agent's link again in the browser you started in."`.
  - stores: round trips; `loadRefundKey` returns `null` when absent; promoting removes the pending entry.
- [ ] **Step 2:** `npm test` in `apps/approval-page`. Expected: the new tests FAIL.
- [ ] **Step 3:** Vendor tweetnacl 1.0.3's `nacl-fast.min.js` from the npm tarball (record its SHA-256 in `VENDOR.json`); implement the three modules; extend `page.mjs check`.
- [ ] **Step 4:** `npm test`, `node scripts/page.mjs copy`, `hashes`, `check`. Expected: PASS.
- [ ] **Step 5: Commit** `Add Phantom deeplinks and on-phone key storage to the pages`.

### Task 5: Setup page: the `#do=open` phone flow

**Files:**
- Create: `apps/approval-page/setup/open.js`
- Modify: `apps/approval-page/setup/setup-core.js`, `setup.js` (route), `index.html` (section, vendor script), `text.js` (copy), `apps/approval-page/site/config.js` (`PAGE_RPC`, copied), `apps/approval-page/README.md`
- Test: `apps/approval-page/test/unit/setup.test.mjs`, `apps/approval-page/test/e2e/open-phone.test.mjs`

**Interfaces:**
- Consumes: Task 1 (`buildOpening`, `checkOpeningMessage`, `checkSignedOpening`, `DEFAULTS`), Task 4 (all), existing `prepareWalletOpen`, `buildWalletOpenProof`, `enrolmentCode`, `chain.js` (`makeRpc`, `getAccounts`).
- Produces:
  - `config.js`: `export const PAGE_RPC = null;` (a release sets it; `null` → the existing `askEndpoint` screen).
  - `setup-core.js`: `parseOpenLink(params: URLSearchParams, { programId }): { agent, salt: Uint8Array, amount: bigint, mints: string[], mode: 'fixed' | 'expandable' }` (refuses: salt not 32 bytes, amount below `V.X`, more than 8 or repeated mints, wrapped SOL listed, unknown mode); `buildOpenSetup({ link, passkey, refundAddress, network }): Uint8Array` (as kit `buildSetup` with `DEFAULTS`, the link's mints and mode, and `link.salt` as the salt).
  - Redirect link for Phantom: `<origin>/setup/?flow=<flow id>` (the page reads `location.search` on load and resumes that flow).
  - Under `Details` once the vault is open: `Save a copy of the refund key` (shows it once as base58, never a step), and on any setup page load `Restore refund key` (a box that accepts a key only if its address equals the vault's recorded refund key, then `saveRefundKey`-equivalent via `promoteRefundKey`).

- [ ] **Step 1: Write the failing unit tests** for `parseOpenLink` (each refusal above, and a good link) and `buildOpenSetup` (`readSetup` of the result has the link's salt, agent, mints, mode, the refund address and `DEFAULTS` caps).
- [ ] **Step 2: Write the failing e2e test** `open-phone.test.mjs` (local validator via `test/e2e/env.mjs`; Playwright virtual authenticator; a fake Phantom on `page.route('https://phantom.app/ul/v1/**')` that decrypts, signs with a throwaway Ed25519 key, returns the transaction otherwise unchanged, and answers with a redirect to `redirect_link`):
  - `opens a vault in five steps`: the five copy lines appear in order; after the last, the vault account exists, `checkVault` says `confirmed` with the fake wallet as source, and `loadRefundKey(localStorage, vault)` returns the key whose address is the setup's refund key.
  - `refuses a changed transaction`: the fake adds a System transfer → page shows `Phantom changed the transaction, so nothing was sent.`; no vault.
  - `wrong browser`: load `<origin>/setup/?flow=unknown` → `Open the agent's link again in the browser you started in.`
  - `already open`: open the same link again after success → `This vault is already open.`, no buttons.
  - `proof expired in Phantom`: advance the page clock 601 s before the sign reply → nothing submitted, `Confirm with Face ID` shown again.
  - `not enough SOL`: fake wallet funded below amount plus fee → `Your wallet needs <x> SOL more.` before the second Face ID.
  - `restore refund key`: after clearing `localStorage`, `Restore refund key` with a different key → refused `This is not this vault's refund key.`; with the right key → `loadRefundKey` returns it.
- [ ] **Step 3:** Run `npm test` and `node --test test/e2e/open-phone.test.mjs` (with the validator from `test/e2e/run.sh`). Expected: FAIL.
- [ ] **Step 4:** Implement `open.js` (the five steps, each persisted with `saveFlow` before leaving for Phantom; refund key made with WebCrypto Ed25519 and saved with `savePendingRefundKey` before the setup is built; `Details` shows `walletOpenSummary` lines, the endpoint (editable), and warnings), the route in `setup.js`, the section in `index.html`, and copy in `text.js`.
- [ ] **Step 5:** Rerun both. Expected: PASS. Then `node scripts/page.mjs hashes` and `check`; `npm test`.
- [ ] **Step 6:** README: the `#do=open` link, `PAGE_RPC`, what is kept on the phone.
- [ ] **Step 7: Commit** `Add the phone setup flow to the setup page`.

### Task 6: Approval page: one sentence, stored fee key

**Files:**
- Modify: `apps/approval-page/site/ui.js`, `app.js`, `text.js`, `index.html`
- Test: `apps/approval-page/test/unit/core.test.mjs`, `apps/approval-page/test/e2e/flow.test.mjs`

**Interfaces:**
- Consumes: `loadRefundKey` (Task 4), `PAGE_RPC` (Task 5).
- Produces: `chooseFeeKey({ stored: Uint8Array | null, pasted: Uint8Array | null, v }): { key, source: 'stored' | 'pasted' }` in `ui.js`; throws `REFUND_KEY_IN_LINK` when `pasted` is the refund key; used by every passkey action (approve, withdraw, exit, lock down, add token).

- [ ] **Step 1: Write the failing tests:** unit: `chooseFeeKey` prefers stored, falls back to pasted, refuses a pasted refund key, throws a clear error when neither exists. e2e (`flow.test.mjs`): with a stored refund key, approving a proposal shows the one-line copy and only `Approve with Face ID`, and the network fee is paid by the refund key; with no stored key, the paste box appears under `Details`; pasting the refund key is refused.
- [ ] **Step 2:** Run `npm test` and the e2e file. Expected: FAIL.
- [ ] **Step 3:** Implement: fold everything except the sentence and the button under `Details`; use `PAGE_RPC` when set, the link's `rpc` only when it is `null`.
- [ ] **Step 4:** Rerun; `hashes`; `check`. Expected: PASS.
- [ ] **Step 5:** README, ARCHITECTURE ("What is built": phone flow, refund key on the phone) and SECURITY wording about giving the refund key to a page.
- [ ] **Step 6: Commit** `Approve trades with one tap and the phone's own fee key`.

### Task 7: Chrome rehearsal: extension signing path and a hands-free devnet run

**Files:**
- Modify: `apps/approval-page/setup/open.js` (signing step), `apps/approval-page/README.md`
- Test: `apps/approval-page/test/e2e/open-extension.test.mjs`; results in `docs/STATUS.md` (on `main`)

**Interfaces:**
- Consumes: Task 5's `open.js` flow; Task 1's `checkSignedOpening`; the Wallet Standard discovery and `solana:signTransaction` call pattern in `packages/kit/src/wallet-handoff.js` (its page script).
- Produces: in `open.js`, at the connect step: if a Wallet Standard wallet with `solana:signTransaction` and `solana:devnet` (or the release network's chain) is registered in the page, the button reads `Connect wallet` and the page connects to it and asks it to sign the same v1 wire; otherwise the Phantom deeplink path. Both paths go through `checkSignedOpening` unchanged. Copy for step 4 on this path: `Approve the transaction in your wallet.` / `Open wallet` is not shown (the extension prompts by itself).

- [ ] **Step 1: Write the failing e2e test** `open-extension.test.mjs` (local validator, virtual authenticator, a fake Wallet Standard wallet injected with `page.addInitScript` that signs with a throwaway Ed25519 key and returns the transaction unchanged): `opens a vault through an extension` (the vault opens; `checkVault` confirmed with the fake wallet as source); `refuses a changed transaction` (the fake appends an instruction → `Phantom changed the transaction, so nothing was sent.` wording generalised to `The wallet changed the transaction, so nothing was sent.` on this path; no vault); `uses deeplinks when no extension` (the Task 5 test still passes).
- [ ] **Step 2:** Run it. Expected: FAIL. Implement; rerun. Expected: PASS; `npm test`, `node scripts/page.mjs hashes`, `check`.
- [ ] **Step 3: Commit** `Let the setup page sign through a browser wallet extension`.
- [ ] **Step 4: Hands-free devnet run** in the agent computer's Chrome (reached over CDP; the owner has unlocked the Phantom extension and turned on its developer settings "Auto-Confirm on localhost" and "Enable Copy Transaction"). Never type or ask for the extension password. On a local throwaway branch (never pushed): `PROGRAM_ID`, `PINNED_GENESIS`, `PAGE_RPC` for the devnet deployment, a release pinned to `http://localhost:<port>`; serve the pages on localhost. Fund the Phantom account in use with devnet SOL from the throwaway deployer key. Add a CDP virtual authenticator (`WebAuthn.enable`, `WebAuthn.addVirtualAuthenticator` with `protocol: 'ctap2'`, `transport: 'internal'`, `hasResidentKey: true`, `hasUserVerification: true`, `isUserVerified: true`) to the tab. Then: `agent_vault_invite` → open the link in that tab → click through the five steps → `agent_vault_find_vault` finds it and tops up the refund key → `agent_vault_propose_trade` → open the approval link, one click → `agent_vault_execute_trade` (stand-in route) → close to the source wallet. Remove the virtual authenticator afterwards.
- [ ] **Step 5:** Record in `docs/STATUS.md`: each step's result, the transaction size of the opening, the fee paid, and that this run used a virtual passkey and the extension (no deeplinks, no Safari, no real Face ID). Leak gate; commit `Record the Chrome rehearsal`; push `main`.

### Task 8: Devnet run on the owner's phone

**Files:** `docs/STATUS.md` (on `main`); throwaway pins on a local branch only.

- [ ] **Step 1:** On a local throwaway branch: set `PROGRAM_ID`, `PINNED_GENESIS`, `PAGE_RPC` in `config.js` for the devnet deployment; `hashes`; release manifest with `--origin https://<machine>.<tailnet>.ts.net`; `pin-release.mjs`. Serve and `tailscale serve` as in Task 0. Nothing from this step is pushed.
- [ ] **Step 2:** Agent side through `call_tool.py`: `agent_vault_invite` (0.1 SOL, the devnet test mint) → send the link to the owner.
- [ ] **Step 3:** Owner on the phone: five steps. Then `agent_vault_find_vault` → `found` with the Phantom wallet; refund key topped up.
- [ ] **Step 4:** `agent_vault_propose_trade` → owner approves with one tap on the phone → `agent_vault_execute_trade` with the stand-in route → `close` with the source wallet or the passkey exit.
- [ ] **Step 5:** Record every step's result, the counts of taps and app switches, and anything not run, in `docs/STATUS.md` with the commit; leak gate; commit `Record the phone owner flow devnet run`; push `main`.

### Task 9: Clean, intuitive owner pages from what the runs show

The owner accepts five taps; what matters is that each screen is clean and obvious. This task acts on the Chrome rehearsal (Task 7) and the phone run (Task 8).

**Files:**
- Modify: `apps/approval-page/setup/open.js`, `setup.js`, `index.html`, `text.js`, `style.css` (copied as shared), `apps/approval-page/site/ui.js`, `app.js`, `index.html`, `text.js`, `apps/approval-page/README.md`
- Test: the Task 5, 6 and 7 e2e files (updated copy), `apps/approval-page/test/phone/` (phone-viewport screenshots)

- [ ] **Step 1: Inventory.** From the Task 7 and 8 records and phone-viewport screenshots of every owner screen (setup steps 1–5, "Vault open", approval, each error), list for each screen: every visible word, button, link and wait, and anything the owner had to read twice or asked about. Write it to the report, not the repository.
- [ ] **Step 2: Design pass** (use the frontend-design skill): one screen per step, the step's sentence as the only text above the fold, one primary button, a quiet step indicator (`1 of 5`), a clear waiting state while Phantom or the network works, readable on a 375-pixel-wide phone without zoom, light and dark. Errors: one plain sentence saying what happened and what to do next. Remove every line that is neither the sentence, the button, nor under `Details`. Automatic where no decision is needed: after Phantom returns a signed opening that passes the checks, the page submits and shows progress without another tap.
- [ ] **Step 3:** Show the owner the new screens (phone-viewport screenshots or the live page over the tailnet) and apply their changes. Their approval ends the design pass.
- [ ] **Step 4: Old owner pages.** The `#do=enrol` and `#do=wallet-open` pages and the approval page's fee-key box stay only for the computer-based kit path: reachable from the kit's own commands, never linked from the phone flow. Owner decides whether to remove them later; record that decision in the spec.
- [ ] **Step 5:** Update the e2e tests for the final copy; `npm test`, the e2e files, `node scripts/page.mjs hashes`, `check`. Expected: PASS.
- [ ] **Step 6:** Re-run the setup and one approval on the owner's phone (devnet, as in Task 8); record in `docs/STATUS.md` the screens and taps seen, and anything the owner still found unclear.
- [ ] **Step 7: Commit** `Make the owner pages clean and obvious`; record STATUS on `main`; push.

