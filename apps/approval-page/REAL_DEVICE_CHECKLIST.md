# Real-device checklist

Nothing in this repository has run on a real phone. Run this list before the
approval page is locked, on devnet with a throwaway vault and no real funds,
prepared as `REAL_DEVICE_SETUP.md` describes: the pages pinned to a devnet
deployment and served over HTTPS on **two** page addresses (origins), each
checked against `site.PAGE_HASHES` and `setup.PAGE_HASHES`. Record pass or
fail for each device, with the browser and OS versions.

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
| 3 | The browser's signed data passes the program. | Activate, approve and withdraw once each; each ends "Done — confirmed on Solana". Capture three `clientDataJSON` samples per browser (`document.body.dataset.tx` gives the transaction to read) for the unit fixtures. | | | |
| 4 | Flags and counter are accepted. | Synced passkeys report backup flags and a zero counter: approvals still land. | | | |
| 5 | Transactions fit. | Ten approvals in a row: none ends with "Too long by a few bytes"; if one does, tapping again works. | | | |
| 6 | Choosing among several passkeys is clear. | Enrol two passkeys for the same page (two vaults). The picker shows them apart (by date); choosing the wrong one gives "This passkey is not enrolled … Nothing was sent." | | | |
| 7 | Cancel, timeout and screen lock recover. | During the prompt: cancel; let it time out; lock the screen. Each time the page says "You cancelled, or the passkey timed out. Nothing was sent." and the button works again. | | | |
| 8 | The connection policy and the frame check hold. | Remote inspector console on an approval screen: `fetch('https://example.org')` is blocked. Load the page inside an iframe on another site: it refuses to run. | | | |
| 9 | Readable and usable. | Dark mode; largest text size; 200% zoom; VoiceOver or TalkBack reads banner, sentence and consequence in order; every button can be tapped with a thumb. | | | |
| 10 | Copying works. | Tap "Copy the code" (enrolment) and "Copy the link for passkey N's device" (setup) and paste each into a note. | | | |
| 11 | Links opened from a chat app. | Open an approval link from a chat app's in-app browser. Either the passkey works there, or the advice to open it in Safari or Chrome is visible and following it works. | | | |
| 12 | A public endpoint works from the phone. | Overview loads; an approval ends "Done — confirmed on Solana". A wrong or dead endpoint gives the page's message with what to do, not a blank page. | | | |
| 13 | Setup end to end on two origins. | Phone 1 on origin 1, phone 2 on origin 2: create the draft and activate on phone 1, activate on phone 2. On each phone, before activating, "Which passkey does this device hold?" must say a different passkey ("This device holds passkey 1 of 2" and "… 2 of 2"). "Before you deposit" shows the deposit account only after all six checks are ticked. | | | |
| 14 | A planted passkey is caught. | Build a setup link where slot 1 is a passkey from a third device (not phone 1) on origin 1. Phone 2 activates; then phone 1 opens the link on origin 1 and taps the check: it must say "This device holds NO passkey in this configuration". | | | |
| 15 | Local time is right. | "Approve by" shows UTC and the phone's own time, with the phone's date when it differs. | | | |
| 16 | Background and return. | Open an approval screen, switch to another app for a minute, return: the screen stays (at most a short "could not re-check" notice), and the button works after the next re-check. | | | |
| 17 | A deposit arrives where the page says. | After step 13's checks, send devnet wrapped SOL to the treasury account the page shows; the overview then lists the balance in the treasury. | | | |

Keep screenshots of every failure.
