#!/usr/bin/env bash
# Leak gate: refuses personal data in this repository.
#
#   scripts/leak-gate.sh                    every tracked file (working tree)
#   scripts/leak-gate.sh --staged           staged content and the next
#                                           commit's author and committer
#   scripts/leak-gate.sh --history [ARGS]   every commit and annotated tag in
#                                           ARGS (git rev-list arguments,
#                                           default --all): messages,
#                                           identities, file names, blobs,
#                                           plus the names of all local refs
#   scripts/leak-gate.sh --message FILE     a commit message file
#
# File and directory names are scanned as well as contents (reported as line
# 0). Patterns come from scripts/leak-patterns.txt and, when LEAK_GATE_EXTRA is
# set, from that file too (personal patterns: their hits print as
# "private-pattern-<n>", and a path that matches one prints as
# "<path withheld n>", so no personal text reaches a log).
# Exit 0 when clean; exit 1 and print "path:line: pattern" for every hit;
# exit 2 on usage, pattern or git errors, or when a file takes longer than
# LEAK_GATE_FILE_TIMEOUT seconds (default 30) to scan. A file larger than
# LEAK_GATE_MAX_BYTES (default 32 MiB) is reported as a hit, not scanned.
#
# Portable to bash 3.2 and BSD tools (macOS) as well as GNU (Linux). Patterns
# are POSIX extended regular expressions; grep checks their syntax and one perl
# pass (perl 5 ships with macOS and Ubuntu) runs them all, because BSD grep
# takes about 30 s per 10 MB for this pattern set.
set -u
export LC_ALL=C

die() { echo "leak-gate: $*" >&2; exit 2; }
usage() { die "usage: leak-gate.sh [--staged | --history [<rev-list args>...] | --message <file>]"; }

mode=tracked
case "${1:-}" in
  "") [ $# -eq 0 ] || usage ;;
  --staged) mode=staged; [ $# -eq 1 ] || usage ;;
  --history) mode=history; shift ;;
  --message)
    mode=message
    [ $# -eq 2 ] || usage
    msgfile=$2
    case "$msgfile" in /*) ;; *) msgfile="$PWD/$msgfile" ;; esac
    [ -r "$msgfile" ] || die "cannot read $msgfile"
    ;;
  *) usage ;;
esac

command -v perl > /dev/null 2>&1 || die "perl is required"
here=$(cd "$(dirname "$0")" && pwd)
patterns_file="$here/leak-patterns.txt"
self_path=scripts/leak-patterns.txt
# GitHub noreply emails are accepted by shape; group 2 is the login.
noreply_re='^([0-9]+\+)?([A-Za-z0-9-]+)@users\.noreply\.github\.com$'
top=$(git rev-parse --show-toplevel 2>/dev/null) || die "not in a git repository"
cd "$top" || exit 2

tmp=$(mktemp -d "${TMPDIR:-/tmp}/leak-gate.XXXXXX") || die "mktemp failed"
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/p"
for f in report patterns allow allow-binary cand names index raw; do : > "$tmp/$f"; done
nl=$'\n'
sep=$'\001'
allow_ident=$nl

# ---------------------------------------------------------------- patterns
nx=0
b58_entry='^[1-9A-HJ-NP-Za-km-z]{32,88}$'
metachar='[][()|\*+?{}^$]'
add_pattern() { # add_pattern KIND RAW WHERE
  re=$2 ci=0
  case "$re" in "(?i)"*) ci=1; re=${re#"(?i)"} ;; esac
  [ -n "$re" ] || die "$3: empty pattern"
  if [ "$1" = generic ] && ! [[ $re =~ $metachar ]]; then
    die "$3: a public pattern must be a regular expression (one of [ ( | \\ * + ? { ^ \$); put literal words in the private patterns file"
  fi
  grep -E -e "$re" < /dev/null > /dev/null 2>&1
  [ $? -le 1 ] || die "$3: invalid extended regular expression"
  if [ "$1" = extra ]; then
    nx=$((nx + 1))
    name="private-pattern-$nx"
  else
    name=$2
  fi
  case "$name$re" in *"$sep"*|*"$nl"*) die "$3: control characters are not allowed" ;; esac
  printf '%s\001%s\001%s\001%s\n' "$1" "$ci" "$name" "$re" >> "$tmp/patterns"
}
load() { # load FILE KIND
  section=patterns lineno=0
  while IFS= read -r line || [ -n "$line" ]; do
    lineno=$((lineno + 1))
    line=${line%$'\r'}
    if [ "$2" = extra ]; then where="LEAK_GATE_EXTRA line $lineno"; else where="$1:$lineno"; fi
    case "$line" in ""|"#"*) continue ;; esac
    case "$line" in
      "[allow]"|"[allow-binary]")
        [ "$2" = generic ] || die "$where: $line belongs in $self_path"
        section=$line
        continue
        ;;
      "[allow-identity]")
        [ "$2" = extra ] || die "$where: [allow-identity] belongs in the private patterns file (LEAK_GATE_EXTRA), not in $self_path"
        section=$line
        continue
        ;;
    esac
    case "$section" in
      patterns) add_pattern "$2" "$line" "$where" ;;
      "[allow]")
        [[ $line =~ $b58_entry ]] ||
          die "$where: [allow] entries must be one exact base58 address (32-88 characters)"
        printf '%s\n' "$line" >> "$tmp/allow"
        ;;
      "[allow-identity]")
        [ ${#line} -ge 6 ] || die "$where: [allow-identity] entries must be 6 or more characters"
        case "$line" in *[[:cntrl:]]*) die "$where: control characters are not allowed" ;; esac
        allow_ident="$allow_ident$line$nl"
        ;;
      "[allow-binary]")
        case "$line" in
          *"*"*|*"?"*|*"["*|/*|*/|.|..) die "$where: [allow-binary] entries must be exact file paths" ;;
        esac
        [ ${#line} -ge 3 ] || die "$where: [allow-binary] entries must be exact file paths"
        printf '%s\n' "$line" >> "$tmp/allow-binary"
        ;;
    esac
  done < "$1"
}
[ -r "$patterns_file" ] || die "cannot read $patterns_file"
load "$patterns_file" generic
if [ -n "${LEAK_GATE_EXTRA:-}" ]; then
  [ -f "$LEAK_GATE_EXTRA" ] && [ -r "$LEAK_GATE_EXTRA" ] ||
    die "LEAK_GATE_EXTRA is set but is not a readable file: $LEAK_GATE_EXTRA"
  load "$LEAK_GATE_EXTRA" extra
  [ "$nx" -gt 0 ] ||
    echo "leak-gate: warning: LEAK_GATE_EXTRA holds no patterns; only generic patterns are active" >&2
fi

# ------------------------------------------------------------------ inputs
# Each queued record is REAL (where the bytes are), PATH (repository path, or
# empty), DISPLAY (how hits are reported) and KIND: "file", "link" (a symlink
# target) or "text" (content the gate prepared itself). The scanner picks the
# rules from PATH: the patterns file, a lockfile, or everything else.
nf=0
finding() { printf '%s:%s: %s\n' "$1" "$2" "$3" >> "$tmp/report"; }
queue() { printf '%s\0%s\0%s\0%s\0' "$@" >> "$tmp/cand"; }
newfile() { nf=$((nf + 1)); pf="$tmp/p/$nf"; }
in_list() { case "$2" in *"$nl$1$nl"*) return 0 ;; esac; return 1; }

consider() { # REAL DISPLAY PATH
  real=$1
  case "$real" in /*) ;; *) real="./$real" ;; esac   # a name may start with "-"
  if [ -L "$real" ]; then
    newfile
    readlink "$real" > "$pf"
    queue "$pf" "$3" "$2" link
  elif [ -f "$real" ]; then
    queue "$real" "$3" "$2" file
  fi
}

text_record() { # DISPLAY TEXT
  newfile
  printf '%s\n' "$2" > "$pf"
  queue "$pf" "" "$1" text
}

check_ident() { # LABEL ROLE NAME EMAIL
  case "$3$4" in
    *[[:cntrl:]]*) finding "$1" 0 "$2 name or email contains control characters" ;;
  esac
  login=
  if [[ $4 =~ $noreply_re ]]; then
    login=${BASH_REMATCH[2]}
  elif ! in_list "$4" "$allow_ident"; then
    text_record "$1 $2 email" "$4"
    finding "$1" 0 "$2 email is not a GitHub noreply address (<id>+<login>@users.noreply.github.com)"
  fi
  # A name equal to the login of an accepted noreply email reveals nothing new.
  [ -n "$login" ] && [ "$3" = "$login" ] && return 0
  in_list "$3" "$allow_ident" || text_record "$1 $2 name" "$3"
}

check_var_ident() { # ROLE VAR
  id=$(git var "$2" 2>/dev/null) || return 0
  email=${id#*<}
  check_ident "next commit" "$1" "${id%% <*}" "${email%%>*}"
}

add_message() { # FILE DISPLAY: comment lines and the part below the scissors dropped
  newfile
  : > "$pf"
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "# ------------------------ >8 ------------------------"*) break ;;
      "#"*) printf '\n' >> "$pf" ;;
      *) printf '%s\n' "$line" >> "$pf" ;;
    esac
  done < "$1"
  queue "$pf" "" "$2" text
}

add_tag() { # SHA: an annotated tag object's name, tagger and message
  label="tag ${1:0:12}"
  newfile; tobj=$pf
  git cat-file tag "$1" > "$tobj" || die "git cat-file tag failed"
  newfile; tmsg=$pf
  : > "$tmsg"
  head=1
  while IFS= read -r line || [ -n "$line" ]; do
    if [ "$head" = 1 ]; then
      case "$line" in
        "") head=0 ;;
        "tag "*) text_record "$label name" "${line#tag }" ;;
        "tagger "*)
          t=${line#tagger }
          email=${t#*<}
          check_ident "$label" tagger "${t%% <*}" "${email%%>*}"
          ;;
      esac
    else
      case "$line" in "-----BEGIN "*" SIGNATURE-----") break ;; esac
      printf '%s\n' "$line" >> "$tmsg"
    fi
  done < "$tobj"
  queue "$tmsg" "" "$label message" text
}

case "$mode" in
  tracked)
    git ls-files -z > "$tmp/files" || die "git ls-files failed"
    cp "$tmp/files" "$tmp/names"
    cp "$tmp/files" "$tmp/index"
    while IFS= read -r -d '' path; do
      consider "$path" "$path" "$path"
    done < "$tmp/files"
    ;;
  staged)
    git ls-files -z > "$tmp/index" || die "git ls-files failed"
    git diff --cached --name-only -z --diff-filter=ACMRT > "$tmp/files" || die "git diff failed"
    cp "$tmp/files" "$tmp/names"
    mkdir "$tmp/idx"
    git checkout-index --prefix="$tmp/idx/" -z --stdin < "$tmp/files" || die "git checkout-index failed"
    while IFS= read -r -d '' path; do
      consider "$tmp/idx/$path" "$path" "$path"
    done < "$tmp/files"
    check_var_ident author GIT_AUTHOR_IDENT
    check_var_ident committer GIT_COMMITTER_IDENT
    ;;
  message)
    add_message "$msgfile" "commit message"
    ;;
  history)
    [ $# -gt 0 ] || set -- --all
    git rev-list "$@" > /dev/null 2>&1 || die "git rev-list $* failed"
    # Messages, authors and committers: six NUL-separated fields per commit.
    git log -z --format="%H%x00%an%x00%ae%x00%cn%x00%ce%x00%B" "$@" > "$tmp/log" || die "git log failed"
    while IFS= read -r -d '' sha; do
      IFS= read -r -d '' an; IFS= read -r -d '' ae
      IFS= read -r -d '' cn; IFS= read -r -d '' ce
      IFS= read -r -d '' msg || true
      label="commit ${sha:0:12}"
      text_record "$label message" "$msg"
      check_ident "$label" author "$an" "$ae"
      check_ident "$label" committer "$cn" "$ce"
    done < "$tmp/log"
    # Annotated tags in the range.
    git rev-list --objects "$@" |
      git cat-file --batch-check='%(objecttype) %(objectname) %(rest)' > "$tmp/objects" ||
      die "git cat-file failed"
    while read -r type sha rest; do
      [ "$type" = tag ] && add_tag "$sha"
    done < "$tmp/objects"
    # Names of every local ref.
    newfile
    git for-each-ref --format='%(refname)' > "$pf" || die "git for-each-ref failed"
    queue "$pf" "" "ref names" text
    # Every path any commit touched, and every (blob, path) pair it added.
    git log -z --format= --name-only --no-renames -m --root "$@" > "$tmp/names" || die "git log failed"
    cp "$tmp/names" "$tmp/index"
    git log -z --format= --raw --no-abbrev --no-renames -m --root "$@" > "$tmp/raw" || die "git log failed"
    ;;
esac

# ----------------------------------------------------------------- scanning
# One perl pass runs every pattern over every queued file and name.
read -r -d '' scanner <<'PERL'
use strict;
use POSIX ();
my ($patf, $allowf, $binf, $candf, $namesf, $indexf, $rawf, $self) = @ARGV;
my $timeout = $ENV{LEAK_GATE_FILE_TIMEOUT} || 30;
my $maxbytes = $ENV{LEAK_GATE_MAX_BYTES} || 32 * 1024 * 1024;
sub slurp {
  my ($f) = @_;
  open(my $h, '<:raw', $f) or die "leak-gate: cannot read $f\n";
  local $/;
  my $c = <$h>;
  close $h;
  return defined $c ? $c : '';
}
sub safe { my ($s) = @_; $s =~ s/[\x00-\x1f\x7f]/?/g; return $s; }
sub records {
  my @r = split /\0/, slurp($_[0]), -1;
  pop @r if @r && $r[-1] eq '';
  return @r;
}

# Reject constructs that grep and perl read differently.
sub dialect_check {
  my ($re, $name) = @_;
  my $why;
  $why = 'a backslash before a letter or digit' if $re =~ /\\[A-Za-z0-9]/;
  $why = 'an interval without a lower bound' if $re =~ /\{,/;
  $why = '"(*"' if $re =~ /\(\*/;
  my $in = 0;
  for (my $i = 0; !$why && $i < length $re; $i++) {
    my $ch = substr($re, $i, 1);
    if (!$in) {
      if ($ch eq '\\') { $i++; next; }
      if ($ch eq '(' && substr($re, $i + 1, 1) eq '?') {
        $why = '"(?" (only a leading "(?i)" is allowed)';
      } elsif ($ch eq '[') {
        $in = 1;
        $i++ if substr($re, $i + 1, 1) eq '^';
        $i++ if substr($re, $i + 1, 1) eq ']';
      }
    } else {
      if ($ch eq '[' && substr($re, $i + 1, 1) =~ /[:.=]/) {
        my $close = substr($re, $i + 1, 1) . ']';
        my $j = index($re, $close, $i + 2);
        $i = $j + 1 if $j > 0;
      } elsif ($ch eq '\\') {
        $why = 'a backslash inside [...]';
      } elsif ($ch eq ']') {
        $in = 0;
      }
    }
  }
  die "leak-gate: pattern $name uses $why, which grep and perl read differently\n" if $why;
}

my (@pat, @private);
for my $line (split /\n/, slurp($patf)) {
  my ($kind, $ci, $name, $re) = split /\x01/, $line, 4;
  dialect_check($re, $name);
  my $src = $ci ? lc $re : $re;
  my $qr = eval { qr/$src/m };
  die "leak-gate: perl cannot compile pattern $name\n" unless $qr;
  die "leak-gate: pattern $name matches empty text\n" if '' =~ $qr;
  push @pat, [$kind, $ci, $name, $qr];
  push @private, [$ci, $qr] if $kind eq 'extra';
}
push @pat, ['b58', 0, 'base58-address', qr/[1-9A-HJ-NP-Za-km-z]{32,}/];
# Test placeholders: a short readable prefix (at most 20 characters, with a
# run of three lower-case letters) padded with twelve or more 1s, such as
# ResearchMint1111.... No real address ends in twelve 1s. Linear time.
my $placeholder = qr/\A(?=[A-Za-z0-9]{0,17}[a-z]{3})[A-Za-z0-9]{3,20}?(?<!1)1{12,}+[2-9]?\z/;
my %allow = map { $_ => 1 } grep { length } split /\n/, slurp($allowf);
my %allowbin = map { $_ => 1 } grep { length } split /\n/, slurp($binf);
my %index = map { $_ => 1 } grep { length } records($indexf);

# Characters that do not render: U+200B-U+200D, U+2060, U+FEFF, U+00AD.
my $invisible = qr/\xE2\x80[\x8B-\x8D]|\xE2\x81\xA0|\xEF\xBB\xBF|\xC2\xAD/;

# A display string (a path) that matches a personal pattern is withheld.
my (%withheld, $nwithheld);
sub shown {
  my ($d) = @_;
  return $withheld{$d} if exists $withheld{$d};
  my $l = lc $d;
  (my $v = $d) =~ s/$invisible//g;
  my $lv = lc $v;
  for my $p (@private) {
    my ($ci, $qr) = @$p;
    if (($ci ? $l : $d) =~ $qr || ($ci ? $lv : $v) =~ $qr) {
      return $withheld{$d} = '<path withheld ' . ++$nwithheld . '>';
    }
  }
  return $withheld{$d} = safe($d);
}

my %seen;
sub hit {
  my $k = shown($_[0]) . ":$_[1]: $_[2]";
  print "$k\n" unless $seen{$k}++;
}

# Fail closed when one file takes too long.
my $current = '';
$SIG{ALRM} = sub {
  syswrite(STDERR, "leak-gate: scanning $current took more than $timeout s; failing closed (exit 2)\n");
  POSIX::_exit(2);
};
sub guarded {
  my ($display, $code) = @_;
  $current = shown($display);
  alarm $timeout;
  $code->();
  alarm 0;
}

# scan TEXT CLASS DISPLAY ISNAME. CLASS "all" gets every pattern, "lock" all
# but base58-address, "self" every pattern except that a line equal to a
# generic pattern's definition is not checked against that pattern.
sub scan1 {
  my ($text, $cls, $display, $isname) = @_;
  my $lower;
  for my $p (@pat) {
    my ($kind, $ci, $name, $qr) = @$p;
    next if $kind eq 'b58' && $cls eq 'lock';
    my $t;
    if ($ci) { $lower = lc $text unless defined $lower; $t = \$lower; } else { $t = \$text; }
    my ($from, $line) = (0, 1);
    pos($$t) = undef;
    while ($$t =~ /$qr/g) {
      my ($s, $e) = ($-[0], $+[0]);
      if ($kind eq 'b58') {
        my $run = substr($$t, $s, $e - $s);
        next if $allow{$run} || $run =~ $placeholder;
      }
      if ($cls eq 'self' && $kind eq 'generic') {
        my $ls = rindex($text, "\n", $s) + 1;
        my $le = index($text, "\n", $s);
        $le = length $text if $le < 0;
        next if substr($text, $ls, $le - $ls) eq $p->[4];
      }
      $line += (substr($$t, $from, $s - $from) =~ tr/\n//);
      $from = $s;
      hit($display, $isname ? 0 : $line, $name);
      my $next = index($$t, "\n", $e);
      last if $next < 0;
      pos($$t) = $next + 1;
    }
  }
}
# Whitespace runs are collapsed (line breaks kept) so no pattern backtracks
# over them; NUL bytes (UTF-16, binary) and invisible characters are also
# scanned with those removed.
sub collapse { my ($s) = @_; $s =~ s/[ \t\r\f\x0B]{2,}/ /g; return $s; }
sub scan {
  my ($text, $cls, $display, $isname) = @_;
  scan1(collapse($text), $cls, $display, $isname);
  if (index($text, "\0") >= 0 || $text =~ $invisible) {
    (my $s = $text) =~ tr/\0//d;
    $s =~ s/$invisible//g;
    scan1(collapse($s), $cls, $display, $isname);
  }
}
for my $p (@pat) { push @$p, collapse($p->[2]); }

# The patterns file: pattern lines get the "self" rules, comments and
# allow-list entries every pattern.
sub scan_patterns_file {
  my ($c, $display) = @_;
  my ($pl, $other, $sec) = ('', '', 'patterns');
  for my $line (split /\n/, $c, -1) {
    (my $l = $line) =~ s/\r\z//;
    if ($l =~ /\A\[allow(-identity|-binary)?\]\z/) { $sec = 'allow'; }
    if ($sec eq 'patterns' && $l ne '' && $l !~ /\A#/) { $pl .= "$l\n"; $other .= "\n"; }
    else { $pl .= "\n"; $other .= "$line\n"; }
  }
  scan($pl, 'self', $display, 0);
  scan($other, 'all', $display, 0);
}

my $media_ext = qr/\.(png|jpe?g|gif|webp|tiff?|heic|heif|bmp|ico|psd|avif|pdf|zip|gz|tgz|bz2|xz|zst|7z|rar|tar|jar|war|whl|apk|dmg|iso|docx?|xlsx?|pptx?|od[tsp]|epub|key|pages|numbers|mp3|mp4|m4a|mov|wav|avi|mkv|flac|ogg|sqlite|db)$/i;
my $media_magic = qr/\A(?:\x89PNG|\xFF\xD8\xFF|GIF8|%PDF|PK\x03\x04|PK\x05\x06|\x1F\x8B|BZh|\xFD7zXZ|7z\xBC\xAF|Rar!|II\*\x00|MM\x00\*|RIFF|\xD0\xCF\x11\xE0|\x28\xB5\x2F\xFD|SQLite format)/;

sub is_real_lockfile { # a known lockfile with its manifest beside it
  my ($path) = @_;
  my ($dir, $base) = $path =~ m{\A(.*/)?([^/]*)\z}s;
  $dir = '' unless defined $dir;
  my $m;
  $m = 'package.json' if $base =~ /\A(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)\z/;
  $m = 'Cargo.toml' if $base eq 'Cargo.lock';
  $m = 'pyproject.toml' if $base eq 'poetry.lock' || $base eq 'uv.lock';
  return $m && $index{"$dir$m"};
}
sub rules_for { # PATH KIND -> patfile, lock or all
  my ($path, $kind) = @_;
  return 'all' if $kind ne 'file' || $path eq '';
  return 'patfile' if $path eq $self;
  return 'lock' if is_real_lockfile($path);
  return 'all';
}

sub check_file {
  my ($c, $rules, $path, $display, $kind) = @_;
  if (length($c) > $maxbytes) {
    hit($display, 0, "too large to scan (over $maxbytes bytes): split or remove it");
    return;
  }
  if ($kind eq 'file' && ($path =~ $media_ext || $c =~ $media_magic) && !$allowbin{$path}) {
    hit($display, 0, 'image, PDF or archive: check it for hidden metadata, then list its path in [allow-binary]');
    return;
  }
  guarded($display, sub {
    if ($rules eq 'patfile') { scan_patterns_file($c, $display); }
    else { scan($c, $rules, $display, 0); }
  });
}

my @rec = records($candf);
for (my $i = 0; $i + 3 < @rec; $i += 4) {
  my ($real, $path, $display, $kind) = @rec[$i .. $i + 3];
  check_file(slurp($real), rules_for($path, $kind), $path, $display, $kind);
}

# History blobs: every (blob, rules) pair from "git log --raw -z", each
# streamed once from one git cat-file --batch.
my (%job, @order);
my @raw = records($rawf);
for (my $i = 0; $i + 1 < @raw; $i += 2) {
  my ($meta, $path) = @raw[$i, $i + 1];
  my (undef, $mode, undef, $sha, $status) = split ' ', $meta;
  next if !defined $sha || $sha !~ /[1-9a-f]/ || $mode eq '160000';
  my $kind = $mode eq '120000' ? 'link' : 'file';
  my $rules = rules_for($path, $kind);
  my $k = "$sha $rules $kind";
  next if $job{$k};
  $job{$k} = [$sha, $rules, $path, "$path (blob " . substr($sha, 0, 12) . ")", $kind];
  push @order, $k;
}
if (@order) {
  my $list = "$rawf.shas";
  open(my $o, '>', $list) or die "leak-gate: cannot write $list\n";
  print $o "$job{$_}[0]\n" for @order;
  close $o;
  open(STDIN, '<', $list) or die "leak-gate: cannot read $list\n";
  open(my $g, '-|', 'git', 'cat-file', '--batch') or die "leak-gate: git cat-file failed\n";
  binmode $g;
  for my $k (@order) {
    my ($want, $rules, $path, $display, $kind) = @{$job{$k}};
    my $head = <$g>;
    die "leak-gate: git cat-file --batch ended early\n" unless defined $head;
    my ($sha, $type, $size) = split ' ', $head;
    die "leak-gate: git cat-file --batch: unexpected reply\n" unless $sha eq $want && defined $size;
    my $c = '';
    while (length($c) < $size) {
      my $n = read($g, $c, $size - length($c), length($c));
      die "leak-gate: git cat-file --batch read failed\n" unless $n;
    }
    read($g, my $lf, 1);
    check_file($c, $rules, $path, $display, $kind);
  }
  close $g or die "leak-gate: git cat-file --batch failed\n";
}
for my $name (grep { length } records($namesf)) {
  guarded($name, sub { scan($name, 'all', $name, 1); });
}
PERL

PERL_SIGNALS=unsafe perl -e "$scanner" "$tmp/patterns" "$tmp/allow" "$tmp/allow-binary" "$tmp/cand" \
  "$tmp/names" "$tmp/index" "$tmp/raw" "$self_path" >> "$tmp/report" ||
  exit 2

if [ -s "$tmp/report" ]; then
  sort -u "$tmp/report"
  exit 1
fi
exit 0
