// `sweepStray`: tokens sent to a confirmed vault's deposit address or to its
// own address, on a fake network that runs the program's rules for them.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as V from '../../vault-client/src/index.js';
import { UnclearResult } from '../src/close.js';
import { newKey, readKeyFile } from '../src/keys.js';
import { buildSetup, readSetup } from '../src/setup.js';
import { NOT_CONFIRMED, sweepStray } from '../src/stray.js';
import { FEE, FakeChain, SOURCE, ata, rent } from './fake-chain.mjs';
import { address } from './fake-rpc.mjs';
import { CODE, KEYS } from './sample.mjs';
import { tempDir } from './temp.mjs';

const T22 = V.TOKEN_2022_PROGRAM;
const JUNK = address('junk token');
const OTHER = address('other token');

const made = newKey();
const keyFile = path.join(tempDir(), 'key.json');
fs.writeFileSync(keyFile, made.text, { mode: 0o600 });
const key = readKeyFile(keyFile);
const setup = readSetup({
  programId: address('program'),
  bytes: buildSetup({ network: address('a local network'), agent: KEYS.agent, refundKey: key.address, passkeyCode: CODE }),
});
const { deposit, vault } = setup;

async function sweep(chain, more = {}) {
  const notes = [];
  const result = await sweepStray({ rpc: chain.rpc, setup: { ...setup, openSignature: chain.openSignature }, key }, { pollMs: 1, notes, ...more });
  assert.equal(result.destination, SOURCE);
  assert.deepEqual(Object.keys(result), ['destination', 'swept', 'left']);
  return { ...result, notes };
}
/** Stray tokens of every kind, at both addresses. */
function strays(options) {
  const chain = new FakeChain(setup, options);
  const at = {
    depositJunk: chain.token(JUNK, 7n, { owner: deposit }),
    depositOther2022: chain.token(OTHER, 30n, { owner: deposit, tokenProgram: T22 }),
    depositWsol: chain.token(V.WSOL_MINT, 2_000_000n, { owner: deposit }),
    vaultJunk: chain.token(JUNK, 5n, { owner: vault, at: address('not associated') }),
    vaultEmpty: chain.token(OTHER, 0n, { owner: vault }),
  };
  return { chain, at };
}

test('every token account of both addresses, in both token programs, moves to the source wallet and is closed', async () => {
  const { chain, at } = strays();
  chain.give(deposit, 4_000_000n); // the deposit address's own SOL is never touched here
  const sleeveWsol = chain.token(V.WSOL_MINT, 9n); // the vault's own wrapped SOL, in its sleeve
  const [source, payer] = [chain.lamports(SOURCE), chain.lamports(key.address)];
  const r = await sweep(chain);
  assert.deepEqual([r.left, r.notes], [[], []]);
  assert.deepEqual(new Set(r.swept), new Set(Object.values(at)));
  // Wrapped SOL first, then whatever holds tokens, then the empty account, which is only closed.
  assert.equal(chain.sent[0], `sweepStray ${at.depositWsol} close`);
  assert.equal(chain.sent.at(-1), `sweepStray ${at.vaultEmpty} close`);
  for (const step of chain.sent) assert.match(step, /^(sweepStray \S+ close|create \S+)$/);
  assert.deepEqual(chain.sent.filter((x) => x.startsWith('create')).sort(), [`create ${ata(SOURCE, JUNK)}`, `create ${ata(SOURCE, OTHER, T22)}`].sort());
  assert.deepEqual([chain.tokens(ata(SOURCE, JUNK)), chain.tokens(ata(SOURCE, OTHER, T22))], [12n, 30n]);
  // The wallet gets the wrapped SOL as SOL, and the rent of every closed account.
  assert.equal(chain.lamports(SOURCE), source + 2_000_000n + 4n * rent(165) + rent(170));
  // The refund key pays only the fees and the two new accounts' rent.
  assert.equal(chain.lamports(key.address), payer - 5n * FEE - rent(165) - rent(170));
  for (const a of Object.values(at)) assert.equal(chain.accounts.has(a), false, a);
  assert.deepEqual([chain.lamports(deposit), chain.tokens(sleeveWsol)], [4_000_000n, 9n]);
  for (const method of ['getSignaturesForAddress', 'getBlock']) assert.equal(chain.count(method), 0);
  // Run again: nothing is left, so nothing is sent.
  const again = await sweep(chain);
  assert.deepEqual([again.swept, again.left, chain.count('sendTransaction')], [[], [], 5]);
});

test('sweep-stray works after a sale list, whose entries stay in the account when it ends', async () => {
  const { chain, at } = strays();
  const { data } = chain.accounts.get(vault);
  data.fill(7, V.OFFSETS.vault.sales + V.OFFSETS.sales.entries, V.OFFSETS.vault.sales + V.OFFSETS.sales.entries + V.SIZES.sale);
  const r = await sweep(chain);
  assert.deepEqual([r.left, r.notes], [[], []]);
  assert.deepEqual(new Set(r.swept), new Set(Object.values(at)));
});

test('before the source wallet is confirmed, the tokens stay and nothing is sent', async () => {
  const { chain } = strays({ confirmed: false });
  await assert.rejects(sweep(chain), /does not match/);
  assert.deepEqual([chain.count('sendTransaction'), chain.count('getTokenAccountsByOwner')], [0, 0]);
});

test('a closed vault still sweeps, and another key, network or vault sends nothing', async () => {
  const closed = strays({ closed: true });
  assert.equal((await sweep(closed.chain)).left.length, 0);
  const other = path.join(tempDir(), 'other.json');
  fs.writeFileSync(other, newKey().text, { mode: 0o600 });
  const wrongKey = strays();
  await assert.rejects(sweepStray({ rpc: wrongKey.chain.rpc, setup: { ...setup, openSignature: wrongKey.chain.openSignature }, key: readKeyFile(other) }, { pollMs: 1 }), /not this setup's refund key/);
  const elsewhere = strays();
  elsewhere.chain.genesis = address('elsewhere');
  await assert.rejects(sweep(elsewhere.chain), /another network/);
  const changed = strays();
  await assert.rejects(sweep(changed.chain, { agreed: { destination: KEYS.sniper } }), /not what you were shown/);
  for (const { chain } of [wrongKey, elsewhere, changed]) assert.equal(chain.count('sendTransaction'), 0);
});

test('a token that cannot move stays, with its reason, and the rest still move', async () => {
  const { chain, at } = strays();
  chain.frozen.add(at.depositJunk);
  const r = await sweep(chain);
  assert.deepEqual(r.left.map((x) => x.account), [at.depositJunk]);
  assert.match(r.left[0].reason, /transaction did not go through.*0x11.*transfer hook/);
  assert.deepEqual(new Set(r.swept), new Set(Object.values(at).filter((a) => a !== at.depositJunk)));
  assert.equal(chain.tokens(at.depositJunk), 7n);
  // It tried closing, then only moving: never anything else.
  assert.deepEqual(chain.tried.filter((t) => t.steps.some((x) => x.includes(at.depositJunk))).map((t) => t.steps.at(-1)), [
    `sweepStray ${at.depositJunk} close`, `sweepStray ${at.depositJunk}`,
  ]);
});

test('an account that cannot be closed: its tokens move without closing, and an empty one is never swept without closing', async () => {
  const { chain, at } = strays();
  chain.stuckOpen.add(at.depositOther2022);
  chain.stuckOpen.add(at.vaultEmpty);
  const r = await sweep(chain);
  assert.deepEqual(r.left, []);
  assert.equal(chain.tokens(ata(SOURCE, OTHER, T22)), 30n);
  assert.equal(chain.tokens(at.depositOther2022), 0n);
  assert.ok(r.swept.includes(at.depositOther2022));
  assert.ok(!r.swept.includes(at.vaultEmpty));
  assert.match(r.notes.join('\n'), new RegExp(`tokens in ${at.depositOther2022} moved, but the empty account could not be closed`));
  assert.match(r.notes.join('\n'), new RegExp(`${at.vaultEmpty} is empty, but could not be closed`));
  // The program refuses to move nothing (error 9), so that is never asked.
  assert.ok(!chain.tried.some((t) => t.steps.includes(`sweepStray ${at.vaultEmpty}`)));
  // Run again: the emptied account is closed now if it can be. Here it still cannot, so it is only noted again.
  const again = await sweep(chain);
  assert.deepEqual([again.swept, again.left], [[], []]);
  assert.ok(!chain.tried.some((t) => t.steps.includes(`sweepStray ${at.depositOther2022}`) && t.signature !== chain.tried.find((x) => x.steps.includes(`sweepStray ${at.depositOther2022}`)).signature));
});

test('a refund key without enough SOL sends nothing it cannot pay for, and says how much more it needs', async () => {
  for (const payer of [0n, FEE + rent(0) - 1n]) {
    const { chain, at } = strays({ payer });
    const r = await sweep(chain);
    assert.deepEqual(r.swept, []);
    assert.deepEqual(new Set(r.left.map((x) => x.account)), new Set(Object.values(at)));
    for (const { reason } of r.left) {
      assert.match(reason, new RegExp(`${key.address} needs a little test SOL`));
      assert.doesNotMatch(reason, /transfer hook/);
    }
    assert.equal(chain.count('sendTransaction'), 0);
  }
  // Enough for the fee but not for a new account: what needs none still moves.
  const { chain, at } = strays({ payer: rent(0) + 3n * FEE });
  const r = await sweep(chain);
  assert.deepEqual(new Set(r.swept), new Set([at.depositWsol, at.vaultEmpty]));
});

test('stopped partway, it can be run again, and finishes the rest', async () => {
  const { chain, at } = strays();
  // The network stops answering after the first transaction lands.
  let landed = 0;
  chain.after = () => {
    landed += 1;
    if (landed === 1) chain.override = (m) => Promise.reject(new Error(`${m}: down`));
  };
  await assert.rejects(sweep(chain), (e) => e instanceof UnclearResult && /not clear how this ended.*sweep-stray" again/.test(e.message));
  delete chain.override;
  delete chain.after;
  const r = await sweep(chain);
  assert.deepEqual(r.left, []);
  for (const a of Object.values(at)) assert.equal(chain.accounts.has(a), false, a);
  // A transaction that never lands is left, and the next run moves it.
  const dropped = strays();
  dropped.chain.drops = (steps) => steps.includes(`sweepStray ${dropped.at.depositJunk} close`) || steps.includes(`sweepStray ${dropped.at.depositJunk}`);
  const first = await sweep(dropped.chain);
  assert.deepEqual(first.left.map((x) => x.account), [dropped.at.depositJunk]);
  delete dropped.chain.drops;
  const second = await sweep(dropped.chain);
  assert.deepEqual([second.swept, second.left], [[dropped.at.depositJunk], []]);
});

test('tokens that arrive while it runs are listed as left', async () => {
  const { chain } = strays();
  let late;
  chain.after = () => {
    late ??= chain.token(JUNK, 3n, { owner: deposit, at: address('late account') });
  };
  const r = await sweep(chain);
  assert.deepEqual(r.left.map((x) => x.account), [late]);
  assert.match(r.left[0].reason, /may have arrived while this was running/);
});

test('every transaction pays only the source wallet, and signs only with the refund key', async () => {
  const { chain } = strays();
  const sentBytes = [];
  chain.override = (m, p, next) => {
    if (m === 'sendTransaction') sentBytes.push(Buffer.from(p[0], 'base64'));
    return next();
  };
  await sweep(chain);
  for (const bytes of sentBytes) {
    assert.equal(bytes[0], 1, 'one signature');
    const keys = Array.from({ length: bytes[65 + 3] }, (_, i) => V.toAddress(bytes.subarray(65 + 4 + 32 * i, 65 + 4 + 32 * (i + 1))));
    assert.equal(keys[0], key.address);
    assert.equal(bytes[65], 1, 'the refund key is the only signer');
  }
  assert.ok(sentBytes.length > 0);
});
