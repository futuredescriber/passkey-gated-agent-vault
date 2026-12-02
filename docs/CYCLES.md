# Cycles and helper funding

Last checked against primary sources: **2026-12-01**; the contribution and
recipient were updated on 2026-12-02. **Pre-release design notes; nothing
here is deployed. The only conversion code is a local prototype, the Fueler
(Option C below).** Prices,
exchange rates, subnet parameters and pool liquidity change over time—check
every number again before committing funds or locking a canister.

## Summary

- Every opened vault pays `CYCLES_CONTRIBUTION` (`3,000,000` lamports =
  `0.003` SOL, a placeholder until real costs are measured) to the **cycles
  recipient**, `open`'s 11th account. That address is fixed when the program
  is built (`AGENT_VAULT_CYCLES_RECIPIENT`, no default), and the build fails
  if it is the helper's address. The helper gets only a network-fee refund
  (capped at `500,000` lamports; `10,000` lamports at zero priority fee, plus
  the bounded priority fee when configured).
- **Why a separate recipient:** the helper canister can **only** sign `open`
  transactions for its compiled vault program id, so a locked helper could
  never spend SOL sent to its own Solana address.
- **The recipient is meant to be a separate canister's own Solana address,
  and the route that turns its SOL into cycles is undecided** (the options
  below are not chosen; Option C, the Fueler, is a local prototype only). The
  local tests use a public TEST recipient, a placeholder address with no known
  key: never deploy a build made with it, not even on devnet.
- Without the contributions, the helper's address pays for failed
  transactions from its own SOL, so it needs a small balance to start
  (about 0.01 SOL).
- **No fee on trades** is built, and no conversion code apart from the
  Fueler prototype (Option C). Trades never invoke
  the helper, so taxing trades is unnecessary and would add on-chain complexity.

## Measured local numbers (`canisters/helper`, 2026-12-02, Iteration 2)

| Measurement | Value | Notes |
|---|---|---|
| Release Wasm size (`wasm32-unknown-unknown`, `opt-level = "z"`, LTO, `--features test-keys`) | `1,697,370` bytes (~1.62 MiB) | Measured with `canisters/helper/scripts/build.sh --features test-keys` on 2026-12-02, on the helper code of `d8193d4` (the RPC split). It was 1,686,930 on `feat/unified-trunk` and 1,635,605 in the fee recipient build |
| Compiled module SHA-256 (placeholder `VauLtProgram1111...`, public TEST recipient, 8-char groups) | `670bcdf0 6e82ef32 aa98d39a e1397396 1e191384 36813c84 1dcf8cf9 3efbf598` | Changes whenever code, `AGENT_VAULT_PROGRAM_ID` or `AGENT_VAULT_CYCLES_RECIPIENT` changes |
| Default cycles floor (`LimitsConfig::default().cycles_floor`) | `2T` cycles | Enforced before every outcall and threshold signature while keeping `health()` / `status()` reachable |

Real IC mainnet HTTPS outcall and SOL RPC cycle burns were **not** measured on
mainnet; PocketIC runs locally with mocked HTTP outcalls.

## Documented IC cycle pricing (primary sources, checked 2026-12-01)

Cycles are pegged to IMF Special Drawing Rights (XDR): **1T cycles = 1 XDR**
(roughly $1.35–$1.37 USD depending on FX). Subnet resource costs scale linearly
with subnet size (`13`-node standard application subnet = 1×; `34`-node
fiduciary subnet = `34/13` ≈ 2.62×).

| Resource / operation | 13-node subnet | 34-node fiduciary subnet | Primary source |
|---|---|---|---|
| Query call (`status`, `health`) | Free | Free | [IC Gas and cycles cost](https://internetcomputer.org/docs/building-apps/essentials/gas-cost) |
| Canister creation (one-time) | `0.5T` cycles (~$0.68) | `1.31T` cycles (~$1.79) | [IC Gas and cycles cost](https://internetcomputer.org/docs/building-apps/essentials/gas-cost) |
| Storage (Wasm heap + stable memory) | ~`10T` cycles / GiB / year | ~`26.15T` cycles / GiB / year | [IC Gas and cycles cost](https://internetcomputer.org/docs/building-apps/essentials/gas-cost) |
| Threshold Ed25519 signature (`sign_with_schnorr`) | `10B` cycles (`test_key_1`) | `26.15B` cycles (`key_1`) | [IC Threshold signatures fees](https://internetcomputer.org/docs/references/t-sigs-how-it-works#api-fees) |
| Threshold Ed25519 public key (`schnorr_public_key`) | Free | Free | [IC Gas and cycles cost](https://internetcomputer.org/docs/building-apps/essentials/gas-cost) |
| HTTPS outcalls (v2 pay-as-you-go) | Base + actual request/response bytes; max response 2 MB; unused cycles refunded | Scaled by `34/13` | [IC HTTPS outcalls](https://internetcomputer.org/docs/building-apps/network-features/using-http/https-outcalls/overview) |
| SOL RPC canister (if used instead of direct outcalls) | `((base + size + processing) × providers)` per call; unused attached cycles refunded | Scaled by `34/13` | [IC SOL RPC canister docs](https://internetcomputer.org/docs/building-apps/chain-fusion/solana/using-sol-rpc) |

### Rough idle and per-opening cost range

- **Idle storage:** At ~1.62 MiB Wasm plus a few MiB of heap/stable state (~5
  MiB total), idle storage is roughly `0.05T` cycles/year on a 13-node subnet
  (a few cents/year) or `0.13T` cycles/year on a 34-node subnet, before timer
  and outcall traffic.
- **Per vault opening:** One `key_1` Ed25519 signature costs `26.15B` cycles
  (~$0.036). Each opening also makes several replicated JSON-RPC reads across
  multiple providers (`getGenesisHash`, `getMultipleAccounts`,
  `getSignaturesForAddress`, `getTransaction`, `getFirstAvailableBlock`,
  `getEpochInfo`) plus non-replicated `getLatestBlockhash` and
  `sendTransaction`. Depending on provider count, response size and retry
  count, a clean opening falls roughly in the **$0.04 to $0.15** equivalent
  range (`~30B` to `~110B` cycles). Spam bursts or large transaction histories
  cost more, which is why the canister enforces per-minute rate limits,
  per-address cooldowns, daily opening caps and a cycles floor.
- **Freezing threshold & top-ups:** Anyone can top up cycles on a canister they
  do not control ([IC Cycles management](https://internetcomputer.org/docs/building-apps/canister-management/cycles-management)).
  If a canister hits zero cycles and runs past its `freezing_threshold`, the IC
  deletes its Wasm and state permanently—which for a locked canister is
  unrecoverable. Setting a long `freezing_threshold` (e.g., 365 days) and
  keeping a healthy reserve protects against unexpected depletion.

## Contribution formula

For a target sustainable contribution per vault:

```text
contribution_sol >= (opening_cycles_cost_usd + idle_share_usd) / (sol_usd * (1 - conversion_loss))
```

Using the rough range above (e.g., SOL ≈ $73, 1T cycles ≈ $1.35, 6%–10%
conversion/fee overhead):
- At **$0.04** per opening: break-even is roughly **0.0006 SOL** (`600,000`
  lamports)—covered by the current `0.003` SOL (`3,000,000` lamports)
  placeholder.
- At **$0.15** per opening: break-even is roughly **0.0022 SOL** (`2,200,000`
  lamports)—also below the current `0.003` SOL placeholder.

Real devnet/mainnet openings and retries must be measured before choosing the
final `CYCLES_CONTRIBUTION`.

## Options for SOL -> cycles (none deployed)

No direct, canonical SOL-to-cycles or ckSOL-to-cycles protocol service was
found on the Internet Computer as of 2026-12-01. The Cycles Minting Canister
accepts ICP.

### Option A: Prepaid cycles + manual top-up (simplest, fewest moving parts)
- Prepay cycles on both the helper canister and the static-page canister, set a
  long `freezing_threshold`, and allow anyone to top up cycles.
- Keep zero swap or bridge code inside the helper canister.
- Whoever controls the cycles recipient converts the SOL it collects to ICP
  and tops up cycles manually when balances justify it.

### Option B: Automated `SOL -> ckSOL -> ICP -> cycles` (separate converter canister)
External systems involved if ever automated:
1. **Solana network + ckSOL minter (`lh22c-kyaaa-aaaar-qb5nq-cai`)**
   ([dfinity/cksol](https://github.com/dfinity/cksol)):
   - Enforces a minimum deposit balance (documented at `0.02` SOL) applied to
     the deposit address's full balance; smaller balances sit unswept until
     enough accumulates.
   - Leaves rent-exempt lamports on the deposit address (`~890,880` lamports
     in the minter's documentation; this repository's own mainnet reading on
     2026-12-01 gives 128 × 5,080 = 650,240 for an empty account)
     (which counts toward subsequent balances). At `0.003` SOL per vault,
     roughly 7 openings must accumulate per batch.
   - NNS governance can change minter fees or minimums.
2. **ckSOL/ICP liquidity venue (e.g., ICPSwap or another DEX):**
   - As of 2026-12-01, ckSOL/ICP on-chain liquidity is very thin (tens of
     dollars of TVL), meaning swaps face severe slippage or manipulation risk,
     and failed DEX deposits can require manual recovery.
3. **ICP Ledger + Cycles Minting Canister (`rkp4c-7iaaa-aaaaa-aaaca-cai`):**
   - Converts ICP to cycles and deposits them into the target canister.

**What could get stuck in Option B:**
- SOL below the ckSOL minter's sweep minimum sits idle on Solana until enough
  vaults open.
- Funds stuck mid-swap in a thin DEX pool or failed deposit step.
- If swap/bridge code lived inside a **locked** helper, any change to the
  minter, DEX contract or fee rules could permanently break funding. Any future
  converter must therefore be a **separate, upgradeable canister** with zero
  signing authority over vaults.

### Option C: The Fueler (a prototype, not deployed)

A third way is built as a local prototype in `canisters/fueler`: a separate,
upgradeable canister that controls a Solana "tip jar" address and sells the
SOL there for cycles in a Dutch auction, with a floor from the Exchange Rate
Canister. Keepers bring the cycles and earn a small discount, so there is no
swap, bridge or liquidity pool. It has no power over vaults. It is
unaudited, tested only in PocketIC and LiteSVM with mocked outside
canisters, and nothing about real costs or keeper interest is known. Whether
the Fueler is used and how the vault's cycles contribution reaches its tip jar
remain undecided. See the
[Fueler README](../canisters/fueler/README.md) for how it works, its limits
and what is unproven.

## Must be tested and decided before locking

1. **Contribution recipient:** `CYCLES_CONTRIBUTION` now goes to a separate,
   build-time recipient, not to the helper. Before locking, choose the route
   that turns its SOL into cycles (whether the Fueler prototype in
   `canisters/fueler` or another option), deploy and verify the recipient
   canister, and build the program with that canister's address.
2. **Measured cycle burn:** Measure real cycle costs on the IC for normal
   openings, retries, disagreeing providers and spam bursts, then size
   `CYCLES_CONTRIBUTION`, `cycles_floor` and reserves accordingly.
3. **Freezing & recovery drills:** Test hitting `cycles_floor`, topping up from
   an unrelated principal, and confirming that already-opened vaults keep
   working even if the helper is offline or frozen.
4. **Subnet selection:** Choose an application/fiduciary subnet without
   admin-controlled canister deletion risk, and verify `freezing_threshold`
   settings.
5. **Page canister reserve:** Give the static passkey-page host (if hosted on
   IC) a larger cycle reserve than the helper—losing the page's origin breaks
   passkey approvals for existing vaults, whereas losing the helper only stops
   new vaults from opening.
