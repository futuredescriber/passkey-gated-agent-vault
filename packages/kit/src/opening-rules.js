// The opening transaction's rules, shared by the kit and the setup page.
//
// The phone opening is one v1 transaction (SIMD-0385, no lookup table): the
// funding wallet pays and is the only signer, and its two instructions are
// the passkey proof (secp256r1) and `wallet_open`. The checks of the two
// instructions are also those of the kit's v0 opening (opening.js). Nothing
// here needs Node: the setup page carries an exact copy of this file.

import * as V from './client.js';
import { decodeV1Message, encodeV1Message, splitV1Wire, v1Wire } from './v1.js';

/**
 * The opening's compute budget, and no priority fee. The whole opening used
 * 39,833 to 56,333 compute units on a local validator (Agave 4.5.0-alpha.4,
 * none or eight starter mints; test/e2e/run.sh), and the limit must stay at
 * least twice what it uses.
 */
export const OPENING_CONFIG = Object.freeze({ computeUnitLimit: 400_000, loadedAccountsDataSize: 4_194_304 });

const MAX_U64 = (1n << 64n) - 1n;
const SETUP_TAIL = 40; // the agent fee (8 bytes with the opening mode) and the salt (32)
const CHANGED = 'Phantom changed the transaction, so nothing was sent.';
const BAD_SIGNATURE = "The wallet's signature does not check out.";
const hash = (bytes) => V.hexEncode(V.sha256(bytes));

/** Throws `<label> expected <wanted>, found <found>` unless they are the same value. */
export function expect(label, wanted, found) {
  if (wanted !== found) throw new Error(`${label} expected ${wanted}, found ${found}`);
}

/** The accounts of `wallet_open` after the wallet, starter mints aside (program: `ix/open.rs`). */
export const fixedAccounts = (s) => [s.vault, s.sleeve, V.associatedTokenAddress(s.sleeve, V.WSOL_MINT), V.WSOL_MINT, s.agent,
  V.SYSTEM_PROGRAM, V.TOKEN_PROGRAM, V.ATA_PROGRAM, V.INSTRUCTIONS_SYSVAR];

/** The passkey a secp256r1 instruction names, for a page address. */
export const passkeyOf = (data, origin) => ({ pubkey: data.subarray(16, 49), rpIdHash: V.rpIdHash(new URL(origin).hostname), origin });

/** The full setup from `wallet_open`'s data and accounts: the starter mints go back in, as the program puts them. */
export function setupBytesFromOpening({ data, accounts }) {
  if (data.length < 11 || data[0] !== V.TAG.walletOpen) throw new Error('not a wallet opening');
  const end = 11 + (data[9] | (data[10] << 8));
  const tail = end - SETUP_TAIL;
  if (end > data.length || tail < 11) throw new Error('the opening holds no whole setup');
  return V.concat(data.subarray(11, tail), ...accounts.slice(10).map(V.addressBytes), data.subarray(tail, end));
}

/**
 * Everything about the passkey proof that can be checked without verifying
 * its P-256 signature (the precompile does that, and the kit checks it too):
 * the instruction's layout, the page and challenge it signed, the flags, and
 * a low S.
 */
export function checkPasskeyProof(pre, client, passkey, challenge) {
  if (pre.length < 113) throw new Error(`Expected a whole passkey instruction, found ${pre.length} bytes`);
  const signature = pre.subarray(49, 113), message = pre.subarray(113);
  if (message.length < 69) throw new Error(`Expected at least 69 signed bytes, found ${message.length}`);
  const canonical = V.secp256r1Instruction({ publicKey: passkey.pubkey, signature, message });
  expect('Passkey instruction header', V.hexEncode(canonical.data.subarray(0, 16)), V.hexEncode(pre.subarray(0, 16)));
  expect('Relying party hash', V.hexEncode(passkey.rpIdHash), V.hexEncode(message.subarray(0, 32)));
  expect('User present and verified flags', 5, message[32] & 5);
  expect('Signed client data hash', hash(client), V.hexEncode(message.subarray(-32)));
  const prefix = new TextDecoder().decode(V.clientDataJSON({ challenge, origin: passkey.origin, tail: '' }));
  const text = new TextDecoder().decode(client);
  let assertion;
  try { assertion = JSON.parse(text); }
  catch { throw new Error('Expected WebAuthn clientDataJSON, found invalid JSON'); }
  expect('Passkey challenge', V.challengeText(challenge), assertion?.challenge);
  expect('Signed page and challenge', prefix, text.slice(0, prefix.length));
  const tail = text.slice(prefix.length).replace(/^,"crossOrigin":false/, '');
  if (!(tail === '}' || (tail.startsWith(',') && tail.endsWith('}'))) || /"(type|origin|challenge|crossOrigin|topOrigin)"|\\u/.test(tail))
    throw new Error('Expected a top-level passkey assertion, found conflicting client data');
  // The precompile accepts only low-S P-256 signatures.
  const order = BigInt('0x' + ['ffffffff00000000', 'ffffffffffffffff', 'bce6faada7179e84', 'f3b9cac2fc632551'].join(''));
  if (BigInt('0x' + V.hexEncode(signature.subarray(32))) > order / 2n)
    throw new Error('Expected a low-S passkey signature, found high S');
}

/**
 * The checks of the passkey instruction and `wallet_open`, each given as
 * `{ program, keys, writable, data }`: the exact accounts and roles, the
 * amount, the setup, and a proof by the enrolled passkey on `origin` for this
 * wallet. Returns what the proof signed.
 */
export function checkOpeningInstructions({ setup: s, wallet, amount, origin, verify, open }) {
  const mints = s.config.sleeves[0].tokens;
  expect('Passkey program', V.SECP256R1_PROGRAM, verify.program);
  expect('Passkey accounts', 0, verify.keys.length);
  expect('Opening program', s.programId, open.program);
  expect('Opening accounts', 10 + mints.length, open.keys.length);
  [wallet, ...fixedAccounts(s)].forEach((a, i) => expect('Opening account ' + i, a, open.keys[i]));
  expect('Writable opening accounts', '0,1,3,5', open.writable.flatMap((w, i) => (w ? [i] : [])).join());
  const { data } = open;
  expect('Opening tag', V.TAG.walletOpen, data[0]);
  if (data.length < 11) throw new Error(`Expected the opening amount and settings length, found only ${data.length} bytes`);
  expect('Funding amount', amount, V.readU64(data, 1));
  const end = 11 + (data[9] | (data[10] << 8));
  expect('Settings length', s.bytes.length - 32 * mints.length, end - 11);
  expect('Settings hash', hash(s.bytes), hash(setupBytesFromOpening({ data, accounts: open.keys })));
  if (data.length < end + 8) throw new Error(`Expected eight proof expiry bytes, found ${data.length - end}`);
  const expiresAt = V.readI64(data, end);
  const passkey = passkeyOf(verify.data, origin);
  expect('Enrolled passkey', true, V.instructions.slotMatches(s.config.passkeys[0], passkey));
  const clientDataJSON = data.subarray(end + 8);
  const challenge = V.challenge({ network: s.config.network, programId: s.programId, vault: s.vault, kind: V.MESSAGE.walletOpen,
    actionCounter: 0n, expiresAt, payload: V.payloads.creator({ setupHash: V.sha256(s.bytes), creator: wallet }) });
  checkPasskeyProof(verify.data, clientDataJSON, passkey, challenge);
  return { passkeyInstruction: verify.data, clientDataJSON, expiresAt, passkey };
}

function openingMessage({ setup: s, wallet, amount, passkeyInstruction, approval, blockhash, passkey }) {
  const open = V.instructions.walletOpen({ programId: s.programId, wallet, setup: s.bytes, amount, passkey, approval }, { check: !!passkey });
  const instructions = [{ programAddress: V.SECP256R1_PROGRAM, accounts: [], data: passkeyInstruction }, open];
  return encodeV1Message({ payer: wallet, instructions, lifetime: blockhash, config: OPENING_CONFIG });
}

/**
 * The opening as a v1 message, and as a wire with an empty signature for the
 * wallet to fill. `setup` is a `readSetup` result; `approval` is the
 * passkey's `{ expiresAt, clientDataJSON }`.
 */
export function buildOpening({ setup, wallet, amount, passkeyInstruction, approval, blockhash }) {
  let origin;
  try { origin = JSON.parse(new TextDecoder().decode(approval.clientDataJSON)).origin; } catch { /* refused below */ }
  if (typeof origin !== 'string') throw new Error('the passkey proof names no page');
  const passkey = passkeyOf(passkeyInstruction, origin);
  const message = openingMessage({ setup, wallet, amount, passkeyInstruction, approval, blockhash, passkey });
  return { message, wire: v1Wire(message, [new Uint8Array(64)]) };
}

/**
 * Checks an unsigned v1 opening before the wallet signs it: only the wallet
 * signs and pays, exactly the passkey instruction then `wallet_open`, with
 * the accounts and data that `wallet_open` gives for this setup, wallet and
 * amount, the passkey proof for them, and `OPENING_CONFIG` with no priority
 * fee. Returns what the passkey signed. Throws, saying what differs.
 */
export function checkOpeningMessage({ message, setup: s, wallet, amount, origin }) {
  if ([V.SYSTEM_PROGRAM, s.deposit, s.vault, s.sleeve, s.refundKey, s.agent].includes(wallet)) // setup-rules.js: forbiddenCreators
    throw new Error(`Expected a separate funding wallet, found ${wallet} in the setup`);
  if (typeof amount !== 'bigint' || amount < V.X || amount > MAX_U64) throw new Error(`Expected ${V.X} to ${MAX_U64} lamports, found ${amount}`);
  const m = decodeV1Message(message);
  const [signers, readonlySigners, readonly] = m.header;
  expect('Required signers', 1, signers);
  expect('Read-only signers', 0, readonlySigners);
  expect('Fee payer', wallet, m.addresses[0]);
  expect('Priority fee', 'none', m.config.priorityFeeLamports ?? 'none');
  expect('Compute unit limit', OPENING_CONFIG.computeUnitLimit, m.config.computeUnitLimit);
  expect('Loaded accounts data size', OPENING_CONFIG.loadedAccountsDataSize, m.config.loadedAccountsDataSize);
  expect('Heap size', 'none', m.config.heapSize ?? 'none');
  expect('Instructions', 2, m.instructions.length);
  const writable = (i) => i < signers - readonlySigners || (i >= signers && i < m.addresses.length - readonly);
  const used = new Set();
  const [verify, open] = m.instructions.map((ix) => {
    for (const i of [ix.programIndex, ...ix.accounts]) used.add(i);
    return { program: m.addresses[ix.programIndex], keys: ix.accounts.map((i) => m.addresses[i]), writable: ix.accounts.map(writable), data: ix.data };
  });
  expect('Referenced accounts', m.addresses.length, used.size);
  const checked = checkOpeningInstructions({ setup: s, wallet, amount, origin, verify, open });
  // Every byte, account order and role included, is the one opening these values give.
  const approval = { expiresAt: checked.expiresAt, clientDataJSON: checked.clientDataJSON };
  const exact = openingMessage({ setup: s, wallet, amount, passkeyInstruction: checked.passkeyInstruction, approval, blockhash: m.lifetime });
  expect('Opening message', hash(exact), hash(message));
  const { passkeyInstruction, clientDataJSON, expiresAt } = checked;
  return { passkeyInstruction, clientDataJSON, expiresAt };
}

/**
 * Checks the transaction the wallet signed: its message must be the checked
 * message byte for byte, with one signature, and that signature must be the
 * wallet's. `verify(publicKey, message, signature)` checks an Ed25519
 * signature (WebCrypto in the page). Returns the transaction's signature.
 */
export async function checkSignedOpening({ checkedMessage, signedWire, wallet, verify }) {
  let signed;
  try {
    signed = splitV1Wire(signedWire);
  } catch {
    throw new Error(CHANGED);
  }
  const { message, signatures } = signed;
  if (signatures.length !== 1 || !V.equalBytes(message, checkedMessage)) throw new Error(CHANGED);
  const [signature] = signatures;
  if (!(await verify(V.addressBytes(wallet), message, signature))) throw new Error(BAD_SIGNATURE);
  return { signature: V.base58Encode(signature) };
}
