"""The agent-vault plugin's tools.

Each tool runs bridge.mjs with Node, which runs the vault kit's own code
(copied unchanged into verifier/). This module only routes: it reads the
agent key through Hermes's secret route, passes it to that one Node process
in its environment, and turns the answer into the tool's JSON result. When
Hermes has no agent key yet, the first tool that needs one makes it (the
bridge's internal new_key) and saves it through Hermes's secret settings; a
result shows only its public address.

Nothing here approves anything. The owner approves every action with a
passkey on the vault's own pages, and the Solana program checks that
approval itself. A tool that would wait for the owner refuses to wait in
unattended runs (cron, the messaging gateway, single-query runs).
"""

import errno
import json
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path

try:
    import fcntl
except ImportError:  # Windows
    fcntl = None
    import msvcrt

PLUGIN_DIR = Path(__file__).resolve().parent
KEY_NAME = "AGENT_VAULT_AGENT_KEY"
# Optional. Jupiter's API key for route "jupiter" and the mainnet price check of a proposal: read as a
# secret, passed only to the bridge's environment.
JUPITER_KEY_NAME = "JUPITER_API_KEY"
BRIDGE = PLUGIN_DIR / "bridge.mjs"
RELEASE_DIR = PLUGIN_DIR / "release"
# Sending a transaction waits for it to finalize (about 15 seconds on a
# local validator, longer on devnet), never for the owner.
BRIDGE_TIMEOUT_SECONDS = 300
MAX_WAIT_SECONDS = 600
POLL_SECONDS = 5
CONFIG_KEYS = (
    "rpc", "page_rpc", "ic_url", "ic_root_key", "refund_topup_lamports", "min_out_floor_bps", "agent_max_lamports",
)
# Said in the trade tools' descriptions: what the mainnet guards are for, and what they are not.
_GUARDS = (
    "These guards stop a mistaken or misled agent that uses these tools; they do not stop anyone who holds "
    "the agent key and writes transactions themselves. The owner's own check of the approval card remains "
    "the control."
)
KEY_LOCK = "agent-key.lock"
KEY_RECORD = "agent-key.json"

SET_IT_YOURSELF = (
    f"Set {KEY_NAME} yourself through Hermes's secret settings (a new throwaway devnet key, as a JSON "
    "list of 64 numbers); the plugin never reads it from a key file"
)
CANNOT_SAVE = (
    "The agent key is not set, and this Hermes gives the plugin no way to save one "
    f"(hermes_cli.config.save_env_value_secure is missing). {SET_IT_YOURSELF}"
)
CANNOT_CHECK = (
    "The plugin could not check whether an agent key was already saved, so it made none (a second key "
    f"would replace the first). Start a new session (/new) and call the tool again. {SET_IT_YOURSELF}"
)
SAVE_FAILED = f"Hermes could not save the new agent key, so the plugin did not use it. {SET_IT_YOURSELF}"


def _already_made(address):
    return (
        f"This plugin already made and saved an agent key ({address}), but this session cannot see it, so it "
        "made no second key (a second key would replace the first). Start a new session (/new) and call the "
        f"tool again. {SET_IT_YOURSELF}"
    )


UNATTENDED = (
    "This waits for the owner, so it is not available in unattended runs (cron, "
    "the messaging gateway, single-query runs). Call it again without wait_seconds, "
    "or ask the owner in an interactive session."
)

_SETTINGS = {
    "type": "string",
    "description": "The vault's settings code (vault-settings-v2.<programId>.<base64url>), as in the invitation.",
}
_OPEN_SIGNATURE = {
    "type": "string",
    "description": "The signature of the finalized wallet_open transaction, from the owner.",
}
_WAIT = {
    "type": "integer",
    "minimum": 0,
    "maximum": MAX_WAIT_SECONDS,
    "description": "Seconds to keep checking until the owner has acted (0, the default, checks once). Refused in unattended runs.",
}


def _schema(name, description, properties, required=()):
    return {
        "name": name,
        "description": description,
        "parameters": {"type": "object", "properties": properties, "required": list(required)},
    }


# name -> (bridge tool, needs the agent key, schema)
TOOLS = {
    "agent_vault_info": (
        "info",
        True,
        _schema(
            "agent_vault_info",
            "Show this agent's public key, the vault release pinned in this plugin version, and the page "
            "where the owner makes a passkey. The owner runs the vault kit's setup with that public key "
            "and gives you the settings code it prints. Reads nothing from the network.",
            {},
        ),
    ),
    "agent_vault_prepare_invitation": (
        "prepare",
        True,
        _schema(
            "agent_vault_prepare_invitation",
            "Prepare a vault invitation from the owner's settings code: checks the pinned release (program "
            "bytes, upgrade authority, page files, page canister), that the settings name this agent and "
            "the release's page, then creates the setup's address lookup table (paid by the agent key). "
            "Returns the invitation and the owner's link, or the failed check and no link. Returns at once; "
            "it does not wait for the owner. Opening the vault needs the owner's passkey and wallet.",
            {
                "settings": _SETTINGS,
                "lookup_table": {"type": "string", "description": "Optional: a table this agent already made for these settings."},
            },
            ["settings"],
        ),
    ),
    "agent_vault_invite": (
        "invite",
        True,
        _schema(
            "agent_vault_invite",
            "Make the one setup link the owner opens on their phone to open a vault for this agent. Checks the "
            "pinned release first (no link if any check fails), records the invitation (its id becomes the "
            "setup's salt, valid 24 hours), and returns the link and a followUp: schedule agent_vault_find_vault "
            "as the result says, so the owner hears when the vault is open. Returns at once; it does not wait "
            "for the owner. The link carries no RPC and no daily limit: the owner sets that on the page. Tell the owner in the chat to open the vault from "
            "the result's payoutWallet, that the link opens "
            "at the result's pageAddress and that the browser's address bar should show the same.",
            {
                "payout_wallet": {
                    "type": "string",
                    "description": "The whole address of the wallet the owner will open the vault from, as the owner gave it. "
                                   "It becomes the vault's only payout wallet. Ask the owner; never guess or shorten it. "
                                   "Only a vault opened by exactly this wallet is found.",
                },
                "amount_sol": {"type": "string", "description": 'SOL the owner puts in, as a decimal string like "0.1" (at least 0.06).'},
                "starter_mints": {
                    "type": "array",
                    "items": {"type": "string"},
                    "maxItems": 8,
                    "description": "Mint addresses the vault may trade first (not wrapped SOL, no duplicates, at most 8).",
                },
                "token_list": {"type": "string", "enum": ["fixed", "expandable"], "description": "fixed: only the starter mints; expandable: the owner may add tokens later and remove them. Only the owner can choose no list at all, on the page."},
                "agent_name": {
                    "type": "string",
                    "maxLength": 24,
                    "description": "Your own name, as the owner knows you (1 to 24 letters, digits, spaces and . - _ '; "
                                   "leave it out or empty for none). Shown on the owner's pages as a label from the link, not checked.",
                },
            },
            ["payout_wallet", "amount_sol", "starter_mints", "token_list"],
        ),
    ),
    "agent_vault_find_vault": (
        "find",
        True,
        _schema(
            "agent_vault_find_vault",
            "Check whether the owner has opened a vault from one of this agent's setup links: reads the agent's "
            "own recent finalized transactions for a wallet_open that names it, and accepts a vault only if it "
            "came from an unused invitation of this agent (also one that expired before the owner opened it) "
            "with its payout wallet, mints and mode, the release's agent fee, and the kit confirms it. otherWallet lists "
            "opening transactions that used an invitation but came from another wallet: those vaults are not adopted, so "
            "tell the owner, and never pass on an address from one. Marks "
            "that invitation used and sends the vault's refund key refund_topup_lamports once, for the owner's "
            "approval fees. Returns found vaults (with the settings code and opening signature the trade tools "
            "take) and the number of unexpired invitations still open. While that number is above 0, call this "
            "before answering the owner. The other vault tools also run this check (at most once a minute, "
            "while an invitation is open) and return what it found as finder. Never waits, so it may run "
            "unattended.",
            {},
        ),
    ),
    "agent_vault_status": (
        "status",
        False,
        _schema(
            "agent_vault_status",
            "Read back a vault with the kit's own check: the finalized vault account and its wallet_open "
            "transaction against the settings. States: waiting, confirmed (with the source wallet the vault "
            "pays), or stop (something is wrong: send nothing).",
            {
                "settings": _SETTINGS,
                "open_signature": _OPEN_SIGNATURE,
                "release": {"type": "string", "description": "Optional: the invitation's release fingerprint; refused if it is not the pinned one."},
                "wait_seconds": _WAIT,
            },
            ["settings"],
        ),
    ),
    "agent_vault_close_table": (
        "close-table",
        True,
        _schema(
            "agent_vault_close_table",
            "Deactivate, then after its cooldown (about 513 slots) close, the setup's address lookup table, "
            "returning its rent to the agent key. Call again until the state is closed. Never waits.",
            {
                "settings": _SETTINGS,
                "lookup_table": {"type": "string", "description": "The table's address (or give settings to find it in this plugin's state)."},
            },
        ),
    ),
    "agent_vault_propose_trade": (
        "propose",
        True,
        _schema(
            "agent_vault_propose_trade",
            "Record one swap proposal in a trading sleeve of a confirmed vault (record_proposal, signed by the agent "
            "key). The treasury (sleeve 0), where the owner's money arrives, never trades: move money to a trading "
            "sleeve with agent_vault_propose_move first. The "
            "owner must approve it with a passkey on the approval page before it can be carried out. "
            "Amounts are in the mints' base units. For a vault found by agent_vault_find_vault, it first "
            "refills the refund key when it holds under its rent-exempt minimum plus 30,000 lamports, at most "
            "once a day; a refill that cannot be made is reported and never stops the proposal. It checks the "
            "release's page first and makes no proposal if that fails. When you send the owner the approval link, "
            "tell them in the chat that it opens at the result's pageAddress and that the browser's address bar "
            "should show the same. "
            "The result's watch.command waits for the approval. Before you reply with the link (the reply "
            "ends your turn), start it with the terminal tool in the background with notify on exit, and "
            "tell the owner you will carry the trade out as soon as they approve. When it reports approval, "
            "call agent_vault_execute_trade at once, without asking the owner. If watch is null, or the "
            "watcher cannot be started, or it ends without reporting approval (exit 2, 3 or 4), ask the "
            "owner to say when they have approved, or offer a new proposal if it expired or was replaced. "
            "On mainnet it first asks Jupiter's hosted API for a quote of the same mints and amount and makes "
            "no proposal unless min_out is at least the floor (the plugin setting min_out_floor_bps of the "
            "quoted output, default 97%) and at most the output Jupiter guarantees after 50 bps of slippage; "
            "with no quote, no proposal. The result's priceCheck (expectedOut, floor, quotedPrice, minOutPrice) "
            "is the quote used: state it to the owner with the approval link. " + _GUARDS,
            {
                "settings": _SETTINGS,
                "open_signature": _OPEN_SIGNATURE,
                "sleeve": {"type": "integer", "minimum": 1, "maximum": 3, "description": "The trading sleeve (default 1)."},
                "input_mint": {"type": "string"},
                "output_mint": {"type": "string"},
                "amount": {"type": "string", "description": "Exact input amount, base units."},
                "min_out": {"type": "string", "description": "Smallest output the vault must receive, base units."},
                "approve_within_seconds": {"type": "integer", "minimum": 60, "maximum": 1800},
            },
            ["settings", "open_signature", "input_mint", "output_mint", "amount", "min_out"],
        ),
    ),
    "agent_vault_propose_move": (
        "propose-move",
        True,
        _schema(
            "agent_vault_propose_move",
            "Propose moving SOL or USDC between two sleeves of a confirmed vault, for example from the treasury "
            "(sleeve 0), where the owner's money arrives, to trading sleeve 1. Nothing leaves the vault. The daily limit "
            "does not count moves: the owner's approval is their only check, so say plainly to the owner how much moves "
            "and between which sleeves. The result, the link, and how to wait for the approval are the same as "
            "agent_vault_propose_trade's. Once approved, call agent_vault_execute_trade without a route.",
            {
                "settings": _SETTINGS,
                "open_signature": _OPEN_SIGNATURE,
                "from_sleeve": {"type": "integer", "minimum": 0, "maximum": 3, "description": "0 is the treasury."},
                "to_sleeve": {"type": "integer", "minimum": 0, "maximum": 3},
                "asset": {"type": "string", "enum": ["SOL", "USDC"], "description": "What to move: wrapped SOL or USDC."},
                "amount": {"type": "string", "description": "Exact amount, base units (lamports, or millionths of a USDC)."},
                "approve_within_seconds": {"type": "integer", "minimum": 60, "maximum": 1800},
            },
            ["settings", "open_signature", "from_sleeve", "to_sleeve", "asset", "amount"],
        ),
    ),
    "agent_vault_trade_status": (
        "trade-status",
        True,
        _schema(
            "agent_vault_trade_status",
            "Show the vault's current proposal, a trade or a move: none, pending (waiting for the owner's passkey), or "
            "approved (with the time by which it must be carried out).",
            {"settings": _SETTINGS, "open_signature": _OPEN_SIGNATURE, "wait_seconds": _WAIT},
            ["settings", "open_signature"],
        ),
    ),
    "agent_vault_execute_trade": (
        "execute",
        True,
        _schema(
            "agent_vault_execute_trade",
            "Carry out the owner-approved proposal. A move between sleeves takes no route: leave it out. A trade "
            "needs one, and is one transaction: begin_swap, the route, "
            "finish_swap. The program cancels it unless the vault receives at least the approved minimum. "
            "route is one of three forms. (1) A list of instructions from a router, each "
            "{programId, accounts: [{address, signer, writable}], data (base64)}: sent as a legacy transaction. "
            "(2) An object {instructions: [...], lookupTables: [table addresses], computeUnitLimit: n}: sent as a "
            "v0 transaction with those address lookup tables (read from the chain) and that compute-unit limit "
            "(at most 1400000). (3) The string \"jupiter\": the plugin asks Jupiter's hosted API to build a route "
            "for exactly the approved mints and amount, refuses it unless Jupiter's guaranteed minimum is at "
            "least the approved min_out, and sends it as v0. Jupiter is a third party: the owner's approved "
            "min_out is the only protection against its route. In every form at most 16 instructions, none may "
            "call the vault program, and only the agent key can sign. The trade is sent once; if it fails or "
            "expires, nothing is sent again. On mainnet only route \"jupiter\" is accepted, and the trade is "
            "refused while the agent key holds more than the plugin setting agent_max_lamports (default "
            "50000000, 0.05 SOL), because the agent key signs the whole swap and a route can spend its SOL. "
            + _GUARDS,
            {
                "settings": _SETTINGS,
                "open_signature": _OPEN_SIGNATURE,
                "route": {
                    "description": "A list of route instructions, an object {instructions, lookupTables, "
                    "computeUnitLimit}, or the string \"jupiter\".",
                    "anyOf": [
                        {"type": "array", "items": {"type": "object"}},
                        {
                            "type": "object",
                            "properties": {
                                "instructions": {"type": "array", "items": {"type": "object"}},
                                "lookupTables": {"type": "array", "items": {"type": "string"}, "maxItems": 16},
                                "computeUnitLimit": {"type": "integer", "minimum": 1, "maximum": 1400000},
                            },
                            "required": ["instructions"],
                        },
                        {"type": "string", "enum": ["jupiter"]},
                    ],
                },
                "slippage_bps": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 300,
                    "description": "Only with route \"jupiter\": the slippage asked of Jupiter, in basis points "
                    "(1 to 300, default 50). The approved min_out still decides: a build that guarantees less is refused.",
                },
            },
            ["settings", "open_signature"],
        ),
    ),
}


class ToolFailure(Exception):
    pass


# msvcrt.locking errors that mean another process holds the lock
_LOCK_BUSY = {getattr(errno, "EDEADLOCK", errno.EDEADLK), errno.EACCES}


class _KeyLock:
    """An exclusive lock on a file in the plugin's data folder, across threads and processes.

    The file stays empty: it only orders the processes that might make a key.
    """

    def __init__(self, path):
        self._path = Path(path)

    def __enter__(self):
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._file = open(self._path, "a+b")
        try:
            if fcntl is not None:
                fcntl.flock(self._file.fileno(), fcntl.LOCK_EX)
            else:
                self._file.seek(0)
                while True:
                    try:
                        msvcrt.locking(self._file.fileno(), msvcrt.LK_LOCK, 1)
                        break
                    except OSError as e:  # LK_LOCK gives up after about 10 seconds; keep waiting
                        if e.errno not in _LOCK_BUSY:
                            raise
        except BaseException:
            self._file.close()
            raise
        return self

    def __exit__(self, *exc):
        try:
            if fcntl is not None:
                fcntl.flock(self._file.fileno(), fcntl.LOCK_UN)
            else:
                self._file.seek(0)
                msvcrt.locking(self._file.fileno(), msvcrt.LK_UNLCK, 1)
        finally:
            self._file.close()


def _write_record(path, address):
    """Records that this plugin made and saved a key: its public address, never the key."""
    temp = path.with_name(path.name + ".tmp")
    temp.write_text(json.dumps({"address": address}) + "\n")
    os.replace(temp, path)


def _recorded_address(path):
    try:
        address = json.loads(path.read_text()).get("address")
    except (OSError, ValueError, AttributeError):
        address = None
    return address if isinstance(address, str) and address else "address unreadable"


class VaultTools:
    """The tools, given Hermes's secret and config routes.

    get_secret(name) and get_config(key) are Hermes's own; unattended() says
    whether this run has no one to wait for. save_secret(name, value) saves a
    secret through Hermes (None: the plugin cannot make its own key), and
    reread_secret(name) reads one again after another call may have saved it
    (default: get_secret). release_dir is the plugin's own release/ folder:
    tests may pass another, nothing at runtime does.
    """

    def __init__(self, get_secret, get_config, unattended, *, save_secret=None, reread_secret=None,
                 release_dir=RELEASE_DIR, state_dir=None, data_dir=None, sleep=time.sleep, clock=time.monotonic):
        self._get_secret = get_secret
        self._save_secret = save_secret
        self._reread_secret = reread_secret or get_secret
        self._call = threading.local()  # what the current call did: its generated key's address
        self._get_config = get_config
        self._unattended = unattended
        self._release_dir = Path(release_dir)
        self._state_dir = state_dir
        self._data_dir = data_dir
        self._sleep = sleep
        self._clock = clock

    # ------------------------------------------------------------ the bridge

    def _node(self):
        node = shutil.which("node")
        if not node:
            raise ToolFailure("Node.js 20.19 or later is needed, and node is not on the PATH")
        return node

    def _config(self):
        config = {}
        for key in CONFIG_KEYS:
            value = self._get_config(key)
            if value not in (None, ""):
                config[key] = str(value)
        if self._state_dir is not None:
            config["state_dir"] = str(self._state_dir() if callable(self._state_dir) else self._state_dir)
        if self._data_dir is not None:
            config["data_dir"] = str(self._data_dir() if callable(self._data_dir) else self._data_dir)
        # A real boolean, and only when the setting is exactly true: the bridge accepts nothing else.
        if self._get_config("allow_mainnet") is True:
            config["allow_mainnet"] = True
        return config

    def _data_path(self):
        if self._data_dir is None:
            raise ToolFailure(f"The plugin has no data folder, so it cannot make an agent key. {SET_IT_YOURSELF}")
        return Path(self._data_dir() if callable(self._data_dir) else self._data_dir)

    def _new_key(self):
        """A new key from the bridge, as (key file text, address). The text is only ever saved."""
        made = self._run({"tool": "new_key"}, {"PATH": os.environ.get("PATH", "")})
        key, address = (made or {}).get("key"), (made or {}).get("address")
        if not (isinstance(key, list) and len(key) == 64 and all(type(b) is int and 0 <= b <= 255 for b in key)
                and isinstance(address, str) and address):
            raise ToolFailure("The kit made a key in an unexpected form, so none was saved")
        return json.dumps(key, separators=(",", ":")), address

    def _agent_key(self):
        """The agent key from Hermes; on first use, a new one, made once and saved through Hermes.

        Under the lock, a key is made only when the re-read worked and found none, and no earlier
        call has recorded making one (the record holds the public address only). Otherwise the
        call fails: a second key would replace the first in Hermes's settings.
        """
        key = self._get_secret(KEY_NAME)
        if key:
            return key
        if self._save_secret is None:
            raise ToolFailure(CANNOT_SAVE)
        data = self._data_path()
        record = data / KEY_RECORD
        with _KeyLock(data / KEY_LOCK):
            # Another call may have made and saved one while this call waited.
            try:
                key = self._reread_secret(KEY_NAME)
            except ToolFailure:
                raise
            except Exception:
                raise ToolFailure(CANNOT_CHECK) from None
            if key:
                return key
            if record.exists():
                raise ToolFailure(_already_made(_recorded_address(record)))
            text, address = self._new_key()
            try:
                self._save_secret(KEY_NAME, text)
            except ToolFailure:
                raise
            except Exception:
                raise ToolFailure(SAVE_FAILED) from None  # a fixed message: no form of the key can leak
            try:
                _write_record(record, address)
            except OSError:
                raise ToolFailure(
                    f"The new agent key ({address}) was saved, but the plugin could not record it in its data "
                    "folder. Start a new session (/new) and call the tool again"
                ) from None
            try:
                saved = self._reread_secret(KEY_NAME)
            except Exception:
                saved = None
        # Hermes publishes a saved secret to this process at once; if this turn's secret view
        # still lacks it, this call uses the key it has just saved, and later calls read it.
        key = saved or text
        if key == text:
            self._call.generated = address
        return key

    def _bridge(self, tool, args, needs_key):
        env = {"PATH": os.environ.get("PATH", "")}
        if needs_key:
            env[KEY_NAME] = self._agent_key()
        # Only the two calls that may ask Jupiter: a jupiter route, and a proposal (its mainnet price check).
        if tool == "propose" or (tool == "execute" and args.get("route") == "jupiter"):
            jupiter_key = self._get_secret(JUPITER_KEY_NAME)
            if isinstance(jupiter_key, str) and jupiter_key.strip():
                env[JUPITER_KEY_NAME] = jupiter_key.strip()
        request = {"tool": tool, "args": args, "config": self._config(), "releaseDir": str(self._release_dir)}
        return self._run(request, env)

    def _run(self, request, env):
        try:
            done = subprocess.run(
                [self._node(), str(BRIDGE)],
                input=json.dumps(request),
                capture_output=True,
                text=True,
                timeout=BRIDGE_TIMEOUT_SECONDS,
                env=env,
                cwd=str(PLUGIN_DIR),
                check=False,
            )
        except subprocess.TimeoutExpired:
            raise ToolFailure(
                f"The kit gave no answer within {BRIDGE_TIMEOUT_SECONDS} seconds. A transaction it sent may "
                "still land: check the vault or trade state first (agent_vault_status or agent_vault_trade_status). "
                "A trade sent earlier is recorded, so executing again sends nothing new while it may still land"
            ) from None
        lines = [line for line in done.stdout.splitlines() if line.strip()]
        try:
            answer = json.loads(lines[-1])
        except (IndexError, ValueError):
            raise ToolFailure(f"The kit gave no answer (exit code {done.returncode})") from None
        if not answer.get("ok"):
            raise ToolFailure(str(answer.get("error", "unknown error")))
        return answer["result"]

    # ------------------------------------------------------------ waiting

    def _wait(self, args):
        try:
            seconds = int(args.pop("wait_seconds", 0) or 0)
        except (TypeError, ValueError):
            raise ToolFailure("wait_seconds must be a whole number") from None
        if seconds < 0 or seconds > MAX_WAIT_SECONDS:
            raise ToolFailure(f"wait_seconds must be from 0 to {MAX_WAIT_SECONDS}")
        if seconds and self._unattended():
            raise ToolFailure(UNATTENDED)
        return seconds

    def _poll(self, tool, args, needs_key, seconds, still_waiting):
        end = self._clock() + seconds
        while True:
            result = self._bridge(tool, args, needs_key)
            if not still_waiting(result) or self._clock() >= end:
                result["waitedForOwner"] = bool(seconds)
                return result
            self._sleep(min(POLL_SECONDS, max(0.0, end - self._clock())))

    # ------------------------------------------------------------ tools

    def call(self, name, args):
        """Runs one tool; returns its result, or raises ToolFailure."""
        if name not in TOOLS:
            raise ToolFailure(f"Unknown tool {name}")
        self._call.generated = None
        result = self._tool(name, args)
        if self._call.generated and isinstance(result, dict):
            # The public address only, so the agent can tell the owner which key it made.
            result["agentKeyGenerated"] = self._call.generated
        return result

    def _tool(self, name, args):
        tool, needs_key, _ = TOOLS[name]
        args = dict(args or {})
        if name == "agent_vault_status":
            seconds = self._wait(args)
            return self._poll(tool, args, needs_key, seconds, lambda r: r.get("state") == "waiting")
        if name == "agent_vault_trade_status":
            seconds = self._wait(args)
            return self._poll(tool, args, needs_key, seconds, lambda r: r.get("proposal", {}).get("state") == "pending")
        return self._bridge(tool, args, needs_key)

    def handler(self, name):
        """A Hermes tool handler: always returns a JSON string, never raises."""

        def handle(args, **_):
            try:
                return json.dumps({"ok": True, "result": self.call(name, args)})
            except ToolFailure as e:
                return json.dumps({"ok": False, "error": str(e)})
            except Exception as e:  # a handler never raises
                return json.dumps({"ok": False, "error": f"{type(e).__name__}: the tool failed"})

        return handle
