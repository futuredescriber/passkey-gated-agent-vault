# Real-device checklist

An iPhone (Safari + Face ID + Phantom) has been exercised on devnet in
throwaway test runs (recorded in [HISTORY.md](../../docs/HISTORY.md)), but the
full cross-device checklist below has not been completed. Run this list before
the approval page is locked, on devnet with throwaway vaults and no real funds,
prepared as [REAL_DEVICE_SETUP.md](REAL_DEVICE_SETUP.md) describes. The pages
must be pinned to a devnet deployment (`--program-id` and `--genesis`), served
over HTTPS at one origin, and verified against `site.PAGE_HASHES` and
`setup.PAGE_HASHES`. **Hosting them needs the project owner's approval first.**
Record pass or fail for each device, with the browser and OS versions. Use a
new vault for each device.

Devices:

- **iOS**: an iPhone with current iOS and Safari, passkey in iCloud Keychain
  (also the previous major iOS version if possible). Note: iOS passkeys
  require real Safari, not a wallet app's in-app browser.
- **Android**: an Android phone with Chrome, passkey in Google Password Manager.
- **Password manager**: a third-party passkey manager (1Password or Bitwarden)
  on at least one of the two phones.

| # | Check | How | iOS | Android | Manager |
|---|---|---|---|---|---|
| 1 | The passkey prompt appears on the first tap and is not refused because of timing. | On a swap approval over mobile data, tap "Approve with Face ID" (or passkey button) once. Expect the prompt at once and confirmation (full "Done — confirmed on Solana" under Details). A `NotAllowedError`, or a second prompt, fails. | | | |
| 2 | Enrolment makes a discoverable passkey on this page origin. | `/setup/#do=enrol`, create the passkey. Expect the `vault-passkey:...` enrolment code; the passkey appears in the device's passwords list under "Vault owner (date)". | | | |
| 3 | The browser's signed data passes the program. | Sign `wallet_open` (`#do=wallet-open`), `approve`, and `withdraw` once each; each lands on devnet. Capture three `clientDataJSON` samples per browser (`proof.json` and `document.body.dataset.tx`) for the unit fixtures. | | | |
| 4 | Flags and counter are accepted. | Synced passkeys report backup flags and a zero counter: opening and approvals still land. | | | |
| 5 | Transactions fit. | Open an 8-starter vault (`wallet_open` v0 + ALT) and run ten approvals in a row: none exceeds the 1,232-byte limit or ends with "Too long by a few bytes"; if an approval does, tapping again works. | | | |
| 6 | Choosing among several passkeys is clear. | Enrol two passkeys for the same origin (two vaults). The picker tells them apart (by date); choosing the wrong one on `#do=wallet-open` or approval gives "This passkey is not enrolled … Nothing was sent." | | | |
| 7 | Cancel, timeout, and screen lock recover. | During the prompt: cancel; let it time out; lock the screen. Each time the page says "You cancelled, or the passkey timed out. Nothing was sent." and the button works again. | | | |
| 8 | The connection policy and frame check hold. | Remote inspector console on an approval screen: `fetch('https://example.org')` is blocked. Load the page inside an iframe on another site: it refuses to run. | | | |
| 9 | Readable and usable. | Dark mode; largest text size; 200% zoom; VoiceOver or TalkBack reads banner, sentence, and consequence in order; every button can be tapped with a thumb. | | | |
| 10 | Copying works. | Tap "Copy the code" on `#do=enrol` and copy/download `proof.json` on `#do=wallet-open`. | | | |
| 11 | Offline `#do=wallet-open` proof signing works and refuses bad inputs. | With airplane mode or network inspector open, paste a valid `vault-settings-v2` code, funding wallet, and amount >= 0.06 SOL: zero network requests occur, every setting and wallet warning is shown, and `proof.json` passes `agent-vault check-opening`. Confirm `vault-settings-v1`, wrong program ID, mainnet genesis, and below-minimum amounts are refused before prompting the passkey. | | | |
| 12 | Links opened from a chat app. | Open an approval or `#do=wallet-open` link from a chat app's in-app browser. Either the passkey works there, or the advice to open it in Safari or Chrome is visible and following it works. | | | |
| 13 | A public devnet endpoint works from the phone. | Overview and `#do=check` load; an approval ends "Done — confirmed on Solana". A wrong or dead endpoint gives the page's error message with what to do, not a blank page. | | | |
| 14 | `#do=check` verifies the finalized wallet opening. | After `wallet_open` finalizes on devnet, open the kit's `#do=check` link (`setup` + `openSig`) on the phone and enter an independent devnet RPC. Expect the **whole** funding/source wallet address, limits, tokens, refund key's public address, and instruction to run `agent-vault refund-key` on your computer. | | | |
| 15 | Local time is right. | "Approve by" shows UTC and the phone's own time, with the phone's date when it differs. | | | |
| 16 | Background and return. | Open an approval screen, switch to another app for a minute, return: the screen stays (at most a short "could not re-check" notice), and the button works after the next re-check. | | | |
| 17 | Kit screens and approval screens never ask for the refund key or connect to a wallet. | Open `#do=wallet-open`, `#do=check`, overview, and an exit link. None of those screens asks for the refund key or connects to a wallet, and the fee box warns never to paste that key (only `#do=open` connects to Phantom/Wallet Standard, and only `#do=restore` takes a saved refund key). Do not paste a refund key into a fee box, not even to test this. | | | |
| 18 | A closed vault is clear. | Close vault C with `agent-vault close`. Once finalized, `#do=check` and the approval page say it is closed for good with the whole source address and offer no approvals. Then close vault D with a passkey exit on the approval page: expect the same, and everything goes to its source wallet. | | | |
| 19 | Wrong origin, link, or passkey is refused. | At another origin, links are refused. Removing `setup` or `openSig` from `#do=check`, opening legacy `#do=confirm` or `#do=setup`, or adding `helper` or `program` parameters all fail before sending anything. A passkey from another vault gives "This passkey is not enrolled … Nothing was sent." | | | |
| 20 | A practice trade on an opened vault. | Follow the supervised swap in [REAL_DEVICE_SETUP.md](REAL_DEVICE_SETUP.md#7-propose-and-execute-a-supervised-practice-swap) on vault A. Check the recorded proposal on the phone, approve it with the passkey, execute with the agent key, and verify the finalized balances and cleared proposal. | | | |

Keep screenshots of every failure.
