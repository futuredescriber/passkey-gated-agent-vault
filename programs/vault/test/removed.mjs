// Fixed copies of the instructions the program no longer has, built as the
// removed client code built them, so tests can check that the program refuses
// them without that code. They match it byte for byte for the inputs used here,
// not every input: `changeData.key` no longer handles a missing address.
// Never reuse these numbers.
//
// | tag | instruction | signed as (passkey message kind) |
// |---|---|---|
// | 0 | create_vault | |
// | 6 | execute_move | |
// | 9 | start_recovery_exit | |
// | 10 | cancel_recovery_exit | 5 |
// | 14 | start_change | 7 |
// | 15 | cancel_change | 8 |
// | 16 | apply_change | |
// | 18 | activate | 9 |
// | 19 | recovery_lock_down | |
// | 20 | recovery_cancel_change | |
// | 21 | open | |
// | 22 | refund | |
// | 24 | confirm_creator | 11 |
// | 25 | reject_creator | 12 |
//
// Proposal kind 2 (a move) was removed with `execute_move`.

import { PROGRAM_ID, V, passkeyAction, passkeyEntry } from './harness.mjs';

export const REMOVED_TAGS = [0, 6, 9, 10, 14, 15, 16, 18, 19, 20, 21, 22, 24, 25];
export const REMOVED_KINDS = [5, 7, 8, 9, 11, 12];
export const REMOVED_PROPOSAL_KIND = 2;
const SYSVAR = V.INSTRUCTIONS_SYSVAR;
const CHANGE_DATA_LEN = 162;

const meta = (address, signer = false, writable = false) => ({ address, signer, writable });
const ix = (accounts, tag, ...data) => ({ programAddress: PROGRAM_ID, accounts, data: V.concat(V.u8(tag), ...data) });
const head = (a) => V.concat(V.u8(a.signer), V.i64(a.expiresAt));
const pad = (data) => {
  const out = new Uint8Array(CHANGE_DATA_LEN);
  out.set(data);
  return out;
};

/** Builders for the removed instructions. Passkey ones return [precompile, instruction], signed by the vault's passkey. */
export const OLD = {
  /** 0: payer (signer, writable), vault (writable), system program | config. */
  createVault: ({ payer, vault, config }) => ix([meta(payer, true, true), meta(vault, false, true), meta(V.SYSTEM_PROGRAM)], 0, config),
  /** 6: vault, from sleeve, to sleeve, from account, to account, mint, token program | nothing. */
  executeMove: ({ vault, fromSleeve, toSleeve, mint, tokenProgram = V.TOKEN_PROGRAM }) => {
    const [from] = V.sleeveAddress(PROGRAM_ID, vault, fromSleeve);
    const [to] = V.sleeveAddress(PROGRAM_ID, vault, toSleeve);
    return ix(
      [
        meta(vault, false, true), meta(from), meta(to), meta(V.associatedTokenAddress(from, mint, tokenProgram), false, true),
        meta(V.associatedTokenAddress(to, mint, tokenProgram), false, true), meta(mint), meta(tokenProgram),
      ],
      6,
    );
  },
  /** 9: recovery (signer), vault | destination (32). */
  startRecoveryExit: ({ recovery, vault, destination }) => ix([meta(recovery, true), meta(vault, false, true)], 9, V.addressBytes(destination)),
  /**
   * 10: kind 5 over recovery exit time (i64) | its destination (32). The
   * vault no longer has those fields; an opened vault always held zeros there.
   */
  cancelRecoveryExit: (ctx, o = {}) => {
    const payload = V.concat(V.i64(0n), new Uint8Array(32));
    return passkeyAction(ctx, { kind: 5, payload, build: (a) => ix([meta(ctx.vault, false, true), meta(SYSVAR)], 10, head(a), a.clientDataJSON), ...o });
  },
  /** 14: kind 7 over change kind (1) | change data (162). */
  startChange: (ctx, { kind, data, ...o }) =>
    passkeyAction(ctx, {
      kind: 7, payload: V.concat(V.u8(kind), pad(data)),
      build: (a) => ix([meta(ctx.vault, false, true), meta(SYSVAR)], 14, head(a), V.u8(kind), pad(data), a.clientDataJSON), ...o,
    }),
  /** 15: kind 8 over change id (u64) | its kind (1) | its data (162). */
  cancelChange: (ctx, { id, kind = 0, data = new Uint8Array(0), ...o }) =>
    passkeyAction(ctx, {
      kind: 8, payload: V.concat(V.u64(id), V.u8(kind), pad(data)),
      build: (a) => ix([meta(ctx.vault, false, true), meta(SYSVAR)], 15, head(a), V.u64(id), a.clientDataJSON), ...o,
    }),
  /** 16: vault | change id (u64). */
  applyChange: ({ vault, id }) => ix([meta(vault, false, true)], 16, V.u64(id)),
  /** 18: kind 9 over the configuration hash; data expires_at (i64) | passkey wire (162) | clientDataJSON. */
  activate: (ctx, o = {}) => {
    const pk = ctx.passkeys[0];
    return passkeyAction(ctx, {
      kind: 9, payload: ctx.env.vault(ctx.vault).configHash, passkey: pk,
      build: (a) => ix([meta(ctx.vault, false, true), meta(SYSVAR)], 18, V.i64(a.expiresAt), V.instructions.passkeyWire(passkeyEntry(pk)), a.clientDataJSON), ...o,
    });
  },
  /** 19: recovery (signer), vault | nothing. */
  recoveryLockDown: ({ recovery, vault }) => ix([meta(recovery, true), meta(vault, false, true)], 19),
  /** 20: recovery (signer), vault | change id (u64). */
  recoveryCancelChange: ({ recovery, vault, id }) => ix([meta(recovery, true), meta(vault, false, true)], 20, V.u64(id)),
  /** 21: removed helper-assisted `open`. */
  open: (ctx, { helper = ctx.env.payer.address, cyclesRecipient = ctx.env.payer.address, creator = ctx.creator.address, helperRefund = 10_000n } = {}) =>
    ix(
      [
        meta(helper, true, true), meta(ctx.vault, false, true), meta(ctx.intake, false, true), meta(ctx.sleeve),
        meta(ctx.wsol, false, true), meta(V.WSOL_MINT), meta(ctx.agent.address, false, true),
        meta(V.SYSTEM_PROGRAM), meta(V.TOKEN_PROGRAM), meta(V.ATA_PROGRAM), meta(cyclesRecipient, false, true),
      ],
      21, V.addressBytes(creator), V.u64(helperRefund), ctx.setup,
    ),
  /** 22: `by` (signer, writable), deposit address, vault, system program | setup. */
  refund: (ctx, by = ctx.refundKey) =>
    ix([meta(by.address, true, true), meta(ctx.intake, false, true), meta(ctx.vault), meta(V.SYSTEM_PROGRAM)], 22, ctx.setup),
  /** 24: removed `confirm_creator`, signed as kind 11. */
  confirmCreator: (ctx, { creator, setupHash, passkey = ctx.passkeys[0], ...o } = {}) => {
    const v = ctx.env.vault(ctx.vault);
    const payload = V.payloads.creator({ setupHash: setupHash ?? v.configHash, creator: creator ?? v.creatorWallet ?? V.SYSTEM_PROGRAM });
    return passkeyAction(ctx, {
      kind: 11, payload, passkey,
      build: (a) => ix([meta(ctx.vault, false, true), meta(SYSVAR)], 24, V.i64(a.expiresAt), V.instructions.passkeyWire(passkeyEntry(passkey)), a.clientDataJSON), ...o,
    });
  },
  /** 25: signed as kind 12, with confirm_creator's accounts and data. */
  rejectCreator: (ctx, o = {}) => {
    const v = ctx.env.vault(ctx.vault);
    const pk = ctx.passkeys[0];
    const payload = V.payloads.creator({ setupHash: v.configHash, creator: v.creatorWallet ?? V.SYSTEM_PROGRAM });
    return passkeyAction(ctx, {
      kind: 12, payload, passkey: pk,
      build: (a) => ix([meta(ctx.vault, false, true), meta(SYSVAR)], 25, V.i64(a.expiresAt), V.instructions.passkeyWire(passkeyEntry(pk)), a.clientDataJSON), ...o,
    });
  },
};

/**
 * The removed settings-change kinds and how their data was encoded (zero-padded
 * to 162 bytes by `start_change`): 1 add and 2 remove passkey (its wire bytes),
 * 3 proposer, 4 executor and 5 recovery key (32), 6 add and 7 remove
 * destination (32), 8 add sleeve, 9 set caps, 10 add token, 11 forget position.
 */
export const ADD_PASSKEY = 1;
export const ADD_DESTINATION = 6;
export const changeData = {
  key: (address) => V.addressBytes(address),
  sleeve: ({ reserveMint, perTradeCap, dayCap, strict }) => V.concat(V.addressBytes(reserveMint), V.u64(perTradeCap), V.u64(dayCap), V.u8(strict ? 1 : 0)),
  caps: ({ sleeve, reserveMint, currentPerTradeCap, currentDayCap, perTradeCap, dayCap }) =>
    V.concat(V.u8(sleeve), V.addressBytes(reserveMint), V.u64(currentPerTradeCap), V.u64(currentDayCap), V.u64(perTradeCap), V.u64(dayCap)),
  token: ({ sleeve, mint }) => V.concat(V.u8(sleeve), V.addressBytes(mint)),
};

/** Every removed instruction against `ctx`'s vault, each as the transaction that carries it: [label, ixs, signers]. */
export function everyRemoved(ctx) {
  const vault = ctx.vault;
  const recovery = ctx.refundKey;
  const wallet = ctx.creator.address;
  return [
    ['create_vault (0), the setup as its configuration', [OLD.createVault({ payer: ctx.env.payer.address, vault, config: ctx.setup })], []],
    ['create_vault (0), the configuration alone', [OLD.createVault({ payer: ctx.env.payer.address, vault, config: ctx.encoded })], []],
    ['execute_move (6)', [OLD.executeMove({ vault, fromSleeve: 0, toSleeve: 1, mint: V.WSOL_MINT })], []],
    ['execute_move (6), within sleeve 0', [OLD.executeMove({ vault, fromSleeve: 0, toSleeve: 0, mint: V.WSOL_MINT })], []],
    ['start_recovery_exit (9)', [OLD.startRecoveryExit({ recovery: recovery.address, vault, destination: wallet })], [recovery]],
    ['cancel_recovery_exit (10)', OLD.cancelRecoveryExit(ctx), []],
    ['start_change (14)', OLD.startChange(ctx, { kind: ADD_DESTINATION, data: V.addressBytes(recovery.address) }), []],
    ['cancel_change (15)', OLD.cancelChange(ctx, { id: 1n }), []],
    ['apply_change (16)', [OLD.applyChange({ vault, id: 1n })], []],
    ['activate (18)', OLD.activate(ctx), []],
    ['recovery_lock_down (19)', [OLD.recoveryLockDown({ recovery: recovery.address, vault })], [recovery]],
    ['recovery_cancel_change (20)', [OLD.recoveryCancelChange({ recovery: recovery.address, vault, id: 1n })], [recovery]],
    ['open (21)', [OLD.open(ctx)], []],
    ['refund (22)', [OLD.refund(ctx)], [recovery]],
    ['confirm_creator (24)', OLD.confirmCreator(ctx), []],
    ['reject_creator (25)', OLD.rejectCreator(ctx), []],
  ];
}
