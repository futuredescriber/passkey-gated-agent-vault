# Sourced by the hooks in this directory. Loads the personal patterns kept
# outside this repository, if this machine has them.
private_patterns="$HOME/.config/agent-vault/leak-patterns-private.txt"
if [ -z "${LEAK_GATE_EXTRA:-}" ]; then
  if [ -L "$private_patterns" ] && [ ! -e "$private_patterns" ]; then
    echo "leak-gate: $private_patterns is a broken symlink; fix it (or set LEAK_GATE_EXTRA) and retry" >&2
    exit 1
  elif [ -e "$private_patterns" ]; then
    export LEAK_GATE_EXTRA="$private_patterns"
  else
    echo "leak-gate: warning: no private patterns file; only generic patterns are active" >&2
  fi
fi
leak_gate="$(git rev-parse --show-toplevel)/scripts/leak-gate.sh"
