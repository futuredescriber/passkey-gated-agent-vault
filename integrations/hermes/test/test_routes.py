"""The Python side of the new route forms and the mainnet setting: what reaches
the bridge's environment and config. The bridge is a stand-in; nothing is sent."""

import json
import unittest

from test_plugin import Bridge, call, tools


def make(bridge, config=None, jupiter_key="[jupiter key]"):
    secrets = {tools.KEY_NAME: "[key text]", tools.JUPITER_KEY_NAME: jupiter_key}
    vault_tools = tools.VaultTools(
        get_secret=secrets.get,
        get_config=lambda key: (config or {"rpc": "http://127.0.0.1:8899"}).get(key),
        unattended=lambda: False,
        release_dir="/release",
        state_dir="/state",
        data_dir="/data",
        sleep=lambda s: None,
        clock=lambda: 0.0,
    )
    original = tools.subprocess.run
    tools.subprocess.run = bridge
    return vault_tools, lambda: setattr(tools.subprocess, "run", original)


TRADE = {"settings": "S", "open_signature": "O"}


class Routes(unittest.TestCase):
    def test_the_jupiter_key_reaches_only_a_jupiter_trade(self):
        bridge = Bridge({"ok": True, "result": {"signature": "X"}})
        vault_tools, restore = make(bridge)
        self.addCleanup(restore)
        call(vault_tools, "agent_vault_execute_trade", {**TRADE, "route": "jupiter", "slippage_bps": 100})
        call(vault_tools, "agent_vault_execute_trade", {**TRADE, "route": [{"programId": "P", "accounts": [], "data": ""}]})
        call(vault_tools, "agent_vault_trade_status", TRADE)
        jupiter, listed, status = bridge.requests[:3]
        self.assertEqual(jupiter["env"][tools.JUPITER_KEY_NAME], "[jupiter key]")
        self.assertEqual(jupiter["request"]["args"]["route"], "jupiter")
        self.assertEqual(jupiter["request"]["args"]["slippage_bps"], 100)
        self.assertNotIn("[jupiter key]", json.dumps(jupiter["request"]))
        for other in (listed, status):
            self.assertNotIn(tools.JUPITER_KEY_NAME, other["env"])

    def test_no_jupiter_key_is_no_variable(self):
        bridge = Bridge({"ok": True, "result": {"signature": "X"}})
        vault_tools, restore = make(bridge, jupiter_key=None)
        self.addCleanup(restore)
        call(vault_tools, "agent_vault_execute_trade", {**TRADE, "route": "jupiter"})
        self.assertEqual(set(bridge.requests[0]["env"]), {"PATH", tools.KEY_NAME})

    def test_allow_mainnet_reaches_the_bridge_only_as_exactly_true(self):
        for value, expected in ((True, True), (False, None), (None, None), ("true", None), (1, None)):
            bridge = Bridge({"ok": True, "result": {}})
            vault_tools, restore = make(bridge, config={"rpc": "http://127.0.0.1:8899", "allow_mainnet": value})
            call(vault_tools, "agent_vault_trade_status", TRADE)
            restore()
            self.assertIs(bridge.requests[0]["request"]["config"].get("allow_mainnet"), expected, value)

    def test_the_schema_names_the_three_route_forms_and_the_third_party(self):
        schema = tools.TOOLS["agent_vault_execute_trade"][2] if hasattr(tools, "TOOLS") else None
        text = json.dumps(schema) if schema else open(tools.__file__, encoding="utf-8").read()
        for part in ("jupiter", "lookupTables", "computeUnitLimit", "third party", "min_out is the only protection"):
            self.assertIn(part, text)


if __name__ == "__main__":
    unittest.main()
