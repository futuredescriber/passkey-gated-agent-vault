"""The plugin's Python side: registration, the secret route, waiting for the
owner, and the bridge process. Standard library only; needs Node for the two
tests that run the real bridge. No network.

    python3 -m unittest discover -s integrations/hermes/test -p 'test_*.py'
"""

import importlib.util
import json
import re
import contextlib
import subprocess
import sys
import tempfile
import threading
import types
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
PLUGIN = HERE.parent / "agent-vault"
ROOT = HERE.parents[2]


def load_plugin():
    """The plugin as Hermes imports it: a package, so its relative import works."""
    spec = importlib.util.spec_from_file_location(
        "agent_vault_plugin", PLUGIN / "__init__.py", submodule_search_locations=[str(PLUGIN)]
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


plugin = load_plugin()
tools = sys.modules["agent_vault_plugin.tools"]


class FakeCtx:
    def __init__(self, surface="cli", cron=None, config=None):
        self.registered = {}
        self.surface = surface
        self.cron = cron
        self.config = config or {}

    def register_tool(self, name, toolset, schema, handler, **kwargs):
        self.registered[name] = (toolset, schema, handler)

    def get_config(self, key, default=None):
        return self.config.get(key, default)

    def current_cron_execution(self):
        return self.cron

    def session_surface(self):
        return self.surface


def session_env(values):
    """A stand-in for Hermes's gateway.session_context (outside Hermes it does not exist)."""
    gateway = types.ModuleType("gateway")
    context = types.ModuleType("gateway.session_context")
    context.get_session_env = lambda name: values.get(name)
    gateway.session_context = context
    return {"gateway": gateway, "gateway.session_context": context}


class Bridge:
    """Records each bridge request and answers from a list."""

    def __init__(self, *answers):
        self.answers = list(answers)
        self.requests = []

    def __call__(self, argv, input, env, **kwargs):
        self.requests.append({"argv": argv, "request": json.loads(input), "env": env, "kwargs": kwargs})
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        if isinstance(answer, BaseException):
            raise answer
        stdout = answer if isinstance(answer, str) else json.dumps(answer) + "\n"
        return subprocess.CompletedProcess(argv, 0, stdout=stdout, stderr="")


def make(bridge, secret="[key text]", unattended=False, config=None):
    clock = {"now": 0.0}
    vault_tools = tools.VaultTools(
        get_secret=lambda name: secret if name == tools.KEY_NAME else None,
        get_config=lambda key: (config or {"rpc": "http://127.0.0.1:8899"}).get(key),
        unattended=lambda: unattended,
        release_dir="/release",
        state_dir="/state",
        data_dir="/data",
        sleep=lambda s: clock.__setitem__("now", clock["now"] + s),
        clock=lambda: clock["now"],
    )
    original = tools.subprocess.run
    tools.subprocess.run = bridge
    return vault_tools, lambda: setattr(tools.subprocess, "run", original)


def call(vault_tools, name, args):
    return json.loads(vault_tools.handler(name)(args))


class Registration(unittest.TestCase):
    def test_registers_exactly_the_declared_tools(self):
        ctx = FakeCtx()
        plugin.register(ctx)
        declared = re.search(r"provides_tools:\n((?:  - \w+\n)+)", (PLUGIN / "plugin.yaml").read_text()).group(1)
        self.assertEqual(sorted(ctx.registered), sorted(re.findall(r"- (\w+)", declared)))
        for name, (toolset, schema, handler) in ctx.registered.items():
            self.assertEqual((toolset, schema["name"]), ("agent_vault", name))
            self.assertTrue(callable(handler))

    def test_the_invite_tool_is_registered_and_declared(self):
        ctx = FakeCtx()
        plugin.register(ctx)
        self.assertIn("agent_vault_invite", ctx.registered)
        text = (PLUGIN / "plugin.yaml").read_text()
        self.assertRegex(text, r"provides_tools:\n(?:  - \w+\n)*  - agent_vault_invite\n")
        self.assertTrue(tools.TOOLS["agent_vault_invite"][1], "it needs the agent key")
        self.assertRegex(text, r"refund_topup_lamports:\n    type: int\n    default: 2000000")
        name = tools.TOOLS["agent_vault_invite"][2]["parameters"]["properties"]["agent_name"]
        self.assertEqual(name["maxLength"], 24)
        self.assertIn("letters, digits, spaces", name["description"])

    def test_install_asks_for_no_key_and_says_to_start_a_new_session(self):
        text = (PLUGIN / "plugin.yaml").read_text()
        self.assertNotIn("requires_env", text)
        after = (PLUGIN / "after-install.md").read_text()
        self.assertIn("Start a new session (`/new`)", after)
        self.assertIn("makes its own agent key", after)


class Unattended(unittest.TestCase):
    def check(self, ctx, flags=None):
        saved = {k: sys.modules.get(k) for k in ("gateway", "gateway.session_context")}
        sys.modules.update(session_env(flags or {}))
        try:
            return plugin._unattended(ctx)
        finally:
            for k, v in saved.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

    def test_interactive_sessions(self):
        for surface in ("cli", "tui", "desktop"):
            self.assertFalse(self.check(FakeCtx(surface=surface)), surface)

    def test_cron_gateway_and_single_query_runs(self):
        self.assertTrue(self.check(FakeCtx(cron=object())))
        for surface in ("some-chat-platform", "webhook", "api_server", "acp", ""):
            self.assertTrue(self.check(FakeCtx(surface=surface)), surface)
        self.assertTrue(self.check(FakeCtx(), {"HERMES_CRON_SESSION": "1"}))
        self.assertTrue(self.check(FakeCtx(), {"HERMES_SINGLE_QUERY_SESSION": "1"}))

    def test_unsure_means_unattended(self):
        self.assertTrue(plugin._unattended(object()))


class Tools(unittest.TestCase):
    def test_the_key_goes_only_to_the_bridge_environment(self):
        bridge = Bridge({"ok": True, "result": {"agentPublicKey": "A"}})
        vault_tools, restore = make(bridge)
        self.addCleanup(restore)
        self.assertEqual(call(vault_tools, "agent_vault_info", {}), {"ok": True, "result": {"agentPublicKey": "A"}})
        sent = bridge.requests[0]
        self.assertEqual(sent["env"][tools.KEY_NAME], "[key text]")
        self.assertEqual(set(sent["env"]), {"PATH", tools.KEY_NAME})
        self.assertNotIn("[key text]", json.dumps(sent["request"]))
        self.assertEqual(sent["request"]["releaseDir"], "/release")
        self.assertEqual(sent["request"]["config"], {"rpc": "http://127.0.0.1:8899", "state_dir": "/state", "data_dir": "/data"})
        self.assertEqual(sent["argv"][1], str(PLUGIN / "bridge.mjs"))

    def test_invite_runs_the_bridge_with_the_key_and_the_data_folder(self):
        bridge = Bridge({"ok": True, "result": {"link": "https://x/setup/#do=open"}})
        vault_tools, restore = make(bridge)
        self.addCleanup(restore)
        args = {"payout_wallet": "1" * 32, "amount_sol": "0.1", "starter_mints": [], "token_list": "expandable"}
        answer = call(vault_tools, "agent_vault_invite", args)
        self.assertTrue(answer["ok"])
        sent = bridge.requests[0]
        self.assertEqual((sent["request"]["tool"], sent["request"]["args"]), ("invite", args))
        self.assertEqual(sent["request"]["config"]["data_dir"], "/data")
        self.assertEqual(sent["env"]["AGENT_VAULT_AGENT_KEY"], "[key text]")

    def test_the_page_address_passes_through_and_the_agent_is_told_to_say_it(self):
        bridge = Bridge({"ok": True, "result": {"link": "https://x/setup/#do=open", "pageAddress": "https://x"}})
        vault_tools, restore = make(bridge)
        self.addCleanup(restore)
        args = {"payout_wallet": "1" * 32, "amount_sol": "0.1", "starter_mints": [], "token_list": "expandable"}
        self.assertEqual(call(vault_tools, "agent_vault_invite", args)["result"]["pageAddress"], "https://x")
        for name in ("agent_vault_invite", "agent_vault_propose_trade"):
            self.assertIn("address bar", tools.TOOLS[name][2]["description"])

    def test_propose_tells_the_agent_to_watch_for_the_approval(self):
        text = tools.TOOLS["agent_vault_propose_trade"][2]["description"]
        for part in ("watch.command", "background", "notify", "agent_vault_execute_trade", "without asking",
                     "Before you reply", "as soon as they approve", "cannot be started", "exit 2, 3 or 4",
                     "say when they have approved"):
            self.assertIn(part, text)
        self.assertNotIn("After you send the link", text)

    def test_find_vault_runs_the_bridge_with_the_key_and_the_data_folder(self):
        bridge = Bridge({"ok": True, "result": {"found": [], "pendingInvitations": 1, "topUpRetries": []}})
        vault_tools, restore = make(bridge, unattended=True)
        self.addCleanup(restore)
        answer = call(vault_tools, "agent_vault_find_vault", {})
        self.assertTrue(answer["ok"], "it never waits, so unattended runs may call it")
        sent = bridge.requests[0]
        self.assertEqual((sent["request"]["tool"], sent["request"]["args"]), ("find", {}))
        self.assertEqual(sent["request"]["config"]["data_dir"], "/data")
        self.assertEqual(sent["env"]["AGENT_VAULT_AGENT_KEY"], "[key text]")
        self.assertEqual(tools.TOOLS["agent_vault_find_vault"][2]["parameters"]["properties"], {})

    def test_missing_key_is_a_clean_error_and_starts_nothing(self):
        bridge = Bridge({"ok": True, "result": {}})
        vault_tools, restore = make(bridge, secret=None)
        self.addCleanup(restore)
        answer = call(vault_tools, "agent_vault_prepare_invitation", {"settings": "x"})
        self.assertFalse(answer["ok"])
        self.assertIn("agent key is not set", answer["error"])
        self.assertEqual(bridge.requests, [])

    def test_status_reads_without_the_key(self):
        bridge = Bridge({"ok": True, "result": {"state": "waiting"}})
        vault_tools, restore = make(bridge, secret=None)
        self.addCleanup(restore)
        self.assertEqual(call(vault_tools, "agent_vault_status", {"settings": "x"})["result"]["state"], "waiting")
        self.assertNotIn(tools.KEY_NAME, bridge.requests[0]["env"])

    def test_waiting_for_the_owner_is_refused_in_unattended_runs(self):
        bridge = Bridge({"ok": True, "result": {"state": "waiting"}})
        vault_tools, restore = make(bridge, unattended=True)
        self.addCleanup(restore)
        for name in ("agent_vault_status", "agent_vault_trade_status"):
            answer = call(vault_tools, name, {"settings": "x", "open_signature": "y", "wait_seconds": 30})
            self.assertFalse(answer["ok"])
            self.assertIn("unattended runs", answer["error"])
        self.assertEqual(bridge.requests, [])
        # Without waiting, the same tools run.
        self.assertTrue(call(vault_tools, "agent_vault_status", {"settings": "x"})["ok"])

    def test_waiting_polls_until_the_owner_acts_and_no_longer(self):
        waiting = {"ok": True, "result": {"proposal": {"state": "pending"}}}
        approved = {"ok": True, "result": {"proposal": {"state": "approved"}}}
        bridge = Bridge(waiting, waiting, approved)
        vault_tools, restore = make(bridge)
        self.addCleanup(restore)
        answer = call(vault_tools, "agent_vault_trade_status", {"settings": "x", "open_signature": "y", "wait_seconds": 60})
        self.assertEqual(answer["result"]["proposal"]["state"], "approved")
        self.assertTrue(answer["result"]["waitedForOwner"])
        self.assertEqual(len(bridge.requests), 3)
        self.assertNotIn("wait_seconds", bridge.requests[0]["request"]["args"])
        # The wait ends at its limit.
        bridge = Bridge(waiting)
        vault_tools, restore2 = make(bridge)
        self.addCleanup(restore2)
        answer = call(vault_tools, "agent_vault_trade_status", {"settings": "x", "open_signature": "y", "wait_seconds": 12})
        self.assertEqual(answer["result"]["proposal"]["state"], "pending")
        self.assertEqual(len(bridge.requests), 4)  # at 0, 5, 10 and 12 seconds
        for bad in (-1, tools.MAX_WAIT_SECONDS + 1, "soon"):
            self.assertFalse(call(vault_tools, "agent_vault_status", {"settings": "x", "wait_seconds": bad})["ok"])

    def test_the_handler_never_raises(self):
        for answer, message in (
            ("not json", "no answer"),
            ({"ok": False, "error": "The settings code is not valid"}, "The settings code is not valid"),
            (subprocess.TimeoutExpired("node", 1), "check the vault or trade state first"),
            (RuntimeError("boom"), "the tool failed"),
        ):
            vault_tools, restore = make(Bridge(answer))
            self.addCleanup(restore)
            result = call(vault_tools, "agent_vault_close_table", {"lookup_table": "x"})
            self.assertFalse(result["ok"])
            self.assertIn(message, result["error"])


HAS_NODE = subprocess.run(["node", "--version"], capture_output=True).returncode == 0
FAKE_KEY = {"ok": True, "result": {"key": [7] * 64, "address": "Agent11111111111111111111111111111111111111"}}
B58 = "123456789" + "ABCDEFGHJKLMNPQRSTUVWXYZ" + "abcdefghijkmnopqrstuvwxyz"  # split: the leak gate flags long base58 runs


def base58(data):
    n, out = int.from_bytes(bytes(data), "big"), ""
    while n:
        n, r = divmod(n, 58)
        out = B58[r] + out
    return "1" * (len(data) - len(bytes(data).lstrip(b"\0"))) + out


def pinned_release(folder):
    """A pinned release in folder, so agent_vault_info runs on the real bridge."""
    made = subprocess.run(
        ["node", "--input-type=module", "-e",
         "import { fingerprintOf } from './integrations/hermes/agent-vault/bridge.mjs';"
         "const m = { programId: 'P', network: 'N', origin: 'https://vault.example' };"
         "console.log(JSON.stringify({ manifest: m, fingerprint: fingerprintOf(m) }));"],
        cwd=ROOT, capture_output=True, text=True, check=True,
    )
    made = json.loads(made.stdout)
    Path(folder, "manifest.json").write_text(json.dumps(made["manifest"]))
    Path(folder, "fingerprint").write_text(made["fingerprint"] + "\n")
    return folder


class Secrets:
    """Hermes's secret store, faked: get_secret reads it; save_secret writes it (and records each save)."""

    def __init__(self, preset=None, visible_after_save=True):
        self.stored = dict(preset or {})
        self.saves = []
        self.visible_after_save = visible_after_save
        self.frozen = dict(self.stored)

    def get_secret(self, name):
        return (self.stored if self.visible_after_save else self.frozen).get(name)

    def reread_secret(self, name):
        return self.stored.get(name)

    def save_secret(self, name, value):
        self.saves.append((name, value))
        self.stored[name] = value


@contextlib.contextmanager
def hermes_modules(**modules):
    """Stand-ins for Hermes modules (outside Hermes they do not exist)."""
    saved = {name: sys.modules.get(name) for name in modules}
    for name, attrs in modules.items():
        module = types.ModuleType(name)
        for key, value in attrs.items():
            setattr(module, key, value)
        sys.modules[name] = module
    try:
        yield
    finally:
        for name, module in saved.items():
            if module is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = module


class AgentKey(unittest.TestCase):
    """The plugin makes its own agent key on first use and saves it through Hermes."""

    def setUp(self):
        self.data = tempfile.mkdtemp()
        self.release = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__("shutil").rmtree(self.data, ignore_errors=True))
        self.addCleanup(lambda: __import__("shutil").rmtree(self.release, ignore_errors=True))

    def tools_for(self, secrets, save=True, reread=False):
        return tools.VaultTools(
            get_secret=secrets.get_secret,
            get_config=lambda key: None,
            unattended=lambda: False,
            release_dir=self.release,
            data_dir=self.data,
            save_secret=secrets.save_secret if save else None,
            **({"reread_secret": secrets.reread_secret} if reread else {}),
        )

    def all_data_text(self):
        return "".join(p.read_text(errors="replace") for p in Path(self.data).rglob("*") if p.is_file())

    @unittest.skipUnless(HAS_NODE, "needs Node")
    def test_generates_key_once_when_missing(self):
        pinned_release(self.release)
        secrets = Secrets()
        vault_tools = self.tools_for(secrets)
        first = call(vault_tools, "agent_vault_info", {})
        second = call(vault_tools, "agent_vault_info", {})
        self.assertTrue(first["ok"], first)
        self.assertTrue(second["ok"], second)
        self.assertEqual([name for name, _ in secrets.saves], ["AGENT_VAULT_AGENT_KEY"])
        key = json.loads(secrets.saves[0][1])
        self.assertEqual(len(key), 64)
        self.assertTrue(all(isinstance(b, int) and 0 <= b <= 255 for b in key))
        self.assertEqual(first["result"]["agentKeyGenerated"], first["result"]["agentPublicKey"])
        self.assertEqual(base58(key[32:]), first["result"]["agentPublicKey"])
        self.assertNotIn("agentKeyGenerated", second["result"])
        self.assertEqual(second["result"]["agentPublicKey"], first["result"]["agentPublicKey"])

    @unittest.skipUnless(HAS_NODE, "needs Node")
    def test_generated_key_never_in_result(self):
        pinned_release(self.release)
        secrets = Secrets()
        vault_tools = self.tools_for(secrets)
        texts = [vault_tools.handler("agent_vault_info")({}) for _ in range(2)]
        texts.append(vault_tools.handler("agent_vault_status")({"settings": "x"}))
        saved = secrets.saves[0][1]
        key = json.loads(saved)
        secret_forms = (saved, json.dumps(key), base58(key), base58(key[:32]), bytes(key[:32]).hex(), ",".join(map(str, key[:32])))
        for text in texts:
            for form in secret_forms:
                self.assertNotIn(form, text)
        data_text = self.all_data_text()
        for form in secret_forms:
            self.assertNotIn(form, data_text, "the key is never written to the plugin's data folder")
        record = json.loads((Path(self.data) / tools.KEY_RECORD).read_text())
        self.assertEqual(record, {"address": base58(key[32:])}, "the record holds the public address only")

    def test_a_second_call_that_cannot_see_the_saved_key_makes_no_second_key(self):
        bridge = Bridge(FAKE_KEY, {"ok": True, "result": {"agentPublicKey": "A"}})
        vault_tools, restore = make(bridge)
        self.addCleanup(restore)
        # A frozen secret view (a managed worker): neither get_secret nor the re-read ever sees the save.
        secrets = Secrets(visible_after_save=False)
        first = call(self.tools_for(secrets), "agent_vault_info", {})
        self.assertTrue(first["ok"], first)
        self.assertEqual(len(secrets.saves), 1)
        self.assertEqual(json.loads((Path(self.data) / tools.KEY_RECORD).read_text()),
                         {"address": FAKE_KEY["result"]["address"]})
        for vault_tools in (self.tools_for(secrets), self.tools_for(Secrets())):  # this worker, another worker
            again = call(vault_tools, "agent_vault_info", {})
            self.assertFalse(again["ok"], again)
            self.assertIn("Start a new session", again["error"])
            self.assertIn(FAKE_KEY["result"]["address"], again["error"])
            self.assertIn("Set AGENT_VAULT_AGENT_KEY", again["error"])
        self.assertEqual(len(secrets.saves), 1, "no second key is saved")
        self.assertEqual([r["request"]["tool"] for r in bridge.requests], ["new_key", "info"])

    def test_a_reread_that_fails_makes_no_key(self):
        bridge = Bridge(FAKE_KEY)
        vault_tools, restore = make(bridge)
        self.addCleanup(restore)
        secrets = Secrets()

        def broken(name):
            raise RuntimeError("cannot read the profile's .env")

        secrets.reread_secret = broken
        answer = call(self.tools_for(secrets, reread=True), "agent_vault_info", {})
        self.assertFalse(answer["ok"])
        self.assertIn("could not check", answer["error"])
        self.assertIn("Set AGENT_VAULT_AGENT_KEY", answer["error"])
        self.assertEqual(secrets.saves, [])
        self.assertEqual(bridge.requests, [], "no key is made")
        self.assertFalse((Path(self.data) / tools.KEY_RECORD).exists())

    @unittest.skipUnless(HAS_NODE, "needs Node")
    def test_two_calls_at_once_make_one_key(self):
        pinned_release(self.release)
        secrets = Secrets()
        vault_tools = self.tools_for(secrets)
        results = [None] * 4

        def run(i):
            results[i] = call(vault_tools, "agent_vault_info", {})

        threads = [threading.Thread(target=run, args=(i,)) for i in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(len(secrets.saves), 1)
        self.assertEqual(len({r["result"]["agentPublicKey"] for r in results}), 1, results)
        self.assertEqual(sum("agentKeyGenerated" in r["result"] for r in results), 1)

    def test_a_saved_key_is_found_again_when_this_turn_cannot_see_it(self):
        bridge = Bridge(FAKE_KEY, {"ok": True, "result": {"agentPublicKey": "A"}})
        secrets = Secrets(visible_after_save=False)
        vault_tools, restore = make(bridge)
        self.addCleanup(restore)
        vault_tools = self.tools_for(secrets, reread=True)
        first = call(vault_tools, "agent_vault_info", {})
        second = call(vault_tools, "agent_vault_info", {})
        self.assertTrue(first["ok"] and second["ok"], (first, second))
        self.assertEqual(len(secrets.saves), 1)
        self.assertEqual([r["request"]["tool"] for r in bridge.requests], ["new_key", "info", "info"])
        self.assertEqual(bridge.requests[1]["env"][tools.KEY_NAME], secrets.saves[0][1])
        self.assertEqual(bridge.requests[2]["env"][tools.KEY_NAME], secrets.saves[0][1])
        self.assertEqual(first["result"]["agentKeyGenerated"], FAKE_KEY["result"]["address"])
        self.assertNotIn("agentKeyGenerated", second["result"])

    def test_new_key_runs_with_no_key_and_asks_for_nothing_else(self):
        bridge = Bridge(FAKE_KEY, {"ok": True, "result": {"agentPublicKey": "A"}})
        vault_tools, restore = make(bridge)
        self.addCleanup(restore)
        vault_tools = self.tools_for(Secrets())
        call(vault_tools, "agent_vault_info", {})
        self.assertEqual(bridge.requests[0]["request"], {"tool": "new_key"})
        self.assertEqual(set(bridge.requests[0]["env"]), {"PATH"})
        self.assertNotIn("new_key", [bridge_tool for bridge_tool, _, _ in tools.TOOLS.values()])

    def test_no_save_secret_gives_clear_error(self):
        bridge = Bridge({"ok": True, "result": {}})
        vault_tools, restore = make(bridge)
        self.addCleanup(restore)
        vault_tools = self.tools_for(Secrets(), save=False)
        answer = call(vault_tools, "agent_vault_info", {})
        self.assertFalse(answer["ok"])
        self.assertIn("Set AGENT_VAULT_AGENT_KEY", answer["error"])
        self.assertNotIn("Traceback", answer["error"])
        self.assertEqual(bridge.requests, [])

    def test_existing_key_is_used(self):
        bridge = Bridge({"ok": True, "result": {"agentPublicKey": "A"}})
        vault_tools, restore = make(bridge)
        self.addCleanup(restore)
        secrets = Secrets({tools.KEY_NAME: "[preset key]"})
        vault_tools = self.tools_for(secrets)
        answer = call(vault_tools, "agent_vault_info", {})
        self.assertEqual(answer, {"ok": True, "result": {"agentPublicKey": "A"}})
        self.assertEqual(secrets.saves, [])
        self.assertEqual([r["request"]["tool"] for r in bridge.requests], ["info"])
        self.assertEqual(bridge.requests[0]["env"][tools.KEY_NAME], "[preset key]")
        self.assertFalse((Path(self.data) / "agent-key.lock").exists())

    def test_a_failed_save_is_a_clean_error_without_the_key(self):
        bridge = Bridge(FAKE_KEY)
        vault_tools, restore = make(bridge)
        self.addCleanup(restore)
        secrets = Secrets()

        def refuse(name, value):
            raise ValueError(f"Cannot set {name}: it is managed by your administrator ({value})")

        secrets.save_secret = refuse
        vault_tools = self.tools_for(secrets)
        answer = vault_tools.handler("agent_vault_info")({})
        self.assertIn("Set AGENT_VAULT_AGENT_KEY", answer)
        self.assertNotIn("7,7,7", answer)
        self.assertNotIn("administrator", answer, "the save error's own text is never relayed")
        self.assertEqual([r["request"]["tool"] for r in bridge.requests], ["new_key"])
        self.assertFalse((Path(self.data) / tools.KEY_RECORD).exists(), "nothing was saved, so nothing is recorded")


class HermesSecretSave(unittest.TestCase):
    """__init__.py's save route, against stand-ins for Hermes's own functions."""

    def test_saves_with_hermes_secure_save_then_drops_the_env_cache(self):
        calls = []
        with hermes_modules(**{
            "hermes_cli": {}, "hermes_cli.config": {"save_env_value_secure": lambda n, v: calls.append(("save", n, v)) or {"success": True}},
            "agent": {}, "agent.secret_scope": {"invalidate_env_file_cache": lambda *a: calls.append(("invalidate",))},
        }):
            plugin._save_secret("AGENT_VAULT_AGENT_KEY", "[k]")
        self.assertEqual(calls, [("save", "AGENT_VAULT_AGENT_KEY", "[k]"), ("invalidate",)])

    def test_the_reread_lets_a_failed_env_read_fail(self):
        def broken():
            raise OSError("cannot read .env")

        with hermes_modules(**{
            "hermes_cli": {}, "hermes_cli.config": {"load_env": broken},
            "agent": {}, "agent.secret_scope": {"get_secret": lambda name, default=None: None},
        }):
            with self.assertRaises(OSError):
                plugin._reread_secret("AGENT_VAULT_AGENT_KEY")
        with hermes_modules(**{
            "hermes_cli": {}, "hermes_cli.config": {"load_env": lambda: {"AGENT_VAULT_AGENT_KEY": "[k]"}},
            "agent": {}, "agent.secret_scope": {"get_secret": lambda name, default=None: None},
        }):
            self.assertEqual(plugin._reread_secret("AGENT_VAULT_AGENT_KEY"), "[k]")

    def test_hermes_without_secure_save_gives_clear_error(self):
        data = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__("shutil").rmtree(data, ignore_errors=True))
        bridge = Bridge(FAKE_KEY)
        original = tools.subprocess.run
        tools.subprocess.run = bridge
        self.addCleanup(lambda: setattr(tools.subprocess, "run", original))
        with hermes_modules(**{
            "hermes_cli": {}, "hermes_cli.config": {"save_env_value": lambda n, v: None, "load_env": lambda: {}},
            "agent": {}, "agent.secret_scope": {"get_secret": lambda name, default=None: None},
            "plugins": {}, "plugins.plugin_storage": {"plugin_data_dir": lambda name: Path(data)},
        }):
            ctx = FakeCtx(config={"rpc": "http://127.0.0.1:8899"})
            plugin.register(ctx)
            answer = json.loads(ctx.registered["agent_vault_info"][2]({}))
        self.assertFalse(answer["ok"])
        self.assertIn("Set AGENT_VAULT_AGENT_KEY", answer["error"])
        self.assertIn("save_env_value_secure", answer["error"])
        self.assertNotIn("Traceback", answer["error"])
        self.assertNotIn("7,7,7", answer["error"])


class WindowsKeyLock(unittest.TestCase):
    """The msvcrt branch of the key lock, with a stand-in msvcrt (this test also runs off Windows)."""

    def setUp(self):
        self.data = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__("shutil").rmtree(self.data, ignore_errors=True))
        saved = (tools.fcntl, getattr(tools, "msvcrt", None))
        self.addCleanup(lambda: (setattr(tools, "fcntl", saved[0]), setattr(tools, "msvcrt", saved[1])))
        tools.fcntl = None

    def fake_msvcrt(self, *errors):
        calls, errors = [], list(errors)

        def locking(fd, mode, size):
            calls.append(mode)
            if mode == "lock" and errors:
                raise errors.pop(0)

        tools.msvcrt = types.SimpleNamespace(LK_LOCK="lock", LK_UNLCK="unlock", locking=locking)
        return calls

    def test_waits_while_another_process_holds_the_lock(self):
        busy = sorted(tools._LOCK_BUSY)
        calls = self.fake_msvcrt(*(OSError(code, "busy") for code in busy))
        with tools._KeyLock(Path(self.data) / "agent-key.lock"):
            pass
        self.assertEqual(calls, ["lock"] * (len(busy) + 1) + ["unlock"])

    def test_any_other_lock_error_is_raised(self):
        calls = self.fake_msvcrt(OSError(__import__("errno").EBADF, "bad file"))
        with self.assertRaises(OSError):
            with tools._KeyLock(Path(self.data) / "agent-key.lock"):
                self.fail("the lock was not taken")
        self.assertEqual(calls, ["lock"])


@unittest.skipUnless(HAS_NODE, "needs Node")
class RealBridge(unittest.TestCase):
    """The real bridge.mjs, through the Python handler. Neither call reads the network."""

    def tool(self, name, release_dir, key):
        vault_tools = tools.VaultTools(
            get_secret=lambda n: key, get_config=lambda k: None, unattended=lambda: True, release_dir=release_dir
        )
        return call(vault_tools, name, {})

    def test_info_and_an_unpinned_release(self):
        made = subprocess.run(
            ["node", "--input-type=module", "-e",
             "import { newKey } from './packages/kit/src/keys.js'; import { fingerprintOf } from './integrations/hermes/agent-vault/bridge.mjs';"
             "const k = newKey(); const m = { programId: 'P', network: 'N', origin: 'https://vault.example' };"
             "console.log(JSON.stringify({ key: k.text, address: k.address, manifest: m, fingerprint: fingerprintOf(m) }));"],
            cwd=ROOT, capture_output=True, text=True, check=True,
        )
        made = json.loads(made.stdout)
        with tempfile.TemporaryDirectory() as release:
            Path(release, "manifest.json").write_text(json.dumps(made["manifest"]))
            Path(release, "fingerprint").write_text(made["fingerprint"] + "\n")
            answer = self.tool("agent_vault_info", release, made["key"])
        self.assertTrue(answer["ok"], answer)
        self.assertEqual(answer["result"]["agentPublicKey"], made["address"])
        self.assertEqual(answer["result"]["release"]["fingerprint"], made["fingerprint"])
        unpinned = self.tool("agent_vault_info", PLUGIN / "release", made["key"])
        self.assertFalse(unpinned["ok"])
        self.assertIn("No release is pinned", unpinned["error"])


if __name__ == "__main__":
    unittest.main()
