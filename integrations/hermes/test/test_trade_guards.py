"""The Python side of the mainnet trade guards: the Jupiter key reaches the bridge for a proposal (its
mainnet price check) and a jupiter route only, nothing else of the process environment does, and the two
guard settings come only from the plugin's config. The bridge is a stand-in; nothing is sent."""

import json
import os
import unittest

from test_plugin import Bridge, call, tools
from test_routes import TRADE, make

PROPOSAL = {**TRADE, "input_mint": "A", "output_mint": "B", "amount": "1000", "min_out": "990"}


class TradeGuards(unittest.TestCase):
    def test_the_jupiter_key_reaches_a_proposal(self):
        bridge = Bridge({"ok": True, "result": {"signature": "X"}})
        vault_tools, restore = make(bridge)
        self.addCleanup(restore)
        call(vault_tools, "agent_vault_propose_trade", PROPOSAL)
        sent = bridge.requests[0]
        self.assertEqual(sent["env"][tools.JUPITER_KEY_NAME], "[jupiter key]")
        self.assertNotIn("[jupiter key]", json.dumps(sent["request"]))

    def test_nothing_else_of_the_environment_reaches_the_bridge(self):
        os.environ["AGENT_VAULT_TEST_SECRET"] = "[other secret]"
        self.addCleanup(os.environ.pop, "AGENT_VAULT_TEST_SECRET", None)
        bridge = Bridge({"ok": True, "result": {"signature": "X"}})
        vault_tools, restore = make(bridge)
        self.addCleanup(restore)
        call(vault_tools, "agent_vault_propose_trade", PROPOSAL)
        call(vault_tools, "agent_vault_execute_trade", {**TRADE, "route": "jupiter"})
        call(vault_tools, "agent_vault_trade_status", TRADE)
        propose, execute, status = bridge.requests[:3]
        for sent in (propose, execute):
            self.assertEqual(set(sent["env"]), {"PATH", tools.KEY_NAME, tools.JUPITER_KEY_NAME})
        self.assertEqual(set(status["env"]), {"PATH", tools.KEY_NAME})
        for sent in (propose, execute, status):
            self.assertNotIn("[other secret]", json.dumps(sent))

    def test_no_jupiter_key_is_no_variable_for_a_proposal(self):
        bridge = Bridge({"ok": True, "result": {"signature": "X"}})
        vault_tools, restore = make(bridge, jupiter_key=None)
        self.addCleanup(restore)
        call(vault_tools, "agent_vault_propose_trade", PROPOSAL)
        self.assertEqual(set(bridge.requests[0]["env"]), {"PATH", tools.KEY_NAME})

    def test_the_guard_settings_come_from_the_plugin_config_only(self):
        config = {"rpc": "http://127.0.0.1:8899", "min_out_floor_bps": 9500, "agent_max_lamports": 80000000}
        bridge = Bridge({"ok": True, "result": {"signature": "X"}})
        vault_tools, restore = make(bridge, config=config)
        self.addCleanup(restore)
        call(vault_tools, "agent_vault_propose_trade", PROPOSAL)
        sent = bridge.requests[0]["request"]
        self.assertEqual(sent["config"]["min_out_floor_bps"], "9500")
        self.assertEqual(sent["config"]["agent_max_lamports"], "80000000")
        # Neither is a tool argument.
        for name in ("agent_vault_propose_trade", "agent_vault_execute_trade"):
            properties = tools.TOOLS[name][2]["parameters"]["properties"]
            self.assertNotIn("min_out_floor_bps", properties)
            self.assertNotIn("agent_max_lamports", properties)

    def test_the_descriptions_say_what_the_guards_do_and_do_not(self):
        for name in ("agent_vault_propose_trade", "agent_vault_execute_trade"):
            text = tools.TOOLS[name][2]["description"]
            self.assertIn("do not stop anyone who holds the agent key", text)
            self.assertIn("approval card remains the control", text)
        self.assertIn("priceCheck", tools.TOOLS["agent_vault_propose_trade"][2]["description"])
        self.assertIn("agent_max_lamports", tools.TOOLS["agent_vault_execute_trade"][2]["description"])
        slippage = tools.TOOLS["agent_vault_execute_trade"][2]["parameters"]["properties"]["slippage_bps"]
        self.assertEqual((slippage["minimum"], slippage["maximum"]), (1, 300))


if __name__ == "__main__":
    unittest.main()
