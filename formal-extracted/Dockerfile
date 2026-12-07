# The pinned linux/amd64 environment for the Rust-to-Lean extraction (README.md here):
# Lean, Charon, Aeneas, the Rust nightly Charon needs, Aeneas's Lean library
# and Mathlib, ready to run extract.sh --check and check.sh with no network.
#
# Built and run by scripts/check-extracted.sh (the build context is the
# repository root; Dockerfile.dockerignore here limits it to the files below).
# Every download is pinned by commit, image digest or sha256:
#
# - Debian trixie-slim by image digest, its packages from the Debian snapshot
#   of the image's own date (signed by the Debian archive keys);
# - Lean's official release tarball, by sha256;
# - Aeneas's prebuilt Linux release for the pinned commit, by sha256. It holds
#   the `aeneas` binary and `charon`/`charon-driver` built at Aeneas's
#   charon-pin (the commits extract.sh checks);
# - rustup-init by sha256; the nightly toolchain comes through rustup, which
#   checks each component against the channel manifest's sha256;
# - the Lean packages as shallow clones at the revisions in lake-manifest.json;
#   Mathlib's compiled files from its cache (`lake exe cache get`), only for
#   the Mathlib modules Aeneas imports; Aeneas's Lean library compiled here
#   from its pinned source;
# - the program's Cargo dependencies by Cargo.lock's checksums.

FROM debian:trixie-slim@sha256:ab3b3c8c5159eebfca4376430132d53c4d425f869c765ecbe47177a030da575d

ARG DEBIAN_SNAPSHOT=20261123T000000Z
RUN printf '%s\n' \
      'Types: deb' \
      "URIs: http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}" \
      'Suites: trixie trixie-updates' \
      'Components: main' \
      'Signed-By: /usr/share/keyrings/debian-archive-keyring.pgp' \
      'Check-Valid-Until: no' \
      '' \
      'Types: deb' \
      "URIs: http://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT}" \
      'Suites: trixie-security' \
      'Components: main' \
      'Signed-By: /usr/share/keyrings/debian-archive-keyring.pgp' \
      'Check-Valid-Until: no' \
      > /etc/apt/sources.list.d/debian.sources \
 && apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git jq ripgrep zstd \
 && rm -rf /var/lib/apt/lists/*

# Lean (matches lean-toolchain; check.sh refuses any other version).
ARG LEAN_VERSION=4.36.0
ARG LEAN_SHA256=2b7ab1ed8b92d2e6abfaf41344823b510064dbc9c0260cac73eb496ab2dea6eb
RUN curl -fsSL --retry 3 -o /tmp/lean.tar.zst \
      "https://github.com/leanprover/lean4/releases/download/v${LEAN_VERSION}/lean-${LEAN_VERSION}-linux.tar.zst" \
 && echo "${LEAN_SHA256}  /tmp/lean.tar.zst" | sha256sum --check --strict \
 && mkdir -p /opt/lean \
 && tar --zstd -xf /tmp/lean.tar.zst -C /opt/lean --strip-components=1 \
 && rm /tmp/lean.tar.zst

# Aeneas release nightly-2026.12.06-7d2dc39 (commit 7d2dc3990a59...), which
# bundles Charon 0.1.336 at e24d723784bb. The release's compiled Lean library
# is not used: its build records name the absolute paths of precompiled
# modules on the release machine, so Lake rebuilds it anywhere else.
ARG AENEAS_TAG=nightly-2026.12.06-7d2dc39
ARG AENEAS_SHA256=c9f6cd72aa7c83dee711df34cea76002f34b03729bc60b7f74166725226c6225
RUN curl -fsSL --retry 3 -o /tmp/aeneas.tar.gz \
      "https://github.com/AeneasVerif/aeneas/releases/download/${AENEAS_TAG}/aeneas-linux-x86_64.tar.gz" \
 && echo "${AENEAS_SHA256}  /tmp/aeneas.tar.gz" | sha256sum --check --strict \
 && mkdir -p /opt/aeneas \
 && tar -xzf /tmp/aeneas.tar.gz -C /opt/aeneas --no-same-owner \
      aeneas charon charon-driver rust-toolchain \
 && chmod -R a+rX /opt/aeneas \
 && rm /tmp/aeneas.tar.gz

RUN useradd --create-home --home-dir /opt/verifier --uid 1000 verifier && mkdir /work && chown verifier /work
USER verifier
ENV PATH=/opt/verifier/.cargo/bin:/opt/aeneas:/opt/lean/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    CHARON=/opt/aeneas/charon \
    AENEAS=/opt/aeneas/aeneas \
    CI=true
# CI=true makes Aeneas's lakefile skip precompiling AeneasMeta into a shared
# library, which nothing here needs.

# rustup and the nightly Charon was built against (its rust-toolchain file).
# The minimal profile is enough to run Charon (it needs rustc's own
# librustc_driver, not rustc-dev); the extraction output is the same.
ARG RUSTUP_VERSION=1.29.3
ARG RUSTUP_SHA256=b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55
RUN curl -fsSL --retry 3 -o /tmp/rustup-init \
      "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/x86_64-unknown-linux-gnu/rustup-init" \
 && echo "${RUSTUP_SHA256}  /tmp/rustup-init" | sha256sum --check --strict \
 && chmod +x /tmp/rustup-init \
 && /tmp/rustup-init -y --no-modify-path --profile minimal --default-toolchain none \
 && rm /tmp/rustup-init \
 && channel=$(sed -n 's/^channel = "\(.*\)"/\1/p' /opt/aeneas/rust-toolchain) \
 && rustup toolchain install "$channel" --profile minimal \
 && rustup default "$channel" \
 && charon version

WORKDIR /work

# The program workspace's Cargo dependencies, so the extraction runs offline
# (Charon loads the whole workspace, though it translates only vault-core).
COPY --chown=verifier programs/vault/Cargo.toml programs/vault/Cargo.lock programs/vault/
COPY --chown=verifier programs/vault/core/Cargo.toml programs/vault/core/
RUN mkdir -p programs/vault/src programs/vault/core/src \
 && touch programs/vault/src/lib.rs programs/vault/core/src/lib.rs \
 && cd programs/vault && cargo fetch --locked \
 && rm -rf src core/src

# The Lean packages, shallow-cloned at the manifest's revisions; Mathlib's
# compiled files for the modules Aeneas imports, from Mathlib's cache; then
# Aeneas's library, compiled from source. With MATHLIB_FROM_SOURCE=1 the
# cache is skipped and those Mathlib modules are compiled here too, so no
# compiled file is downloaded (much slower).
ARG MATHLIB_FROM_SOURCE=0
COPY --chown=verifier formal/lakefile.lean formal/lake-manifest.json formal/lean-toolchain formal/
COPY --chown=verifier formal-extracted/lakefile.lean formal-extracted/lake-manifest.json formal-extracted/lean-toolchain formal-extracted/
RUN cd formal-extracted \
 && jq -r '.packages[] | select(.type == "git") | "\(.name) \(.url) \(.rev)"' lake-manifest.json \
    | while read -r name url rev; do \
        dir=".lake/packages/$name"; \
        git init -q "$dir" && git -C "$dir" remote add origin "$url" \
        && git -C "$dir" fetch -q --depth 1 origin "$rev" \
        && git -C "$dir" -c advice.detachedHead=false checkout -q FETCH_HEAD || exit 1; \
      done \
 && if [ "$MATHLIB_FROM_SOURCE" != 1 ]; then \
      lake exe cache get $(rg -o --no-filename -r '$2' \
        '^(public )?import (Mathlib[.A-Za-z0-9_]*)' .lake/packages/aeneas/backends/lean | sort -u) \
      && rm -rf "$HOME/.cache/mathlib"; \
    fi \
 && lake build Aeneas
