"""Calls one of the plugin's tool handlers, outside Hermes, for the tests.

Reads {tool, args, config, releaseDir, stateDir, dataDir, unattended} as JSON on
standard input and prints the handler's JSON string. The agent key comes from
this process's AGENT_VAULT_AGENT_KEY (in Hermes it comes from get_secret).
"""

import importlib.util
import json
import os
import sys
from pathlib import Path

PLUGIN = Path(__file__).resolve().parents[1] / "agent-vault"


def load_tools():
    spec = importlib.util.spec_from_file_location("agent_vault_tools", PLUGIN / "tools.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


if __name__ == "__main__":
    request = json.load(sys.stdin)
    tools = load_tools()
    config = request.get("config", {})
    vault_tools = tools.VaultTools(
        get_secret=lambda name: os.environ.get(name),
        get_config=lambda key: config.get(key),
        unattended=lambda: bool(request.get("unattended")),
        release_dir=request["releaseDir"],
        state_dir=request.get("stateDir"),
        data_dir=request.get("dataDir"),
    )
    print(vault_tools.handler(request["tool"])(request.get("args", {})))
