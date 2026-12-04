# Real-device checklist

Nothing in this repository has run on a real phone. Run this list before the
approval page is locked, on devnet with throwaway vaults and no real funds,
prepared as `REAL_DEVICE_SETUP.md` describes. The pages must be pinned to a
devnet deployment and its helper, served over HTTPS at one page address, and
checked against `site.PAGE_HASHES` and `setup.PAGE_HASHES`. **Hosting them
needs the project owner's approval first.** Record pass or fail for each
device, with the browser and OS versions. Use a new vault for each device.

Devices:

- **iOS**: an iPhone with current iOS and Safari, passkey in iCloud Keychain
  (also the previous major iOS version if possible).
- **Android**: an Android phone with Chrome, passkey in Google Password Manager.
- **Password manager**: a third-party passkey manager (1Password or Bitwarden)
  on at least one of the two phones.

| # | Check | How | iOS | Android | Manager |
|---|---|---|---|---|---|
| 1 | The passkey prompt appears on the first tap and is not refused because of timing. | On a swap approval over mobile data, tap "Approve with passkey" once. Expect the prompt at once and "Done — confirmed on Solana". A `NotAllowedError`, or a second prompt, fails. | | | |
| 2 | Enrolment makes a discoverable passkey on this page address. | `/setup/#do=enrol`, create the passkey. Expect the enrolment code; the passkey appears in the device's passwords list under "Vault owner (date)". | | | |
| 3 | The browser's signed data passes the program. | Confirm, approve and withdraw once each; each ends "Done — confirmed on Solana". Capture three `clientDataJSON` samples per browser (`document.body.dataset.tx` gives the transaction to read) for the unit fixtures. | | | |
| 4 | Flags and counter are accepted. | Synced passkeys report backup flags and a zero counter: approvals still land. | | | |
| 5 | Transactions fit. | Ten approvals in a row: none ends with "Too long by a few bytes"; if one does, tapping again works. | | | |
| 6 | Choosing among several passkeys is clear. | Enrol two passkeys for the same page (two vaults). The picker shows them apart (by date); choosing the wrong one gives "This passkey is not enrolled … Nothing was sent." | | | |
| 7 | Cancel, timeout and screen lock recover. | During the prompt: cancel; let it time out; lock the screen. Each time the page says "You cancelled, or the passkey timed out. Nothing was sent." and the button works again. | | | |
| 8 | The connection policy and the frame check hold. | Remote inspector console on an approval screen: `fetch('https://example.org')` is blocked. Load the page inside an iframe on another site: it refuses to run. | | | |
| 9 | Readable and usable. | Dark mode; largest text size; 200% zoom; VoiceOver or TalkBack reads banner, sentence and consequence in order; every button can be tapped with a thumb. | | | |
| 10 | Copying works. | Tap "Copy the code" (enrolment) and paste it into a note. | | | |
| 10a | First deposit works by copy or QR. | Scan the Kit settings as text and paste into the original enrolment tab. Review the settings, show the address and tap "Copy deposit address". Paste into the wallet on the same phone. Scan the payment QR with a second device. Compare both recipients in full with the displayed address and check the test network before sending once. | | | |
| 11 | Links opened from a chat app. | Open an approval link from a chat app's in-app browser. Either the passkey works there, or the advice to open it in Safari or Chrome is visible and following it works. | | | |
| 12 | A public endpoint works from the phone. | Overview loads; an approval ends "Done — confirmed on Solana". A wrong or dead endpoint gives the page's message with what to do, not a blank page. | | | |
| 13 | Confirm the qualifying deposit signer. | Keep the setup and both receipt signatures. Open the kit's `confirm` link with `setup`, `depositSig` and `openSig`. Enter the independent endpoint. Expect "Is this the wallet you sent from?" with the **whole** address of the signer on the qualifying deposit receipt, the limits, tokens, refund key's public address and wrong-wallet warning. "Turn on your vault" works only after you type the words. The deposit address is not shown. | | | |
| 14 | Turning on, and the wrong wallet. | Turn on vault A: one tap gives one prompt and ends "Done — confirmed on Solana". It says to run `agent-vault refund-key` on your computer. On vault B, send the qualifying deposit from another wallet: the page shows that wallet and says to stop, with no way to reject it or take the money out. Do not turn it on. Its test SOL cannot be recovered. | | | |
| 15 | Local time is right. | "Approve by" shows UTC and the phone's own time, with the phone's date when it differs. | | | |
| 16 | Background and return. | Open an approval screen, switch to another app for a minute, return: the screen stays (at most a short "could not re-check" notice), and the button works after the next re-check. | | | |
| 17 | No page asks for the refund key. | Open vault A's `confirm` or `check` link, its overview and an exit link. No page asks for the refund key or connects to a wallet, and the fee box says never to paste that key. Do not paste it, not even to test this. | | | |
| 18 | A closed vault is clear. | Close vault C with `agent-vault close`. Once it is final, its `check` link and the approval page say that it is closed for good, with the whole source address. They offer no approvals. Then close vault D with a passkey exit on the approval page: expect the same, and everything goes to its source wallet. | | | |
| 19 | The wrong page, link or passkey. | At another page address, the link is refused. For each of `confirm` and `check`, remove `setup`, `depositSig` or `openSig` one at a time. Each incomplete link must fail. Adding `helper` or `program` also fails. An unavailable receipt blocks confirmation. A passkey from another vault gives "This passkey is not enrolled … Nothing was sent." A link carrying an older backup-wallet setup shows the whole warning, up to "then run setup again". | | | |
| 20 | A practice trade on a confirmed vault. | Follow the supervised swap in the [device setup guide](REAL_DEVICE_SETUP.md#7-propose-and-execute-a-supervised-practice-swap) on vault A. Check the recorded proposal on the phone, approve it with the passkey, execute with the agent key and verify the finalized balances and cleared proposal. | | | |

Keep screenshots of every failure.
