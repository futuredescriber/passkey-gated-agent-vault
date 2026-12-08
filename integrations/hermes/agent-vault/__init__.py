"""agent-vault: tools for a passkey-gated Solana vault (pre-release, unaudited, devnet and local networks only).

register(ctx) only registers the tools. Nothing runs, reads the network or
starts a process until a tool is called. See README.md.
"""

from .tools import TOOLS, VaultTools

# Runs with no one to wait for. Interactive sessions are the CLI, TUI and desktop app.
_ATTENDED_SURFACES = {"cli", "tui", "desktop"}
_UNATTENDED_SESSION_FLAGS = ("HERMES_CRON_SESSION", "HERMES_SINGLE_QUERY_SESSION")


def _unattended(ctx):
    try:
        if ctx.current_cron_execution() is not None:
            return True
        from gateway.session_context import get_session_env

        if any(get_session_env(flag) for flag in _UNATTENDED_SESSION_FLAGS):
            return True
        return ctx.session_surface() not in _ATTENDED_SURFACES
    except Exception:
        return True  # when unsure, never wait


def _get_secret(name):
    from agent.secret_scope import get_secret

    return get_secret(name)


def _data_dir():
    from plugins.plugin_storage import plugin_data_dir

    return plugin_data_dir("agent-vault")


def _state_dir():
    return _data_dir() / "tables"


def register(ctx):
    tools = VaultTools(
        get_secret=_get_secret,
        get_config=lambda key: ctx.get_config(key),
        unattended=lambda: _unattended(ctx),
        state_dir=_state_dir,
        data_dir=_data_dir,
    )
    for name, (_, _, schema) in TOOLS.items():
        ctx.register_tool(
            name=name,
            toolset="agent_vault",
            schema=schema,
            handler=tools.handler(name),
            description=schema["description"].split(". ")[0],
        )
