# Runs a command in its own terminal and answers its prompts (for cli.test.mjs).
#   python3 in-terminal.py '[["text to wait for", "answer"], ...]' command [args...]
# Copies what the terminal showed to stderr; the command's stdin is a pipe that
# says "wrong", and its stdout is this script's own.
import json, os, pty, select, sys, time

answers = json.loads(sys.argv[1])
real_out = os.dup(1)
read_in, write_in = os.pipe()
os.write(write_in, b"wrong\n" * 20)
os.close(write_in)
pid, terminal = pty.fork()
if pid == 0:
    os.dup2(read_in, 0)
    os.dup2(real_out, 1)
    os.execvp(sys.argv[2], sys.argv[2:])
shown, at, end = b"", 0, time.time() + 60
while time.time() < end:
    ready, _, _ = select.select([terminal], [], [], 0.2)
    if ready:
        try:
            data = os.read(terminal, 65536)
        except OSError:
            break
        if not data:
            break
        shown += data
    if answers and answers[0][0].encode() in shown[at:]:
        at = len(shown)
        os.write(terminal, answers.pop(0)[1].encode() + b"\n")
_, status = os.waitpid(pid, 0)
os.write(2, shown)
sys.exit(os.waitstatus_to_exitcode(status) if not answers else 99)
