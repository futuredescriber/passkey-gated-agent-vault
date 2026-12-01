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
| 11 | Links opened from a chat app. | Open an approval link from a chat app's in-app browser. Either the passkey works there, or the advice to open it in Safari or Chrome is visible and following it works. | | | |
| 12 | A public endpoint works from the phone. | Overview loads; an approval ends "Done — confirmed on Solana". A wrong or dead endpoint gives the page's message with what to do, not a blank page. | | | |
| 13 | Deciding shows the whole truth. | Open the kit's `confirm` link and type an endpoint. Expect the **whole** address of the wallet that sent first and of the backup wallet, the limits and the tokens. "Confirm with passkey" and "Reject with passkey" work only after you choose and type the word. The deposit address is not shown. | | | |
| 14 | Confirming, and the wrong wallet. | Confirm vault A. On vault B, send the first transfer from another wallet, then reject: it starts an exit to the backup wallet, and both warnings about the backup wallet show first. Each ends "Done — confirmed on Solana". | | | |
| 15 | Local time is right. | "Approve by" shows UTC and the phone's own time, with the phone's date when it differs. | | | |
| 16 | Background and return. | Open an approval screen, switch to another app for a minute, return: the screen stays (at most a short "could not re-check" notice), and the button works after the next re-check. | | | |
| 17 | The backup test passes only for the backup wallet. | Open the `check` link of vault A and start the test. Send the amount from the backup wallet to the address saved from the kit, keeping the page open: it turns green. Reload it and start again, this time sending from another wallet: it says to stop and not add money, with that wallet's whole address. The page never shows the deposit address. Then check that a wallet app can send the exact amount, to its last digit. | | | |
| 18 | A pending recovery exit is shown. | Start vault C's recovery exit with the backup key. The `confirm` link shows its destination and deadline before you choose, with the phone's own time. Confirming cancels it. | | | |
| 19 | The wrong page, link or passkey. | At another page address, the link is refused. So is a link with `helper` or `program` added, or without `from`. A passkey from another vault gives "This passkey is not enrolled … Nothing was sent." | | | |
| 20 | A trade on an opened vault. | Approve a swap of the test token on vault A, and carry it out with the agent key. Both work. | | | |

Keep screenshots of every failure.
