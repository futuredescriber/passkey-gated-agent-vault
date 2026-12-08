# Phone Owner Flow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The owner sets up a vault from one chat link on a phone (passkey, Phantom app, five taps) and approves each trade with one passkey tap, while the agent prepares a shared lookup table, issues the link, finds the opened vault itself and keeps the owner's fee key topped up.

**Architecture:** Browser-safe opening rules move into the kit's shared files (copied into the setup page and the plugin's verifier). The setup page gains a `#do=open` flow that talks to the Phantom app through Phantom's encrypted deeplinks and keeps the vault's refund key in the page origin's storage. The Hermes plugin gains a shared agent table, an invitation tool whose id becomes the setup salt, and a vault finder that matches openings to its own invitations. No program changes.

**Tech Stack:** Plain ES modules (Node 20.19+ for the kit and bridge, current Safari/Chrome for the pages), WebAuthn, WebCrypto Ed25519, tweetnacl 1.0.3 (vendored, pinned by SHA-256) for Phantom's deeplink encryption, Python 3 (Hermes plugin handlers), Playwright (page tests), `solana-test-validator` (end-to-end).

**Spec:** `docs/superpowers/specs/2026-12-07-phone-owner-flow-design.md` (approved, `9a83b42`).

## Global Constraints

- Local networks and Solana devnet only; throwaway keys; no mainnet. No program changes.
- Pages stay static: no server, no analytics, CSP unchanged except that `setup/index.html` may load `vendor/nacl-fast.min.js` (still `script-src 'self'`).
- Every new page file is covered by `PAGE_HASHES` (`node apps/approval-page/scripts/page.mjs hashes`, then `check`).
- After changing `packages/kit` or `packages/vault-client`: `node apps/approval-page/scripts/page.mjs copy` (when a shared file changed), `node integrations/hermes/scripts/verifier.mjs copy`, then `check` for both.
- Setup page copy, one sentence and one button per step (exact strings): `Open a vault for agent <short agent> with <amount> SOL` / `Create passkey`; `Passkey ready. Now connect the wallet that pays.` / `Connect Phantom`; `Wallet <short wallet>. Sign to open the vault.` / `Confirm with Face ID`; `Approve the transaction in Phantom.` / `Open Phantom`; `Vault open. You can go back to the chat.` Everything else sits under a `Details` fold. `<short x>` is the first 4 and last 4 characters joined by `…`.
- Approval copy: `<Buy|Sell> <token> with <amount>? You get at least <min>.` / `Approve with Face ID`, details folded.
- The setup link carries no RPC and no caps. Caps and agent fee are the release defaults (`manifest.defaults`). The page reads through `PAGE_RPC` from its `config.js`; the owner may replace it under Details.
- Invitation ids expire 24 hours after issue. Refund-key top-up: `refund_topup_lamports` setting, default 5,000,000 (0.005 SOL); refill only when the refund key holds less than 30,000 lamports, at most once per 24 hours per vault; never for a vault that did not match an invitation.
- The finder job: every 60 seconds for 30 minutes, message `Your vault is open.`
- Releases pinned to a tailnet origin, and the origin itself, are never committed (hostname). Commits: `TZ=UTC`, GitHub noreply identity, `Co-Authored-By:` trailer; leak gate (`scripts/leak-gate.sh`) passes; use `...111111111111` placeholders in tests and docs.
- Work on branch `phone-owner-flow` in `.worktrees/phone-owner-flow`.

## Review Focus

1. Phantom sends the owner back to a different browser or tab than the one they started in (iOS opens the default browser): the page must say `Open the agent's link again in the browser you started in.` and never build a second setup silently. Test in Task 5.
2. The owner opens the same setup link again after the vault is open: the page must say `This vault is already open.` and offer nothing to sign. Test in Task 5.
3. The kind-14 proof expires (600 s) while the owner is in Phantom: on return the page must not submit, and must ask for Face ID again with a fresh proof. Test in Task 5.
4. The Phantom wallet holds less than the amount plus fee: the page says so before the second Face ID. Test in Task 5.
5. The phone lost the stored refund key (cleared site data, another phone): approvals fall back to the pasted fee key under Details, and a pasted refund key is still refused. Test in Task 6.

---

### Task 0: Spike: Phantom deeplink round trip from the owner's phone (throwaway)

Not merged. Answers the three spike questions in the spec. **If any answer is no, stop and report to the owner before Task 1.**

**Files:** a throwaway branch `spike-phantom-deeplink`; `apps/approval-page/spike/index.html`, `spike.js` (not hashed, never merged).

- [ ] **Step 1:** Serve `apps/approval-page` locally (`node <scratch>/serve.mjs <dir> 48970`, as in the first devnet run) and expose it over the tailnet: `/opt/tailscale/<version>/tailscale serve --bg --https=443 http://127.0.0.1:48970`. If this account may not change serve settings, give the owner that exact command. Expected: `https://<machine>.<tailnet>.ts.net/spike/` loads on the owner's phone.
- [ ] **Step 2:** The spike page: create a passkey (WebAuthn) on that origin; `Connect Phantom` via `https://phantom.app/ul/v1/connect` (`cluster=devnet`, `redirect_link=<origin>/spike/?flow=<random id>`); on return decrypt the reply with tweetnacl; then `signTransaction` deeplink for a v0 devnet transfer that loads one account through an existing devnet lookup table (as in the devnet run's test "C"); on return show the decrypted signed transaction's length and submit it to devnet.
- [ ] **Step 3:** Owner runs it on their phone. Record: same tab or not, storage survived (`localStorage` flow entry present), table transaction signed and landed. Expected: three yes answers.
- [ ] **Step 4:** Write the answers into the plan's Task 0 as a dated note on `main` (no tailnet name) and delete the spike branch.

### Task 1: Browser-safe opening rules in the kit

**Files:**
- Create: `packages/kit/src/v0.js`, `packages/kit/src/opening-rules.js`
- Modify: `packages/kit/src/transaction.js` (re-export from `v0.js`), `packages/kit/src/opening.js` (use `opening-rules.js`; no behavior change), `packages/kit/src/setup.js` and `packages/kit/src/setup-rules.js` (move `DEFAULTS` into `setup-rules.js`, re-exported from `setup.js`), `apps/approval-page/scripts/page.mjs` (`KIT_SHARED` gains `opening-rules.js`, `v0.js`)
- Test: `packages/kit/test/opening-rules.test.mjs`

**Interfaces:**
- Produces (all in `opening-rules.js`, importing only `./client.js` and `./v0.js`):
  - `sharedTableAccounts(agent: string, mints: string[]): string[]` → `[agent, V.WSOL_MINT, V.SYSTEM_PROGRAM, V.TOKEN_PROGRAM, V.ATA_PROGRAM, V.INSTRUCTIONS_SYSVAR, ...mints]`
  - `buildOpening({ setup, wallet, amount: bigint, passkeyInstruction: Uint8Array, approval: { expiresAt: number, clientDataJSON: Uint8Array }, origin: string, table: string, tableAddresses: string[], blockhash: string }): { message: Uint8Array, wire: Uint8Array }` (`setup` is a `readSetup` result; `wire` is one zeroed signature slot plus `message`)
  - `checkOpeningMessage({ wire: Uint8Array, setup, wallet: string, amount: bigint, origin: string, table: string, tableAddresses: string[] }): { budget: { unitLimit?: string, microLamportsPerUnit?: string }, passkeyInstruction: Uint8Array, clientDataJSON: Uint8Array, expiresAt: bigint }` (the structural checks now inside `opening.js`'s `decode` and `checkOpening`, except network reads and signature verification)
  - `setupBytesFromOpening({ data: Uint8Array, accounts: string[] }): Uint8Array` (splices the starter mints back, as `checkOpening` does)
  - `checkSignedOpening({ checkedWire: Uint8Array, signedWire: Uint8Array, wallet: string, baseFee: bigint, maxNetworkFee: bigint }): { signature: string, priorityFee: bigint }`
  - `v0.js`: `compileV0(options)` (today's `compileMessage`), `decodeV0(bytes)` (today's `decodeV0Message`)
  - `setup-rules.js`: `DEFAULTS` (unchanged values)

- [ ] **Step 1: Write the failing tests** in `opening-rules.test.mjs`, using `sample.mjs` keys and a setup with one starter mint:
  - `shared-table opening fits and keeps the per-vault accounts static`: `buildOpening` with `tableAddresses = sharedTableAccounts(agent, [mint])` → `wire.length <= 1232`; `decodeV0(message).staticAccounts` includes `setup.vault`, `setup.sleeve`, the sleeve's wrapped-SOL ATA; `checkOpeningMessage` returns without throwing.
  - `fits with a long origin and wallet-added budget`: origin `https://` + 27 `a` + `.icp0.io`; insert SetComputeUnitLimit and SetComputeUnitPrice before the passkey instruction → wire `<= 1232`.
  - `checkSignedOpening accepts added compute budget only`: signed = checked with the two budget instructions inserted → returns `priorityFee = ceil(limit * price / 1e6)`.
  - `checkSignedOpening refuses changes`: each of (amount byte changed, a System transfer added, an SPL Memo added, the passkey instruction removed, priority fee pushing `baseFee + priorityFee` above `maxNetworkFee`) throws; message names the reason.
  - `checkOpeningMessage refuses a table missing a shared account`.
  - `setupBytesFromOpening round-trips` the setup bytes from a built opening.
- [ ] **Step 2:** Run `node --test packages/kit/test/opening-rules.test.mjs`. Expected: FAIL (module not found).
- [ ] **Step 3:** Create `v0.js` and `opening-rules.js` with the signatures above; move code, do not copy it: `opening.js` and `transaction.js` import from the new files. No `node:` imports and no `Buffer` in the two new files.
- [ ] **Step 4:** Run `npm test` in `packages/kit` and `node --test packages/kit/test/opening-rules.test.mjs`. Expected: all pass (the 155 existing kit tests unchanged).
- [ ] **Step 5:** Add both files to `KIT_SHARED`; run `node scripts/page.mjs copy`, `hashes`, `check` in `apps/approval-page`, then `node integrations/hermes/scripts/verifier.mjs copy` and `check`, and `npm test` in `apps/approval-page`. Expected: all pass.
- [ ] **Step 6: Commit** `Move the opening rules into browser-safe kit files`.

### Task 2: Plugin: shared agent table, setup invitations, link fix

**Files:**
- Modify: `packages/kit/src/opening.js` (add `prepareAgentTable`), `integrations/hermes/agent-vault/bridge.mjs`, `tools.py`, `plugin.yaml`, `README.md`
- Test: `integrations/hermes/test/bridge.test.mjs`, `integrations/hermes/test/test_plugin.py`

**Interfaces:**
- Consumes: `sharedTableAccounts` (Task 1).
- Produces:
  - `prepareAgentTable({ agent, mints: string[], rpc, url, stateDir }): Promise<{ lookupTable: string, addresses: string[] }>` (creates or extends one table per agent; state file `tables/agent-<network>-<agent>.json`; same resume rules as `prepareTable`)
  - Bridge tool `agent-table` → Hermes tool `agent_vault_agent_table` (args: `starter_mints: string[]`, at most 8): returns `{ lookupTable, addresses }`.
  - Bridge tool `invite` → Hermes tool `agent_vault_invite` (args: `amount_sol: string`, `starter_mints: string[]`, `token_list: 'fixed' | 'expandable'`): runs `verifyRelease` as `prepare` does (no link if any check fails); makes or reuses the agent table; writes `invitations/<salt hex>.json` = `{ salt, agent, table, mints, mode, amount, issuedAt, expiresAt, used: false }`; returns `{ link, invitation: { id, expiresAt }, followUp: { tool: 'agent_vault_find_vault', everySeconds: 60, forMinutes: 30, message: 'Your vault is open.' } }`.
  - Link shape: `<origin>/setup/#do=open&agent=<address>&table=<address>&salt=<base64url 32 bytes>&amount=<lamports>&mints=<comma list>&mode=<fixed|expandable>`.
  - `prepare` link fix: `setup=<base64url part of the settings code>`.

- [ ] **Step 1: Write the failing tests** (bridge, simulated network):
  - `agent table holds the shared accounts`: `addresses` equals `sharedTableAccounts(agent, mints)`; a second call with the same mints reuses the table and spends nothing.
  - `invite makes a link and records the invitation`: link parses to the shape above; the invitation file exists with `expiresAt - issuedAt === 86400`; no `rpc` and no cap parameters in the link.
  - `invite refuses`: more than 8 mints; wrapped SOL as a mint; amount below `V.X`; a failed release check (no link, invitation file not written).
  - `prepare link carries only the base64url part`: `new URLSearchParams(link.split('#')[1]).get('setup')` equals the settings code's third field.
  - Python: the two new tools are registered and listed in `provides_tools`.
- [ ] **Step 2:** Run `node --test integrations/hermes/test/*.test.mjs` and `python3 -m unittest discover -s integrations/hermes/test -p 'test_*.py'`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement `prepareAgentTable`, the two bridge tools, their `tools.py` entries (both need the key) and `plugin.yaml` entries; add the setting `refund_topup_lamports` (int, default 5000000) to `config_schema` now (used in Task 3). Fix the `prepare` link.
- [ ] **Step 4:** Rerun both test commands and `npm test` in `packages/kit`. Expected: PASS. Run `verifier.mjs copy` and `check`.
- [ ] **Step 5:** Check how a Hermes agent schedules a job (`hermes tools list` and the cron tool's description) and write the README's "After sending a setup link" paragraph telling the agent to schedule `agent_vault_find_vault` per `followUp`; README tool list and disclosures updated (new state files, new RPC reads).
- [ ] **Step 6: Commit** `Add the shared agent table and phone setup invitations to the plugin`.

### Task 3: Plugin: find the opened vault, top up and refill the refund key

**Files:**
- Modify: `integrations/hermes/agent-vault/bridge.mjs`, `tools.py`, `plugin.yaml`, `README.md`
- Test: `integrations/hermes/test/bridge.test.mjs`, `integrations/hermes/test/e2e/e2e.test.mjs` (new phone-path case)

**Interfaces:**
- Consumes: `setupBytesFromOpening` (Task 1); invitation files (Task 2); `checkVault` (kit).
- Produces:
  - Bridge tool `find` → Hermes tool `agent_vault_find_vault` (no args, never waits): reads `getSignaturesForAddress(agent)` (finalized, newest 50, skipping signatures in `seen.json`), decodes each tag-29 instruction to the release's program, and accepts a vault only if: its salt is an unexpired, unused invitation id; agent is this agent; mints and mode equal the invitation's; caps and agent fee equal `manifest.defaults`; `checkVault` says `confirmed`. Then marks the invitation used, writes `vaults/<vault>.json` = `{ settings, openSignature, refundKey, lastTopUpAt }`, sends `refund_topup_lamports` to the refund key once. Returns `{ found: [{ vault, settings, openSignature, sourceWallet, toppedUp }], pendingInvitations: number }`.
  - `propose` gains a refill: if `vaults/<vault>.json` exists, the refund key holds less than 30,000 lamports and `lastTopUpAt` is over 24 hours ago, send `refund_topup_lamports` first; result gains `refundTopUp: { sent: boolean, lamports: string }`.

- [ ] **Step 1: Write the failing tests** (simulated network):
  - `finds its own vault`: an opening built from an issued invitation → `found[0].vault` correct, invitation marked used, one top-up transfer of 5,000,000 lamports to the refund key.
  - `ignores strangers`: openings naming this agent with (a salt never issued, an expired invitation, different mints, a cap above the default, a used invitation) → `found` empty and the agent's lamports unchanged.
  - `does not top up twice`: a second `find` → no transfer.
  - `refills only when low and once a day`: refund key at 29,999 lamports and last top-up 25 h ago → transfer; at 30,000 → none; at 29,999 and 23 h ago → none.
- [ ] **Step 2:** Run `node --test integrations/hermes/test/bridge.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement the `find` tool, its `tools.py` entry (needs the key) and `plugin.yaml` entry, and the refill in `propose`.
- [ ] **Step 4:** Rerun; then add the e2e case in `e2e.test.mjs` (local validator): agent table → invite → an opening built with `buildOpening` from the link's values and the test passkey, signed by a throwaway wallet → `find` confirms it and the refund key receives 5,000,000 lamports. Run `integrations/hermes/test/e2e/run.sh`. Expected: PASS (both the existing and the new case).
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
  - `setup-core.js`: `parseOpenLink(params: URLSearchParams, { programId }): { agent, table, salt: Uint8Array, amount: bigint, mints: string[], mode: 'fixed' | 'expandable' }` (refuses: salt not 32 bytes, amount below `V.X`, more than 8 or repeated mints, wrapped SOL listed, unknown mode); `buildOpenSetup({ link, passkey, refundAddress, network }): Uint8Array` (as kit `buildSetup` with `DEFAULTS`, the link's mints and mode, and `link.salt` as the salt).
  - Redirect link for Phantom: `<origin>/setup/?flow=<flow id>` (the page reads `location.search` on load and resumes that flow).
  - Under `Details` once the vault is open: `Save a copy of the refund key` (shows it once as base58, never a step), and on any setup page load `Restore refund key` (a box that accepts a key only if its address equals the vault's recorded refund key, then `saveRefundKey`-equivalent via `promoteRefundKey`).

- [ ] **Step 1: Write the failing unit tests** for `parseOpenLink` (each refusal above, and a good link) and `buildOpenSetup` (`readSetup` of the result has the link's salt, agent, mints, mode, the refund address and `DEFAULTS` caps).
- [ ] **Step 2: Write the failing e2e test** `open-phone.test.mjs` (local validator via `test/e2e/env.mjs`; Playwright virtual authenticator; a fake Phantom on `page.route('https://phantom.app/ul/v1/**')` that decrypts, signs with a throwaway Ed25519 key, adds SetComputeUnitLimit and SetComputeUnitPrice, and answers with a redirect to `redirect_link`):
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

### Task 7: Devnet run on the owner's phone

**Files:** `docs/STATUS.md` (on `main`); throwaway pins on a local branch only.

- [ ] **Step 1:** On a local throwaway branch: set `PROGRAM_ID`, `PINNED_GENESIS`, `PAGE_RPC` in `config.js` for the devnet deployment; `hashes`; release manifest with `--origin https://<machine>.<tailnet>.ts.net`; `pin-release.mjs`. Serve and `tailscale serve` as in Task 0. Nothing from this step is pushed.
- [ ] **Step 2:** Agent side through `call_tool.py`: `agent_vault_agent_table`, `agent_vault_invite` (0.1 SOL, the devnet test mint) → send the link to the owner.
- [ ] **Step 3:** Owner on the phone: five steps. Then `agent_vault_find_vault` → `found` with the Phantom wallet; refund key topped up.
- [ ] **Step 4:** `agent_vault_propose_trade` → owner approves with one tap on the phone → `agent_vault_execute_trade` with the stand-in route → `close` with the source wallet or the passkey exit.
- [ ] **Step 5:** Record every step's result, the counts of taps and app switches, and anything not run, in `docs/STATUS.md` with the commit; leak gate; commit `Record the phone owner flow devnet run`; push `main`.
