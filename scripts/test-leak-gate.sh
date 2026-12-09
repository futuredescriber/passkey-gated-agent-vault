#!/usr/bin/env bash
# Tests for scripts/leak-gate.sh and the hooks in .githooks. Builds throwaway
# git repos and checks the gate's exit code and output for each case.
# Sensitive-looking strings are assembled at run time so this file itself
# passes the gate.
set -u
export LC_ALL=C

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
gate="$here/leak-gate.sh"
work=$(mktemp -d "${TMPDIR:-/tmp}/leak-gate-test.XXXXXX")
trap 'rm -rf "$work"' EXIT
unset LEAK_GATE_EXTRA

# Isolate from the caller's git config and private patterns.
export HOME="$work/home"
mkdir -p "$HOME" "$work/nohooks"
export GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=Tester GIT_COMMITTER_NAME=Tester
export GIT_AUTHOR_EMAIL=1+tester@users.noreply.github.com
export GIT_COMMITTER_EMAIL=1+tester@users.noreply.github.com

pass=0
fail=0
n=0
g=$gate

new_repo() {
  n=$((n + 1))
  repo="$work/repo$n"
  mkdir -p "$repo"
  cd "$repo" || exit 99
  git init -q
  git config core.hooksPath "$work/nohooks"
  g=$gate
}

# put PATH CONTENT: write CONTENT and a newline to PATH.
put() {
  case "$1" in */*) mkdir -p "${1%/*}" ;; esac
  printf '%s\n' "$2" > "$1"
}

commit() { git add -A && git commit -q -m "$1"; }

# custom_gate TEXT: use a copy of the gate whose patterns file has TEXT
# appended.
custom_gate() {
  cg="$work/gate$n"
  mkdir -p "$cg"
  cp "$gate" "$here/leak-patterns.txt" "$cg/"
  printf '%s\n' "$1" >> "$cg/leak-patterns.txt"
  g="$cg/leak-gate.sh"
}

ok() { pass=$((pass + 1)); echo "ok   $1"; }
bad() {
  fail=$((fail + 1))
  echo "FAIL $1"
  sed 's/^/     | /' "$work/out"
}

# expect NAME EXPECTED_EXIT [GATE_ARGS...]: run the gate in the current repo.
expect() {
  name=$1 expected=$2
  shift 2
  # A hard cap so a hanging gate fails the test instead of the whole run.
  perl -e 'alarm shift; exec @ARGV or die' "${cap:-120}" bash "$g" "$@" > "$work/out" 2>&1
  actual=$?
  if [ "$actual" = "$expected" ]; then ok "$name"; else bad "$name (expected exit $expected, got $actual)"; fi
}

# expect_out NAME REGEX: the last run's output has a line matching REGEX.
expect_out() {
  if grep -Eq -e "$2" "$work/out"; then ok "$1"; else bad "$1 (no output line matching $2)"; fi
}

# expect_no_out NAME TEXT: the last run's output does not contain TEXT.
expect_no_out() {
  if grep -Fq -e "$2" "$work/out"; then bad "$1 (output contains it)"; else ok "$1"; fi
}

# one_file NAME EXPECTED CONTENT [GATE_ARGS...]: stage CONTENT as sample.txt
# in a fresh repo and run the gate.
one_file() {
  name=$1 expected=$2 content=$3
  shift 3
  new_repo
  put sample.txt "$content"
  git add sample.txt
  expect "$name" "$expected" "$@"
}

# both NAME EXPECTED: run the gate in full and in --staged mode.
both() {
  expect "$1 (full)" "$2"
  expect "$1 (staged)" "$2" --staged
}

tn="box.tailnet"".ts.net"
tml="t.""me/someuser"
TML="T.""Me/SomeUser"
H="/Us""ers/someone"
B="4Nd1mBQtrMJVYVfKf2PJy9NZ""UZdTAsp7D4xWLs4gDB4T"
sys="11111111111111111111111111111111"
usdc="EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
D10="12345""67890"
D9="12345""6789"
utf16le() { i=0; while [ "$i" -lt "${#1}" ]; do printf '%s\000' "${1:$i:1}"; i=$((i + 1)); done; }
utf16be() { i=0; while [ "$i" -lt "${#1}" ]; do printf '\000%s' "${1:$i:1}"; i=$((i + 1)); done; }
extra="$work/extra-patterns.txt"
printf '# private patterns\nzz-private-marker-zz\n(?i)secretowner\n' > "$extra"

echo "== original cases"
one_file "base58 address not on allow-list" 1 "wallet = \"$B\""
expect_out "base58 hit names file, line and rule" '^sample\.txt:1: base58-address$'
one_file "tailnet hostname" 1 "host: foo.tailnet-name.ts"".net"
one_file "user home path" 1 "see $H/x"
one_file "chat service link, lower case" 1 "notify via $tml"
expect_out "generic hit prints path:line: pattern" '^sample\.txt:1: \(\?i\)\(\^\|\[\^a-z0-9\.\]\)'
one_file "chat service link, mixed case" 1 "notify via $TML"
one_file "chat_id with 10-digit number" 1 "owner_chat_""id = 1234567890"
one_file "user_id with 9-digit number" 1 "\"user_""id\": 123456789,"
one_file "System Program id is allowed" 0 "program = \"$sys\""
one_file "wrapped SOL mint is allowed" 0 "mint = \"So11111111111111111111111111111111111111112\""
one_file "USDC mint is allowed" 0 "mint = \"$usdc\""
one_file "clean file" 0 "just some ordinary code, chat_id = 42"
one_file "ordinary Solana code is not flagged" 0 "token_mint = \"$usdc\"
const TOKEN_PROGRAM_ID = new PublicKey(\"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA\");
let sk = sk_bytes_from_keypair_file(path);
let user_balance: u64 = 1500000000;
created_at: 1700000000000
fetch('/api/users/me'); version ~1.2.3; see ~/.config/x
api_key_env = \"SOLANA_DESK_BIRDEYE_API_KEY_VARIABLE_NAME\""
one_file "extra pattern not set" 0 "mentions zz-private-marker-zz here"
LEAK_GATE_EXTRA="$extra" one_file "extra pattern via LEAK_GATE_EXTRA" 1 "mentions zz-private-marker-zz here"
one_file "--staged sees staged leak" 1 "via $tn" --staged

echo "== 1: history, commit messages, identities"
new_repo; put a.txt "via $tn"; commit one; git rm -q a.txt; put c.txt ok; commit two
expect "leak only in history: full mode passes" 0
expect "leak only in history: --history catches it" 1 --history
expect_out "history hit names the blob" '^a\.txt \(blob [0-9a-f]+\):1: '
expect "--history with a range that excludes it" 0 --history HEAD~1..HEAD
new_repo; put a.txt ok; commit "notify via $tn"
expect "leak only in commit message" 1 --history
expect_out "message hit names the commit" '^commit [0-9a-f]+ message:1: '
new_repo; put a.txt ok; git add -A
GIT_AUTHOR_EMAIL=someone@example.org git commit -q -m x
expect "author email not a noreply address" 1 --history
expect_out "identity failure says why" 'author email is not a GitHub noreply address'
expect_no_out "identity failure does not print the email" "someone@example.org"
printf '[allow-identity]\nsomeone@example.org\n' > "$work/ident.txt"
LEAK_GATE_EXTRA="$work/ident.txt" expect "email on the private [allow-identity] list passes" 0 --history
custom_gate "[allow-identity]
someone@example.org"
expect "[allow-identity] in the public patterns file is rejected" 2
expect_out "and says it belongs in the private file" 'private'
new_repo; put a.txt ok; git add -A
GIT_COMMITTER_NAME=SecretOwner git commit -q -m x
LEAK_GATE_EXTRA="$extra" expect "committer name matches a private pattern" 1 --history
expect_out "private identity hit is anonymous" '^commit [0-9a-f]+ committer name:1: private-pattern-2$'
new_repo; put a.txt ok; commit "clean message"
expect "clean history passes" 0 --history
new_repo; put a.txt ok; git add -A
GIT_AUTHOR_EMAIL=someone@example.org expect "--staged checks the next commit's identity" 1 --staged
put msg.txt "Add things

notify via $tn"
expect "--message scans a commit message file" 1 --message msg.txt
put msg.txt "Add things
# Please enter the commit message; $tn lines starting with # are dropped"
expect "--message ignores comment lines" 0 --message msg.txt

echo "== 2: file and directory names"
new_repo; put "notes-$tn.txt" x; git add -A; both "file name contains banned word" 1
expect_out "name hit uses line 0" '^notes-box\.tailnet\.ts\.net\.txt:0: '
new_repo; put "$tn/a.txt" x; git add -A; both "directory name contains banned word" 1
new_repo; put "secretowner-notes.md" x; git add -A
LEAK_GATE_EXTRA="$extra" expect "file name matches private pattern" 1
new_repo; put "$tn.txt" x; commit x; git mv "$tn.txt" b.txt; commit y
expect "old file name only in history" 1 --history

echo "== 3: binary and UTF-16 content"
new_repo; printf 'via %s\n\000\n' "$tn" > a.md; git add -A; both "text file with one NUL byte" 1
new_repo; printf 'x\000y via %s\n' "$tn" > a.bin; git add -A; both "NUL byte on the same line" 1
new_repo; { printf '\377\376'; utf16le "via $tn"; } > b.txt; git add -A; both "UTF-16LE file with BOM" 1
new_repo; utf16be "via $tn" > c.txt; git add -A; both "UTF-16BE file without BOM" 1
new_repo; printf '\211PNG\r\n\032\n\000\000\000\015IHDR' > img.png; git add -A; both "PNG fails closed" 1
expect_out "PNG failure explains the allow-list" '^img\.png:0: .*\[allow-binary\]'
custom_gate "[allow-binary]
img.png"
expect "allow-listed PNG with clean bytes passes" 0
new_repo; printf '\211PNG\r\n\032\n\000\000\000\015tEXtAuthor %s' "$H" > img.png; git add -A
custom_gate "[allow-binary]
img.png"
expect "allow-listed PNG is still scanned" 1
new_repo; printf 'PK\003\004\024\000\000\000' > data.txt; git add -A; both "zip under a text name fails closed" 1

echo "== 4: allow-list and the patterns file"
new_repo; put a.txt "via $tn $B"; git add -A
custom_gate ".*"
expect "allow-list entry .* is rejected" 2
expect_out "rejection explains" 'allow'
custom_gate "So1111"
expect "short allow-list entry is rejected" 2
custom_gate "$B"
expect "literal allow-list entry allows only that address" 1
expect_out "the other leak is still found" '^a\.txt:1: \(\?i\)\[a-z0-9-\]\+\\\.ts\\\.net'
new_repo; put scripts/leak-patterns.txt "# owner $tn"; git add -A
expect "leak in a patterns-file comment" 1
new_repo; put scripts/leak-patterns.txt "(?i)secretowner-x"; git add -A
LEAK_GATE_EXTRA="$extra" expect "private pattern in a patterns-file pattern line" 1
expect "generic patterns do not flag the patterns file's own pattern lines" 0

echo "== 5: lockfiles"
new_repo; put sub/yarn.lock "{\"path\":\"$H/x\",\"via\":\"$tn\"}"; git add -A
both "lockfile without a manifest beside it is scanned" 1
new_repo; put package.json '{}'; put pnpm-lock.yaml "resolved \"file:$H/proj\""; git add -A
both "home path in a real lockfile" 1
new_repo; put package.json '{}'; put package-lock.json "\"integrity\": \"$B\""; git add -A
both "base58-looking text in a real lockfile is skipped" 0
new_repo; put Cargo.toml '[package]'; put Cargo.lock "name = \"secretowner\""; git add -A
LEAK_GATE_EXTRA="$extra" expect "private pattern in a real lockfile" 1

echo "== 6: missing private patterns"
new_repo; put a.txt ok; git add -A
LEAK_GATE_EXTRA=/nonexistent/patterns.txt expect "unreadable LEAK_GATE_EXTRA fails" 2
expect_out "and says so" 'LEAK_GATE_EXTRA'
printf 'zz(?i)yy\n' > "$work/badflag.txt"
LEAK_GATE_EXTRA="$work/badflag.txt" expect "(?i) not at line start is rejected" 2
printf 'a(b\n' > "$work/badre.txt"
LEAK_GATE_EXTRA="$work/badre.txt" expect "invalid regex is rejected" 2

# Hook cases: a repo with this repository's hooks and gate.
hook_repo() {
  new_repo
  mkdir -p scripts
  cp -R "$root/.githooks" .
  cp "$gate" "$here/leak-patterns.txt" scripts/
  git config core.hooksPath .githooks
  git add -A
}
pp="$HOME/.config/agent-vault/leak-patterns-private.txt"
hook_try() { # hook_try NAME EXPECTED_EXIT MESSAGE
  git commit -q -m "$3" > "$work/out" 2>&1
  actual=$?
  if [ "$actual" = "$2" ]; then ok "$1"; else bad "$1 (expected exit $2, got $actual)"; fi
}
hook_repo; rm -f "$pp"
hook_try "hook without private patterns commits" 0 "clean"
expect_out "and warns that only generic patterns are active" 'only generic patterns'
hook_repo; mkdir -p "${pp%/*}"; ln -sf "$work/missing-target" "$pp"
hook_try "hook with a dangling private-patterns symlink refuses" 1 "clean"
expect_out "and says the symlink is broken" 'broken'
hook_repo; rm -f "$pp"; cp "$extra" "$pp"
put note.txt "about secretowner"; git add -A
hook_try "pre-commit hook loads private patterns" 1 "clean"
expect_out "private hit is anonymous" '^note\.txt:1: private-pattern-2$'
expect_no_out "private pattern text is not printed" "secretowner"
hook_repo; rm -f "$pp"
hook_try "commit-msg hook rejects a leaking message" 1 "notify via $tn"
hook_try "hooked repo: clean commit" 0 "clean"
git init -q --bare "$work/remote$n.git"
git remote add origin "$work/remote$n.git"
git push -q origin HEAD:main > "$work/out" 2>&1 && ok "pre-push allows a clean push" || bad "pre-push allows a clean push"
put b.txt ok; git add -A
git -c core.hooksPath="$work/nohooks" commit -q -m "notify via $tn"
git push -q origin HEAD:main > "$work/out" 2>&1 && bad "pre-push blocks a leaking commit message" || ok "pre-push blocks a leaking commit message"
expect_out "pre-push names the commit" '^commit [0-9a-f]+ message:1: '
git tag -a t1 -m "release one" HEAD~1
git push -q origin t1 > "$work/out" 2>&1 && ok "pre-push allows a clean annotated tag" || bad "pre-push allows a clean annotated tag"
git tag -a t2 -m "tag via $tn" HEAD~1
git push -q origin t2 > "$work/out" 2>&1 && bad "pre-push blocks a tag with a leaking message" || ok "pre-push blocks a tag with a leaking message"
expect_out "pre-push names the tag" '^tag [0-9a-f]+ message:1: '
rm -f "$pp"

echo "== 7: private hits are anonymous"
new_repo; put a.txt "x zz-private-marker-zz y"; git add -A
LEAK_GATE_EXTRA="$extra" expect "private hit" 1
expect_out "prints path:line: private-pattern-<n>" '^a\.txt:1: private-pattern-1$'
expect_no_out "does not print the pattern or the match" "zz-private"

echo "== 8: chat and user id shapes"
# X stands for a 10-digit number and Y for a 9-digit one.
for c in 'chat-id: X' 'chat_id => X' 'chat_id: -100X' 'chat_id: -Y' '"chat": {"id": X}' \
  'chat_ids: [X]' 'chat_id X' 'owner = X' 'chat_id = int("X")' 'chatId: X1' '--chat-id=X' \
  'TG_CHAT=X' '"from": {"id": Y, "is_bot": false}' 'peer -100X'; do
  c=${c//X/$D10}
  c=${c//Y/$D9}
  one_file "id: $c" 1 "$c"
done

echo "== 9: symlinks"
new_repo; ln -s "$H/secret" link; git add -A; both "symlink target is a home path" 1
new_repo; ln -s x f; commit x; rm f; put f "via $tn"; git add f
expect "symlink replaced by a file with a leak (staged)" 1 --staged

echo "== 10: secrets"
k=0
for c in "$D9"":AAH4xYzAbCdEfGhIjKlMnOpQrStUvWxYz12" \
  "key = sk-""ant-api03-abcdefABCDEF0123456789abcdef" \
  "stripe sk_""live_abcdefghijklmnopqrstuvwx" \
  "AKIA""IOSFODNN7EXAMPLE" \
  "-----BEGIN OPENSSH PRIV""ATE KEY-----" \
  "xox""b-123456789012-abcdefghijkl" \
  "gh""p_abcdefghijklmnopqrstuvwxyz0123456789" \
  "github_""pat_11ABCDEFG0123456789_abcdefghijklmnop" \
  "eyJ""hbGciOiJIUzI1NiJ9.eyJ""zdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U" \
  "api_""key = \"0123456789abcdef0123456789abcdef\"" \
  "\"client_""secret\": \"Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0\""; do
  k=$((k + 1))
  one_file "secret shape $k" 1 "$c"
done

echo "== 11: more home paths and private network addresses"
for c in "cd /us""ers/someone/x" "C:\\Us""ers\\someone" "ls ~""someone/x" "file://$H" \
  "%2FUs""ers%2Fsomeone" "ssh 100.10""1.102.103" "addr fd7a:115c:""a1e0::1" "see t.""me/someuser"; do
  one_file "str: $c" 1 "$c"
done

echo "== 12: base58 boundaries"
for c in "k$B" "${B}${B:0:10}" "$sys${B:0:12}" "$B$B$B"; do
  one_file "b58: ${c:0:12}... (${#c} chars)" 1 "$c"
done
one_file "placeholder address (words padded with 1s) is not flagged" 0 "mint = \"ResearchMint${sys:0:30}\", \"Secp256r1SigVerify${sys:0:26}\""
one_file "real address prefix padded with 1s is flagged" 1 "mint = \"${B:0:20}${sys:0:20}\""
one_file "lower-case base58 run" 1 "$(echo "$B" | tr 'A-Z' 'a-z')"

echo "== 1b: annotated tags and ref names"
new_repo; put a.txt ok; commit ok; git tag -a v1 -m "tag via $tn"
expect "annotated tag message" 1 --history
expect_out "tag hit names the tag object" '^tag [0-9a-f]+ message:1: '
new_repo; put a.txt ok; commit ok
GIT_COMMITTER_EMAIL=someone@example.org git tag -a v1 -m ok
expect "tagger email not a noreply address" 1 --history
expect_out "and says why" 'tagger email is not a GitHub noreply address'
new_repo; put a.txt ok; commit ok; git tag -a "v1-$tn" -m ok
expect "annotated tag name" 1 --history
new_repo; put a.txt ok; commit ok; git branch "x-$tn"
expect "branch name" 1 --history
expect_out "ref hit is labelled" '^ref names:'
new_repo; put a.txt ok; commit ok; git tag -a v1 -m "release one"
expect "clean annotated tag passes" 0 --history

echo "== 1c: identities"
new_repo; put a.txt ok; git add -A
GIT_AUTHOR_EMAIL=tester@users.noreply.github.com git commit -q -m x
expect "noreply email without a numeric id passes" 0 --history
new_repo; put a.txt ok; git add -A
GIT_AUTHOR_EMAIL=some.one@users.noreply.github.com git commit -q -m x
expect "noreply-like email of the wrong shape fails" 1 --history
new_repo; put a.txt ok; git add -A
GIT_COMMITTER_NAME=secretowner GIT_COMMITTER_EMAIL=1+secretowner@users.noreply.github.com git commit -q -m x
LEAK_GATE_EXTRA="$extra" expect "name equal to the noreply login passes private patterns" 0 --history
new_repo; put a.txt ok; git add -A
GIT_AUTHOR_NAME=$'Bob\001y@users.noreply.github.com' GIT_AUTHOR_EMAIL=someone@example.org git commit -q -m x
expect "control byte in an author name" 1 --history
expect_out "is reported" 'author name or email contains control characters'
expect_out "and the email is still checked" 'author email is not a GitHub noreply address'

echo "== 9b: symlinks named like options"
new_repo; ln -s "$H/secret" ./-f; ln -s "$H/secret" ./-n; git add -- -f -n
both "symlinks named -f and -n" 1

echo "== N1: the public patterns file"
for c in "$H/owner/x" "$B" "$D9"":AAH4xYzAbCdEfGhIjKlMnOpQrStUvWxYz12" "owner.person@gm""ail.com"; do
  new_repo; mkdir -p scripts; cp "$here/leak-patterns.txt" scripts/
  printf '%s\n' "$c" >> scripts/leak-patterns.txt; git add -A
  both "patterns-file pattern line: ${c:0:12}..." 1
done
new_repo; put scripts/leak-patterns.txt "[allow-identity]
owner $tn x"; git add -A
expect "[allow-identity] entry in a patterns file is scanned" 1
new_repo; put scripts/leak-patterns.txt "[allow-binary]
docs/$tn.md"; git add -A
expect "[allow-binary] entry is scanned" 1
new_repo; put scripts/leak-patterns.txt "[allow]
$B"; git add -A
expect "[allow] entry the gate does not allow is scanned" 1
new_repo; mkdir -p scripts; cp "$here/leak-patterns.txt" scripts/; git add -A
LEAK_GATE_EXTRA="$extra" expect "the real patterns file passes, with private patterns" 0
git commit -q -m x
LEAK_GATE_EXTRA="$extra" expect "the real patterns file passes in history" 0 --history
new_repo; put a.txt ok; git add -A
custom_gate ""
{ printf 'ownerword\n'; cat "$here/leak-patterns.txt"; } > "$cg/leak-patterns.txt"
expect "literal word as a public pattern is rejected" 2
expect_out "and says to use the private file" 'private'
printf '[allow]\n%s\n' "$usdc" > "$work/allowx.txt"
LEAK_GATE_EXTRA="$work/allowx.txt" expect "[allow] in the private file is rejected" 2

echo "== N2: slow inputs finish (each took minutes before)"
# expect_fast NAME EXPECTED PERL_PRINT: a one-file repo whose content perl
# prints; the gate must exit EXPECTED within 10 seconds.
expect_fast() {
  new_repo
  perl -e "$3" > a.txt
  git add -A
  start=$(date +%s)
  LEAK_GATE_FILE_TIMEOUT=10 cap=20 expect "$1" "$2"
  took=$(( $(date +%s) - start ))
  if [ "$took" -le 10 ]; then ok "$1: ${took}s"; else bad "$1: took ${took}s"; fi
}
expect_fast "60 letters, 10 ones, zz" 1 "print 'a' x 60, '1' x 10, qq(zz\n)"
expect_fast "100000 ones, zz" 1 "print '1' x 100000, qq(zz\n)"
expect_fast "chat_id and 5000 spaces, 20 lines" 0 "print qq(chat_id ), ' ' x 5000, qq(x\n) for 1..20"
expect_fast "user, 800 spaces, x" 0 "print 'user', ' ' x 800, qq(x\n)"
expect_fast "user, 3000 newlines, x" 0 "print 'user', qq(\n) x 3000, qq(x\n)"
expect_fast "chat brace without a close, 200 lines" 0 "print qq(\"chat\": {), 'l' x 2000, qq(\n) for 1..200"
new_repo; perl -e "print 'q', qq(\n) x 400, qq(x\n)" > a.txt; git add -A
printf 'q[[:space:]]*[[:space:]]*[[:space:]]*[[:space:]]*[0-9]\n' > "$work/slow.txt"
LEAK_GATE_FILE_TIMEOUT=1 LEAK_GATE_EXTRA="$work/slow.txt" cap=20 expect "a file that takes too long fails closed" 2
expect_out "and says so" 'took more than 1 s'
new_repo; perl -e "print 'x' x 300" > a.txt; git add -A
LEAK_GATE_MAX_BYTES=200 expect "a file over the size limit fails closed" 1
expect_out "and says so" '^a\.txt:0: .*too large'
one_file "whitespace runs and blank lines" 1 "a      b
	  

via $tn"
expect_out "keep line numbers" '^sample\.txt:4: '
one_file "placeholders still pass" 0 "\"Pool2Vault${sys:0:26}\" \"Mint${sys:0:30}111111111""2\""

echo "== N3: every path of a history blob"
new_repo; printf 'owner wallet %s\n' "$B" > notes.txt; commit leak
put package.json '{}'; git mv notes.txt package-lock.json; commit lock
expect "blob first at a normal path, later at a lockfile path" 1 --history
expect_out "reported under the normal path" '^notes\.txt \(blob'
new_repo; put package.json '{}'; printf '%s\n' "$B" > "package-lock.json
x"; commit ok
expect "newline in a lockfile-like path" 1 --history

echo "== N4: paths matching private patterns are withheld"
new_repo; put "SecretOwner-notes.md" x; put secretowner.txt "via $tn"; git add -A
LEAK_GATE_EXTRA="$extra" expect "private file name and content hit" 1
expect_out "name hit is withheld" '^<path withheld [0-9]+>:0: private-pattern-2$'
expect_out "content hit is withheld" '^<path withheld [0-9]+>:1: \(\?i\)\[a-z0-9-\]\+\\\.ts\\\.net'
expect_no_out "no private text (1)" "ecretOwner"
expect_no_out "no private text (2)" "ecretowner"

echo "== minor: validator, empty private file, invisible characters"
mkdir -p "$work/stub"; printf '#!/bin/sh\nexit 1\n' > "$work/stub/grep"; chmod +x "$work/stub/grep"
new_repo; put a.txt ok; git add -A
for p in 'a\\(?=b)' '\\(?#x)y' 'x\\(?!y)'; do
  printf '%s\n' "$p" > "$work/esc.txt"
  PATH="$work/stub:$PATH" LEAK_GATE_EXTRA="$work/esc.txt" expect "escaped backslash before (? is rejected: $p" 2
done
: > "$work/empty.txt"
LEAK_GATE_EXTRA="$work/empty.txt" expect "empty private file" 0
expect_out "warns" 'holds no patterns'
for c in 'box.tailnet.\342\200\213ts.net' 'box.tailnet.\302\255ts.net' 'box.tailnet.\342\201\240ts.net' 'box.tailnet.\357\273\277ts.net' '/\342\200\213Users/someone/x'; do
  new_repo; printf "via $c\n" > a.txt; git add -A
  expect "invisible character: $c" 1
done
new_repo; printf 'x\n' > "$(printf 'box.tailnet.\342\200\214ts.net.txt')"; git add -A
expect "invisible character in a file name" 1

echo "== fixtures: the placeholder rule exempts only base58 runs"
LEAK_GATE_EXTRA="$extra" one_file "banned word glued to ten 1s" 1 "secret""owner1111111111"
LEAK_GATE_EXTRA="$extra" one_file "banned word glued to a placeholder" 1 "Secret""OwnerMint${sys:0:30}"
LEAK_GATE_EXTRA="$extra" one_file "banned word glued to 32 ones" 1 "xsecret""owner${sys}"

total=$((pass + fail))
echo "$pass/$total passed"
[ "$fail" -eq 0 ]
