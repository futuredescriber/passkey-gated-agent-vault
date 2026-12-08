"""The agent-vault plugin's tools.

Each tool runs bridge.mjs with Node, which runs the vault kit's own code
(copied unchanged into verifier/). This module only routes: it reads the
agent key through Hermes's secret route, passes it to that one Node process
in its environment, and turns the answer into the tool's JSON result.

Nothing here approves anything. The owner approves every action with a
passkey on the vault's own pages, and the Solana program checks that
approval itself. A tool that would wait for the owner refuses to wait in
unattended runs (cron, the messaging gateway, single-query runs).
"""

import json
import os
import shutil
import subprocess
import time
from pathlib import Path

PLUGIN_DIR = Path(__file__).resolve().parent
KEY_NAME = "AGENT_VAULT_AGENT_KEY"
BRIDGE = PLUGIN_DIR / "bridge.mjs"
RELEASE_DIR = PLUGIN_DIR / "release"
# Sending a transaction waits for it to finalize (about 15 seconds on a
# local validator, longer on devnet), never for the owner.
BRIDGE_TIMEOUT_SECONDS = 300
MAX_WAIT_SECONDS = 600
POLL_SECONDS = 5
CONFIG_KEYS = ("rpc", "page_rpc", "ic_url", "ic_root_key", "refund_topup_lamports")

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
            "for the owner. The link carries no RPC and no caps. Tell the owner in the chat that the link opens "
            "at the result's pageAddress and that the browser's address bar should show the same.",
            {
                "amount_sol": {"type": "string", "description": 'SOL the owner puts in, as a decimal string like "0.1" (at least 0.06).'},
                "starter_mints": {
                    "type": "array",
                    "items": {"type": "string"},
                    "maxItems": 8,
                    "description": "Mint addresses the vault may trade first (not wrapped SOL, no duplicates, at most 8).",
                },
                "token_list": {"type": "string", "enum": ["fixed", "expandable"], "description": "fixed: only the starter mints; expandable: the owner may add tokens later."},
            },
            ["amount_sol", "starter_mints", "token_list"],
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
            "with its mints and mode, the release's default caps and agent fee, and the kit confirms it. Marks "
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
            "Record one swap proposal in a confirmed vault (record_proposal, signed by the agent key). The "
            "owner must approve it with a passkey on the approval page before it can be carried out. "
            "Amounts are in the mints' base units. For a vault found by agent_vault_find_vault, it first "
            "refills the refund key when it holds under its rent-exempt minimum plus 30,000 lamports, at most "
            "once a day; a refill that cannot be made is reported and never stops the proposal. It checks the "
            "release's page first and makes no proposal if that fails. When you send the owner the approval link, "
            "tell them in the chat that it opens at the result's pageAddress and that the browser's address bar "
            "should show the same.",
            {
                "settings": _SETTINGS,
                "open_signature": _OPEN_SIGNATURE,
                "input_mint": {"type": "string"},
                "output_mint": {"type": "string"},
                "amount": {"type": "string", "description": "Exact input amount, base units."},
                "min_out": {"type": "string", "description": "Smallest output the vault must receive, base units."},
                "approve_within_seconds": {"type": "integer", "minimum": 60, "maximum": 1800},
            },
            ["settings", "open_signature", "input_mint", "output_mint", "amount", "min_out"],
        ),
    ),
    "agent_vault_trade_status": (
        "trade-status",
        True,
        _schema(
            "agent_vault_trade_status",
            "Show the vault's current proposal: none, pending (waiting for the owner's passkey), or "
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
            "Carry out the owner-approved proposal in one transaction: begin_swap, the route given, "
            "finish_swap. The program cancels it unless the vault receives at least the approved minimum. "
            "This plugin has no router: route is the list of instructions from one, each "
            "{programId, accounts: [{address, signer, writable}], data (base64)}; only the agent key can sign.",
            {
                "settings": _SETTINGS,
                "open_signature": _OPEN_SIGNATURE,
                "route": {"type": "array", "items": {"type": "object"}},
            },
            ["settings", "open_signature", "route"],
        ),
    ),
}


class ToolFailure(Exception):
    pass


class VaultTools:
    """The tools, given Hermes's secret and config routes.

    get_secret(name) and get_config(key) are Hermes's own; unattended() says
    whether this run has no one to wait for. release_dir is the plugin's own
    release/ folder: tests may pass another, nothing at runtime does.
    """

    def __init__(self, get_secret, get_config, unattended, *, release_dir=RELEASE_DIR,
                 state_dir=None, data_dir=None, sleep=time.sleep, clock=time.monotonic):
        self._get_secret = get_secret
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
        return config

    def _bridge(self, tool, args, needs_key):
        env = {"PATH": os.environ.get("PATH", "")}
        if needs_key:
            key = self._get_secret(KEY_NAME)
            if not key:
                raise ToolFailure(
                    f"The agent key is not set. Set {KEY_NAME} through Hermes's secret settings; "
                    "the plugin never reads it from a file"
                )
            env[KEY_NAME] = key
        request = {"tool": tool, "args": args, "config": self._config(), "releaseDir": str(self._release_dir)}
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
                "still land: call the tool again, which resumes safely"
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
