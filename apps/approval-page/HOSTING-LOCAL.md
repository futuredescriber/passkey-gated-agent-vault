# Hosting the pages on your own computer

**Unaudited prototype, for test networks. Do not use it with real money.**
Nothing here has been run on macOS or with Tailscale by this project. The
script's own checks are unit tested on Linux. Every fact about macOS or
Tailscale that could not be confirmed is listed under
[Not confirmed](#not-confirmed). Read `tools/host-local.mjs` before you run
it with `sudo`. It is one file with no dependencies.

This is for an owner who wants the two passkey pages served from their own
always-on computer and reached from their phone over a private network
(Tailscale), not from a public host. The AI agent runs on the same computer.

## What you get, in short

- The served files sit in a directory only `root` can change. The server
  runs as an account that is neither `root` nor your everyday account.
- Your phone reaches them at `https://<machine>.<tailnet>.ts.net`, through
  Tailscale's `serve`. Only devices in your tailnet can open it.
- **That address is permanent for every passkey made on it.** See
  [The origin is permanent](#the-origin-is-permanent).
- **The file boundary alone does not stop a hostile agent.** If the agent
  runs as an account that may control Tailscale, it can point the same
  address at its own page. See [Who can change what the address serves](#who-can-change-what-the-address-serves).

## Prerequisites

- An always-on Mac (or Linux computer) and a phone, both in your tailnet.
- In the Tailscale admin console: MagicDNS on and HTTPS certificates on
  (Tailscale docs: "Enabling HTTPS", "Tailscale Serve").
- Node 20.11 or later, installed so that `root` owns the `node` program and
  every directory above it. The `serve` step checks this and refuses
  otherwise. A `node` from Homebrew or a version manager is usually owned
  by your everyday account, so the agent could replace it. The examples use
  `/usr/local/bin/node`.
- A pinned checkout: you know your `<program-id>` and `<genesis-hash>`.
- A second device with Node and its own clone of this repository, for the
  last check.
- For the strict setup: a separate macOS account for the agent (below).

## Steps, in order

Run these in `apps/approval-page` of your checkout.

**1. Pin the pages.**

```bash
node tools/pin.mjs --program-id <program-id> --genesis <genesis-hash>
node scripts/page.mjs check
```

Add `--page-rpc <https URL>` to the pin so the pages use your endpoint and no
link can choose another; without it every link must carry `rpc`.

A mainnet genesis hash is pinned only with `--allow-mainnet` added (see this
folder's README, "Mainnet builds"). Mainnet means real funds on an unaudited
prototype.

**2. Check the hash lists against a second device.** Your checkout is
writable by your everyday account, so the agent could have changed a page
and its hash list together. On a second device, clone the same commit, pin
with the same two values, and compare:

```bash
shasum -a 256 site.PAGE_HASHES setup.PAGE_HASHES tools/host-local.mjs
```

All three lines must be the same on both devices. (`sha256sum` on Linux.)

**3. Install, as root.** This checks `site/` and `setup/` against the hash
lists, copies them with the lists and the script into
`/usr/local/agent-vault-pages`, and checks the copy. It refuses placeholders,
symlinks, extra or changed files, and a destination that anyone but `root`
could change.

```bash
sudo /usr/local/bin/node tools/host-local.mjs install
```

It prints the SHA-256 of each hash list, in groups of eight. They are the
same digits as step 2.

**4. Serve, as an account that is not you and not root.** Pick a port and
keep it. Try it in a terminal first:

```bash
sudo -u nobody /usr/local/bin/node /usr/local/agent-vault-pages/host-local.mjs serve --port <port>
```

It listens on `127.0.0.1` only. It refuses to run as `root`, or as an
account with a login shell. Then make it start at boot: see
[Keeping the server running](#keeping-the-server-running).

**5. Print the publish commands, then run them yourself.**

```bash
node tools/host-local.mjs print --name <machine>.<tailnet>.ts.net --port <port>
```

This runs nothing. It prints the `tailscale serve` command, the checks, and
the exact origin. Run the printed commands as the account that controls
Tailscale. Use HTTPS port 443 unless you have a reason not to.

**6. Check on this computer.**

```bash
node /usr/local/agent-vault-pages/host-local.mjs verify
```

**7. Verify from the second device.** In its own pinned checkout:

```bash
node tools/host-local.mjs verify --origin https://<machine>.<tailnet>.ts.net
```

It fetches every file and compares it with that device's hash lists. Do this
from a second device because its hash lists were never within the agent's
reach, and because it sees what another device in the tailnet really gets.
It proves only what that device was sent at that moment. Run it again after
every change, and from time to time.

**8. Open the setup link on your phone.** Use the link your agent or kit
gives you, at `https://<machine>.<tailnet>.ts.net/setup/`. Under `Details`,
`About this page` shows the address, version and program. A dishonest copy
could print anything there, which is why step 7 matters.

## Keeping the server running

### Option A: a launch daemon you install yourself (recommended)

A launch daemon in `/Library/LaunchDaemons` is owned by `root`, starts at
boot before anyone logs in, and is restarted by `launchd` if it stops
(`man launchd.plist`: `UserName`, `RunAtLoad`, `KeepAlive`). Your everyday
account cannot stop or replace it without `sudo`. Create
`local.agent-vault.pages.plist` with your port:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>local.agent-vault.pages</string>
  <key>UserName</key><string>nobody</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/usr/local/agent-vault-pages/host-local.mjs</string>
    <string>serve</string>
    <string>--port</string>
    <string>PORT</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
```

```bash
sudo cp local.agent-vault.pages.plist /Library/LaunchDaemons/
sudo chown root:wheel /Library/LaunchDaemons/local.agent-vault.pages.plist
sudo chmod 644 /Library/LaunchDaemons/local.agent-vault.pages.plist
sudo launchctl bootstrap system /Library/LaunchDaemons/local.agent-vault.pages.plist
sudo launchctl print system/local.agent-vault.pages
```

These `launchctl` steps were not run by this project.

`nobody` is the simple choice. Other software also runs as `nobody`, and one
`nobody` process can stop another. A dedicated hidden account with no login
shell is better. This document gives no commands for creating one, because
none were tested.

On Linux, the same idea is a root-owned systemd unit with `User=nobody`,
`Restart=always` and the same `ExecStart` line.

### Option B: a terminal (simpler)

Run the step 4 command in a terminal and leave it open. You give up restart
after a crash or reboot. While it is not running, see port squatting below.

## What can go wrong

### Port squatting

Tailscale's `serve` forwards the address to whatever listens on
`127.0.0.1:<port>`. Any account on the computer may listen on a free port
above 1023. So if the static server is not running, a process of your
everyday account can take the port and be published in its place. While the
server is listening, a second process cannot take the same address and port.

- **Option A narrows this.** The daemon starts before login and is
  restarted. A gap remains: after a crash, `launchd` waits some seconds
  before restarting (`ThrottleInterval`, 10 by default per the manual
  page). A waiting process could take the port in that gap, and the
  daemon's restarts would then fail. The agent cannot stop the server
  itself, because it runs as another account.
- **A port below 1024 is not a fix.** On Linux it needs a privilege, and
  this server refuses to run as `root`. On recent macOS, low ports are
  reported to be open to every account. Do not rely on it.
- **No local port at all.** The open source `tailscaled` can serve a
  directory itself, as `root` (Tailscale docs: "tailscale serve command").
  The docs say this does not work in the App Store and Standalone Mac
  apps. Then there is no port to take:

  ```bash
  sudo tailscale serve --bg --https=443 --set-path / /usr/local/agent-vault-pages/site
  sudo tailscale serve --bg --https=443 --set-path /setup /usr/local/agent-vault-pages/setup
  ```

  You give up this script's server: its exact list of paths and its
  response headers (`Cache-Control: no-store`, `frame-ancestors 'none'`,
  `Cross-Origin-Opener-Policy`). The pages' own `Content-Security-Policy`
  still applies, but it cannot forbid framing. This project has not run
  these two commands. Check the result with `verify --origin`.

### Who can change what the address serves

This matters more than the files. Whoever may run the Tailscale command
line can run `tailscale serve reset` and point the same HTTPS address at
another port or page. The phone would see the same address and a valid
certificate.

- Tailscale's docs say forwarding a port needs no `root`; only serving a
  file or directory does ("tailscale serve command").
- With the App Store or Standalone Mac app, the command line belongs to
  the logged-in user. A user report in Tailscale's issue tracker says
  that, since client 1.106.3, the Standalone app allows the command line
  only to members of the `admin` group. Most everyday Mac accounts are
  administrators.
- With the open source `tailscaled`, `root` and the account named by
  `--operator` may change `serve`. Whether other accounts may is
  [not confirmed](#not-confirmed).

**So if the agent runs as your everyday account, assume it can replace the
page at the same address.** Root-owned files do not prevent that.

There is a second way in. If your everyday account is an administrator, a
hostile agent in that account can change your shell so that your next
`sudo` gives it your password. Then it is `root`.

**The real fix: run the agent under its own Standard (non-admin) macOS
account.** That account must not be the Tailscale operator and must not be
the account logged in to the Tailscale app. Then check, as that account:

```bash
tailscale serve status
```

If this shows your settings and not a permission error, treat the agent as
able to change them, and do not rely on this setup.

**Or accept the bounded risk.** With an honestly opened vault, a replaced
page still cannot move money by itself:

- Every approval needs your passkey tap on your phone.
- The program enforces the daily limit on buys, under its fixed maximum.
- Withdrawals and closing pay only the funding wallet.

A replaced page could still trick you into approving a bad trade, or adding
a bad token on an expandable vault, again and again: buys within the daily
limit, sales without one. The limit does not cap total loss over time
([architecture](../../docs/ARCHITECTURE.md#what-must-be-trusted)). It could
make you sign a lock down or an exit, which are permanent. It can read the
refund key your phone keeps for that address and close the vault, which
pays only the funding wallet. And a replaced **setup** page, used when the
vault is opened, could open it with other limits, tokens or agent than it
shows. Check a new vault with the kit before you fund it further.

### Who can read the pages

- Every device in your tailnet that your access rules allow, and people
  you shared this computer with (Tailscale docs: "Tailscale Serve"). The
  pages hold no secrets, but approval links carry trade details, and
  anyone who can open the address can load the page.
- **Funnel must stay off.** Funnel makes the address public. Check with
  `tailscale funnel status`. To make sure nobody on the computer can turn
  it on, remove the `funnel` node attribute from your tailnet policy file
  (Tailscale docs: "Tailscale Funnel").
- **The name is public.** HTTPS certificates are logged in public
  certificate-transparency logs, so `<machine>.<tailnet>.ts.net` can be
  found by anyone (Tailscale docs: "Enabling HTTPS"). Only tailnet devices
  can connect. Do not put anything private in the machine name.

### Key expiry, sleep and logout

- A device's key expires, by default after 180 days, and its connections
  stop until you log in again (Tailscale docs: "Key expiry"). The pages
  are then unreachable. The address does not change. Disable key expiry
  for this machine in the admin console, or renew in time.
- The App Store and Standalone Mac apps need a logged-in user. The open
  source `tailscaled` runs before login (Tailscale docs: "Three ways to
  run Tailscale on macOS").

### What this boundary does not protect against

- A compromised `root` account, or anyone who learns your `sudo` password.
- A compromised phone or browser. It can show one thing and sign another.
- A dishonest RPC. It can show false balances and history. Verify with a
  second RPC.
- Pinning the wrong program id. The script checks that the files match
  their hash lists, not that the program id is the one you mean.
- Access-control lists. The script checks owners and mode bits only. Look
  with `ls -lde /usr/local/agent-vault-pages`.
- Anything listed in the pages' own
  [limits](README.md#what-the-pages-can-and-cannot-be-trusted-for).

## The origin is permanent

The passkey's relying party and origin are read from the page address when
the vault is opened, and are then fixed on-chain. The program accepts only
`https://host[:port]`. If any of these change, it is a different origin:

- the machine name,
- the tailnet name (Tailscale docs: "Tailnet names and types" warn that
  switching it may break links and certificates),
- the HTTPS port.

Passkeys made on the old origin then stop working. You must close the vault
(with the refund key or the funding wallet) and open a new one. Choose the
machine name and port once. Do not rename the machine. Do not move to
another tailnet.

## Updating the pages

The origin stays the same as long as the name and port do.

1. Update the checkout, pin with the **same** program id and genesis hash,
   and repeat steps 1 and 2. A page pinned to another program cannot drive
   an existing vault.
2. `sudo /usr/local/bin/node tools/host-local.mjs install` again. The
   running server keeps serving the old files from memory until restarted.
3. Restart: `sudo launchctl kickstart -k system/local.agent-vault.pages`
   (or stop and start the terminal command).
4. Repeat steps 6 and 7.

## Stopping

Withdraw or close the vault first if you will not come back: without the
origin, the passkey cannot approve anything.

```bash
tailscale serve --https=443 http://127.0.0.1:<port> off
sudo launchctl bootout system/local.agent-vault.pages
sudo rm /Library/LaunchDaemons/local.agent-vault.pages.plist
sudo rm -r /usr/local/agent-vault-pages
```

## Not confirmed

- Whether, with the open source `tailscaled` on macOS, an `admin` group
  member who is not the operator can change `serve` without `sudo`.
- The Standalone app's `admin`-group rule comes from a user report, not
  from Tailscale's docs. The App Store app's rule was not found.
- That Tailscale's `serve` renews its certificate by itself. The docs say
  certificates last 90 days.
- That a re-login after key expiry keeps the same machine name.
- How Tailscale's own directory serving answers `/`, `/setup/` and
  `/index.html`.
- The exact text `tailscale serve status` and `tailscale funnel status`
  print.
- That recent macOS lets every account use ports below 1024.
- That macOS never lets a second account listen on an address and port
  that the server already holds. This is ordinary socket behaviour, and
  the server asks for no port sharing, but it was not tried on macOS.
- That on macOS `nobody` has the shell `/usr/bin/false`, that the official
  Node installer leaves `/usr/local/bin/node` and the directories above it
  owned by `root`, and that `/usr/local` is not group-writable.
- The `launchd` details above come from the manual page and were not run.

## What was tested

Unit tests (`test/unit/host-local.test.mjs`, Linux, Node 22): the hash
checks, the placeholder refusal, the destination checks with the current
user standing in for `root`, and the server's paths, methods, types and
headers on a temporary directory. Not tested: any run as real `root` beyond
its refusals, macOS, `launchd`, Tailscale, a phone, a passkey.
