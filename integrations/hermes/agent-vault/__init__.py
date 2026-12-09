"""agent-vault: tools for a passkey-gated Solana vault (pre-release, unaudited, devnet and local networks only).

register(ctx) only registers the tools. Nothing runs, reads the network or
starts a process until a tool is called. See README.md.
"""

from .tools import CANNOT_SAVE, KEY_NAME, TOOLS, ToolFailure, VaultTools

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


def _save_secret(name, value):
    """Saves a secret the way Hermes's own secret prompt does.

    save_env_value_secure writes the profile's .env, publishes the value to
    this process (the installed secret scope and, outside a routed profile,
    os.environ) and drops the .env cache, so the next get_secret here sees it.
    Dropping the cache again is harmless and keeps a later re-read fresh.
    """
    try:
        from hermes_cli.config import save_env_value_secure
    except ImportError:
        raise ToolFailure(CANNOT_SAVE) from None
    save_env_value_secure(name, value)
    try:
        from agent.secret_scope import invalidate_env_file_cache

        invalidate_env_file_cache()
    except Exception:
        pass


def _reread_secret(name):
    """A secret read again under the key lock: get_secret, then this profile's saved .env values.

    The second read finds a key that another process (or another turn whose
    secret view this one does not share) has just saved. A read that fails
    raises, so the plugin makes no key it cannot be sure is the first. (A
    worker with a frozen config sees no .env values here; the plugin's own
    record of a saved key covers that case.)
    """
    value = _get_secret(name)
    if value or name != KEY_NAME:
        return value
    from hermes_cli.config import load_env

    return load_env().get(name) or None


def _data_dir():
    from plugins.plugin_storage import plugin_data_dir

    return plugin_data_dir("agent-vault")


def _state_dir():
    return _data_dir() / "tables"


def register(ctx):
    tools = VaultTools(
        get_secret=_get_secret,
        save_secret=_save_secret,
        reread_secret=_reread_secret,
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
