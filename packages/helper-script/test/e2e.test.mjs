// The whole flow on a fresh local validator: the real program, the real kit
// command, real helper processes and real transactions. Passkeys are
// software ones. Names starting with "[simulated ...]" say what a proxy
// faked. Run it with `npm run test:e2e`. It is also the second part of
// `agent-vault demo`.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as V from '../../vault-client/src/index.js';
import { readKeyFile } from '../../kit/src/keys.js';
import { OPEN_FEE } from '../src/helper.js';
import { LocalNetwork, assignToSystem, sleep, transfer, until } from './local-network.mjs';

const I = V.instructions;
/** A fixed copy of the removed `start_recovery_exit` (tag 9): recovery key (signer), vault (writable) | destination (32). */
const startRecoveryExit = (recovery, vault, destination) => ({
  programAddress: net.program,
  accounts: [{ address: recovery, signer: true, writable: false }, { address: vault, signer: false, writable: true }],
  data: V.concat(V.u8(9), V.addressBytes(destination)),
});
const { X } = V;
let net;
test.before(async () => {
  net = await LocalNetwork.start();
}, { timeout: 600_000 });
test.after(() => net?.stop());

const pay = (from, to, amount = X) => net.send([transfer(from.address, to, amount)], from);
const sweepIn = (o) => net.send([I.sweepIn({ programId: net.program, setup: o.s.bytes })], net.payer);

/** What a first transfer of `amount` leaves in the vault. */
async function wrapped(amount, s) {
  const rent = async (size) => BigInt(await net.rpc('getMinimumBalanceForRentExemption', [size]));
  return amount - (await rent(V.VAULT_LEN)) - (await rent(165)) - s.agentFee - OPEN_FEE - V.CYCLES_CONTRIBUTION;
}
/** The old `refund` (tag 22), with its old accounts. The program must refuse it. */
const oldRefund = ({ s }) => ({
  programAddress: net.program, data: V.u8(22),
  accounts: [
    { address: s.refundKey, signer: true, writable: true }, { address: s.deposit, signer: false, writable: true }, { address: V.SYSTEM_PROGRAM, signer: false, writable: false },
  ],
});
/** The old `reject_creator` (tag 25), signed by the passkey as its message said (kind 12). The program must refuse it. */
async function oldReject(owner, creator) {
  const payload = V.payloads.creator({ setupHash: V.setupHash(owner.s.bytes), creator });
  const { pubkey, rpIdHash, origin } = owner.passkey;
  return net.passkeyAction(owner, 12, payload, (approval) => {
    const confirm = I.confirmCreator({ programId: net.program, vault: owner.s.vault, passkey: { pubkey, rpIdHash, origin }, approval });
    return { ...confirm, data: V.concat(V.u8(25), confirm.data.subarray(1)) };
  });
}
/** An owner whose vault a helper has opened from a transfer of X. */
async function openedOwner(helper, options) {
  const owner = await net.owner(options);
  await pay(owner.wallet, owner.s.deposit);
  const checked = await net.status(owner, 'opened', { helper });
  return { owner, checked };
}

test('normal: send, open, confirm, deposit, withdraw and exit', async () => {
  const helper = await net.startHelper();
  const owner = await net.owner();
  const { s, wallet, wsol } = owner;
  // Anyone can send failing transactions that list the address. This one fails while loading, so it records no inner instructions.
  const noise = await net.submit([{ programAddress: net.key('nothing').address, accounts: [{ address: s.deposit, signer: false, writable: true }], data: new Uint8Array(1) }], net.payer, [], { preflight: false });
  const { err } = await net.landed(noise);
  const recorded = await net.rpc('getTransaction', [noise, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 0 }]);
  assert.equal(err, 'ProgramAccountNotFound');
  console.log(`  a transaction that cannot load has inner instructions: ${JSON.stringify(recorded.meta.innerInstructions)}`);

  const started = Date.now();
  const signature = await pay(wallet, s.deposit);
  await net.finalized(signature);
  const final = Date.now();
  const checked = await net.status(owner, 'opened', { helper });
  console.log(`  local validator, from sending: final after ${((final - started) / 1000).toFixed(1)} s, and the kit saw it opened after ${((Date.now() - started) / 1000).toFixed(1)} s`);
  assert.deepEqual([checked.creator, checked.otherSenders, checked.exits, checked.deposit], [wallet.address, [], [], null]);
  await net.openedOnce(s, wallet.address);
  const inVault = await wrapped(X, s);
  assert.equal(await net.tokens(wsol), inVault);
  assert.equal(await net.lamports(s.agent), s.agentFee);
  assert.equal(await net.account(s.deposit), null);

  await net.send(await net.decide(owner, checked.creator, 'confirm'), net.payer);
  const confirmed = await net.status(owner, 'confirmed');
  assert.equal(confirmed.deposit, s.deposit);
  assert.match(confirmed.instructions.join(), /Send SOL only\. Any other token sent to this address gets stuck\./);
  assert.deepEqual((await net.vault(s)).destinations, [wallet.address]);

  await pay(wallet, confirmed.deposit, 10_000_000n);
  await sweepIn(owner);
  assert.equal(await net.tokens(wsol), inVault + 10_000_000n);
  const paid = await net.wsolAccount(wallet.address);
  await net.send(await net.withdraw(owner, wallet.address, 4_000_000n), net.payer);
  assert.equal(await net.tokens(paid), 4_000_000n);

  await net.send(await net.exit(owner, wallet.address), net.payer);
  const [before, held] = [await net.lamports(wallet.address), await net.lamports(wsol)];
  await net.send([I.sweep({ programId: net.program, vault: s.vault, sleeveIndex: 0, account: wsol, mint: V.WSOL_MINT, destination: wallet.address })], net.payer);
  assert.equal(await net.lamports(wallet.address), before + held);
  const after = await net.status(owner, 'confirmed');
  assert.deepEqual(await until('the exit to be final', async () => {
    const { exits, deposit } = await net.kit(owner.home, ['status']);
    return exits.length ? [exits, deposit] : null;
  }), [[{ state: 'active', destination: wallet.address, deadline: null }], null], after.reasons.join());
});

test('a sniper who knows the address sends first: the check names them, rejecting is refused, and nothing can be paid out', async () => {
  const helper = await net.startHelper();
  const owner = await net.owner();
  const { s, wallet, wsol } = owner;
  const sniper = await net.wallet('sniper');
  const refundKey = readKeyFile(owner.refundKeyFile);
  await pay(sniper, s.deposit);
  await sleep(1_000);
  await net.finalized(await pay(wallet, s.deposit));
  const checked = await net.status(owner, 'opened', { helper });
  assert.deepEqual([checked.creator, checked.otherSenders], [sniper.address, [wallet.address]]);
  assert.match(checked.instructions.join(), /If not, do not send more or turn on the vault\. There is no refund\./);
  await net.openedOnce(s, sniper.address);

  const addresses = [s.vault, wsol, s.deposit, s.sleeve, sniper.address, wallet.address];
  const balances = () => Promise.all(addresses.map((a) => net.lamports(a)));
  const before = await balances();
  await net.fails(await oldReject(owner, checked.creator), net.payer, 'InvalidInstruction');
  // Nobody can close it, or take anything out.
  for (const authority of [refundKey, sniper, wallet]) {
    await net.fails([I.closeToSource({ programId: net.program, authority: authority.address, vault: s.vault })], net.payer, 'CreatorNotConfirmed', [authority]);
  }
  for (const destination of [sniper.address, wallet.address]) {
    await net.fails([I.sweep({ programId: net.program, vault: s.vault, sleeveIndex: 0, account: wsol, mint: V.WSOL_MINT, destination })], net.payer, 'NotExiting');
  }
  const { code, answer } = await net.kitResult(owner.home, ['close', '--confirm-close']);
  assert.deepEqual([code, /not confirmed/.test(answer.error)], [1, true], answer.error);
  assert.deepEqual(await balances(), before);
  const v = await net.vault(s);
  assert.deepEqual([v.creatorConfirmed, v.exiting, v.destinations], [false, false, []]);
});

test('a fake address, with the attacker forwarding the amount: the check never names the victim as creator', async () => {
  const helper = await net.startHelper();
  const owner = await net.owner();
  const attacker = await net.wallet('attacker');
  await pay(owner.wallet, attacker.address); // the victim was shown the attacker's address
  await pay(attacker, owner.s.deposit); // which forwards exactly X to the real one
  const checked = await net.status(owner, 'opened', { helper });
  assert.equal(checked.creator, attacker.address);
  assert.ok(![checked.creator, ...checked.otherSenders].includes(owner.wallet.address));
  await net.openedOnce(owner.s, attacker.address);
});

test('[focus 3] a refund is refused, by the kit and by the program: the first sender stays the creator, even if X comes again', async () => {
  const helper = await net.startHelper();
  const owner = await net.owner();
  const { s, wallet } = owner;
  const refundKey = readKeyFile(owner.refundKeyFile);
  await net.finalized(await pay(wallet, s.deposit));
  for (const args of [['refund'], ['refund', '--backup-keypair', owner.refundKeyFile]]) {
    const { code, answer } = await net.kitResult(owner.home, args);
    assert.deepEqual([code, answer.error], [1, 'unknown command']);
  }
  await net.fails([oldRefund(owner)], net.payer, 'InvalidInstruction', [refundKey]);
  assert.equal(await net.lamports(s.deposit), X);
  assert.equal(await net.account(refundKey.address), null);
  const second = await net.wallet('second sender');
  await net.finalized(await pay(second, s.deposit));
  const checked = await net.status(owner, 'opened', { helper });
  assert.deepEqual([checked.creator, checked.otherSenders], [wallet.address, [second.address]]);
  await net.openedOnce(s, wallet.address);
  // Nor once it is open.
  await net.fails([oldRefund(owner)], net.payer, 'InvalidInstruction', [refundKey]);
});

test('three openings at once', async () => {
  const helper = await net.startHelper();
  const owners = await Promise.all([0, 1, 2].map(() => net.owner()));
  const before = await net.lamports(net.helper);
  const recipientBefore = await net.lamports(net.recipient);
  await Promise.all(owners.map((o) => pay(o.wallet, o.s.deposit)));
  const checked = await Promise.all(owners.map((o) => net.status(o, 'opened', { helper })));
  for (const [i, o] of owners.entries()) {
    assert.equal(checked[i].creator, o.wallet.address);
    await net.openedOnce(o.s, o.wallet.address);
    assert.equal(await net.tokens(o.wsol), await wrapped(X, o.s));
  }
  // The helper gets only its refund, less the fee it paid. The contribution goes to the cycles recipient.
  assert.equal(await net.lamports(net.helper), before + 3n * (OPEN_FEE - 5_000n));
  assert.equal(await net.lamports(net.recipient), recipientBefore + 3n * V.CYCLES_CONTRIBUTION);
});

test('a transfer of X after opening, and its sweep, do not turn the check into "stop"', async () => {
  const helper = await net.startHelper();
  const { owner } = await openedOwner(helper);
  const stranger = await net.wallet('stranger');
  await net.finalized(await pay(stranger, owner.s.deposit));
  let r = await net.kit(owner.home, ['status']);
  assert.deepEqual([r.state, r.creator, r.otherSenders], ['opened', owner.wallet.address, []]);
  await sweepIn(owner);
  assert.equal(await net.tokens(owner.wsol), (await wrapped(X, owner.s)) + X);
  await net.send(await net.decide(owner, r.creator, 'confirm'), net.payer);
  r = await net.status(owner, 'confirmed');
  assert.deepEqual([r.creator, r.otherSenders], [owner.wallet.address, []]);
});

test('the removed recovery exit is refused, before and after the creator is confirmed', async () => {
  const helper = await net.startHelper();
  const { owner, checked } = await openedOwner(helper);
  const { s, wallet } = owner;
  const refundKey = readKeyFile(owner.refundKeyFile);
  const refused = async () => {
    for (const destination of [wallet.address, refundKey.address]) {
      await net.fails([startRecoveryExit(refundKey.address, s.vault, destination)], net.payer, 'InvalidInstruction', [refundKey]);
    }
    const v = await net.vault(s);
    assert.deepEqual([v.exiting, v.exitDestination], [false, null]);
  };
  await refused();
  await net.send(await net.decide(owner, checked.creator, 'confirm'), net.payer);
  await refused();
  assert.deepEqual((await net.status(owner, 'confirmed')).exits, []);
});

// ---------------------------------------------------------------- closing

const at = (address, flags = '') => ({ address, signer: flags.includes('s'), writable: flags.includes('w') });
/** A token program's own instruction. */
const token = (tokenProgram, accounts, ...data) => ({ programAddress: tokenProgram, accounts, data: V.concat(...data) });
const rentFor = async (size) => BigInt(await net.rpc('getMinimumBalanceForRentExemption', [size]));
async function newAccount(size, tokenProgram, ...after) {
  const key = net.key('account');
  const create = {
    programAddress: V.SYSTEM_PROGRAM, accounts: [at(net.payer.address, 'sw'), at(key.address, 'sw')],
    data: V.concat(new Uint8Array(4), V.u64(await rentFor(size)), V.u64(size), V.addressBytes(tokenProgram)),
  };
  await net.send([create, ...after.map((ix) => ix(key.address))], net.payer, [key]);
  return key.address;
}
/** A mint that the payer controls. For Token-2022, it has a transfer fee (of 0), so its accounts are larger than usual. */
async function newMint(tokenProgram) {
  const authority = V.addressBytes(net.payer.address);
  const fee = (mint) => token(tokenProgram, [at(mint, 'w')], Uint8Array.of(26, 0, 0, 0), new Uint8Array(2), V.u64(0));
  const init = (mint) => token(tokenProgram, [at(mint, 'w')], Uint8Array.of(20, 0), authority, V.u8(1), authority);
  return tokenProgram === V.TOKEN_2022_PROGRAM ? newAccount(278, tokenProgram, fee, init) : newAccount(82, tokenProgram, init);
}
const mintTo = (tokenProgram, mint, account, amount) =>
  net.send([token(tokenProgram, [at(mint, 'w'), at(account, 'w'), at(net.payer.address, 's')], V.u8(7), V.u64(amount))], net.payer);
/** Gives the vault's sleeve `amount` of a token, in its associated account. Returns that account. */
async function giveTokens(s, mint, tokenProgram, amount) {
  await net.send([I.createTokenAccountIdempotent({ payer: net.payer.address, owner: s.sleeve, mint, tokenProgram })], net.payer);
  const account = V.associatedTokenAddress(s.sleeve, mint, tokenProgram);
  await mintTo(tokenProgram, mint, account, amount);
  return account;
}
/** The same, in an account that is not associated. `stuckOpen`: a stranger keeps the right to close it, so the vault cannot. */
async function giveOther(s, mint, amount, { stuckOpen = false } = {}) {
  const authority = (kind, to) => (account) =>
    token(V.TOKEN_PROGRAM, [at(account, 'w'), at(net.payer.address, 's')], Uint8Array.of(6, kind, 1), V.addressBytes(to));
  const init = (account) => token(V.TOKEN_PROGRAM, [at(account, 'w'), at(mint)], V.u8(18), V.addressBytes(net.payer.address));
  const account = await newAccount(165, V.TOKEN_PROGRAM, init, ...(stuckOpen ? [authority(3, net.payer.address)] : []), authority(2, s.sleeve));
  await mintTo(V.TOKEN_PROGRAM, mint, account, amount);
  return account;
}
/** A vault whose creator is confirmed, after which its passkey is thrown away and its helper is stopped. */
async function lostPasskey(options) {
  const helper = await net.startHelper();
  const { owner, checked } = await openedOwner(helper, options);
  await net.send(await net.decide(owner, checked.creator, 'confirm'), net.payer);
  await net.status(owner, 'confirmed');
  delete owner.passkey;
  await helper.kill();
  return owner;
}
/** Every transaction that listed this vault, confirmed, oldest first. */
const vaultTransactions = async (s) => (await net.rpc('getSignaturesForAddress', [s.vault, { commitment: 'confirmed' }])).map((e) => e.signature).reverse();

test('sweep-stray: tokens sent to the deposit address and to the vault address go to the source wallet, only once it is confirmed', { timeout: 900_000 }, async () => {
  const [spl, t22, frozen] = [await newMint(V.TOKEN_PROGRAM), await newMint(V.TOKEN_2022_PROGRAM), await newMint(V.TOKEN_PROGRAM)];
  const helper = await net.startHelper();
  const { owner, checked } = await openedOwner(helper);
  const { s, wallet, home } = owner;
  /** A stray associated token account of `who`, as anyone can make one. */
  const stray = async (who, mint, tokenProgram, amount) => {
    await net.send([I.createTokenAccountIdempotent({ payer: net.payer.address, owner: who, mint, tokenProgram })], net.payer);
    const account = V.associatedTokenAddress(who, mint, tokenProgram);
    if (amount) await mintTo(tokenProgram, mint, account, amount);
    return account;
  };
  const atDeposit = await stray(s.deposit, spl, V.TOKEN_PROGRAM, 700n);
  const atVault = await stray(s.vault, t22, V.TOKEN_2022_PROGRAM, 900n);
  const empty = await stray(s.vault, spl, V.TOKEN_PROGRAM, 0n);
  const bad = await stray(s.deposit, frozen, V.TOKEN_PROGRAM, 3n);
  await net.send([token(V.TOKEN_PROGRAM, [at(bad, 'w'), at(frozen), at(net.payer.address, 's')], V.u8(10))], net.payer);
  await net.finalized(await net.send([transfer(net.payer.address, s.refundKey, 20_000_000n)], net.payer));

  // Before the source wallet is confirmed, the tokens stay where they are, and nothing is sent.
  const early = await net.kitResult(home, ['sweep-stray', '--confirm-sweep']);
  assert.equal(early.code, 1, early.output);
  assert.match(early.answer.error, /not confirmed yet, so tokens sent to its addresses stay where they are until the vault is turned on/);
  assert.deepEqual([await net.tokens(atDeposit), await net.tokens(atVault)], [700n, 900n]);

  await net.send(await net.decide(owner, checked.creator, 'confirm'), net.payer);
  await net.status(owner, 'confirmed');
  await helper.kill();
  const closing = [atDeposit, atVault, empty];
  const rents = (await Promise.all(closing.map((a) => net.lamports(a)))).reduce((a, b) => a + b, 0n);
  const [source, key, vaultBefore] = [await net.lamports(wallet.address), await net.lamports(s.refundKey), await net.account(s.vault)];

  const { code, answer, output } = await net.kitResult(home, ['sweep-stray', '--confirm-sweep']);
  assert.equal(code, 1, output);
  assert.equal(answer.destination, wallet.address);
  assert.deepEqual(new Set(answer.swept), new Set(closing), output);
  assert.deepEqual(answer.left.map((x) => x.account), [bad]);
  assert.match(answer.left[0].reason, /did not go through.*transfer hook/);
  const [toSpl, toT22] = [V.associatedTokenAddress(wallet.address, spl), V.associatedTokenAddress(wallet.address, t22, V.TOKEN_2022_PROGRAM)];
  assert.deepEqual([await net.tokens(toSpl), await net.tokens(toT22)], [700n, 900n]);
  for (const account of closing) assert.equal(await net.account(account), null, account);
  assert.equal(await net.tokens(bad), 3n);
  assert.equal(await net.account(V.associatedTokenAddress(wallet.address, frozen)), null, 'no rent was spent on the frozen token');
  // The source wallet gets the rent of every closed account. The refund key paid three fees and the two new accounts.
  assert.equal(await net.lamports(wallet.address), source + rents);
  assert.equal(await net.lamports(s.refundKey), key - 3n * 5_000n - (await net.lamports(toSpl)) - (await net.lamports(toT22)));
  assert.deepEqual(await net.account(s.vault), vaultBefore, 'the vault account is unchanged');

  // Again: only the frozen token is left, and nothing else is sent.
  const again = await net.kitResult(home, ['sweep-stray', '--confirm-sweep']);
  assert.deepEqual([again.code, again.answer.swept, again.answer.left.map((x) => x.account)], [1, [], [bad]], again.output);
  assert.equal(await net.lamports(wallet.address), source + rents);
});

test('strict vault survives a lost passkey', { timeout: 600_000 }, async () => {
  const [spl, t22] = [await newMint(V.TOKEN_PROGRAM), await newMint(V.TOKEN_2022_PROGRAM)];
  const owner = await lostPasskey({ token: spl });
  const { s, wallet, wsol, home } = owner;
  assert.equal(await net.tokens(wsol), await wrapped(X, s));

  // SOL in all three places, and tokens of both programs. One account is not associated.
  const splAccount = await giveTokens(s, spl, V.TOKEN_PROGRAM, 700n);
  const otherAccount = await giveOther(s, spl, 11n);
  const t22Account = await giveTokens(s, t22, V.TOKEN_2022_PROGRAM, 900n);
  const amounts = { [s.deposit]: 7_000_000n, [s.sleeve]: 2_000_000n, [s.vault]: 1_000_000n, [s.refundKey]: 20_000_000n };
  let last;
  for (const [to, amount] of Object.entries(amounts)) last = await net.send([transfer(net.payer.address, to, amount)], net.payer);
  await net.finalized(last);

  const t22Rent = await net.lamports(t22Account);
  assert.equal((await net.account(t22Account)).data.length, 182);
  assert.equal(t22Rent, await rentFor(182));
  const everything = [wsol, s.deposit, s.sleeve, splAccount, otherAccount, t22Account];
  const held = (await Promise.all(everything.map((a) => net.lamports(a)))).reduce((a, b) => a + b, amounts[s.vault]);
  assert.equal(held, (await wrapped(X, s)) + 10_000_000n + 3n * (await rentFor(165)) + t22Rent);
  const [source, key] = [await net.lamports(wallet.address), await net.lamports(s.refundKey)];
  const earlier = (await vaultTransactions(s)).length;

  const { code, answer, output } = await net.kitResult(home, ['close', '--confirm-close']);
  assert.equal(code, 0, output);
  assert.deepEqual([answer.destination, answer.closed, answer.left, answer.notes], [wallet.address, true, [], []]);
  assert.deepEqual(answer.swept.slice(0, 4), [wsol, s.sleeve, s.vault, splAccount]);
  assert.deepEqual(new Set(answer.swept.slice(4)), new Set([otherAccount, t22Account]));

  // Every lamport and token is at the source wallet, and the refund key paid only the fees and the rent of two accounts.
  assert.equal(await net.lamports(wallet.address), source + held);
  assert.equal(await net.tokens(V.associatedTokenAddress(wallet.address, spl)), 711n);
  assert.equal(await net.tokens(V.associatedTokenAddress(wallet.address, t22, V.TOKEN_2022_PROGRAM)), 900n);
  assert.equal(await net.lamports(s.refundKey), key - 7n * 5_000n - (await rentFor(165)) - t22Rent);
  for (const account of everything) assert.equal(await net.account(account), null, account);
  assert.equal(await net.lamports(s.vault), await rentFor(V.VAULT_LEN));
  const v = await net.vault(s);
  assert.deepEqual([v.exiting, v.exitDestination, v.creatorWallet], [true, wallet.address, wallet.address]);
  assert.equal((await vaultTransactions(s)).length, earlier + 7);

  // Again: there is nothing to do, so nothing is sent.
  const again = await net.kitResult(home, ['close', '--confirm-close']);
  assert.deepEqual([again.code, again.answer], [0, { destination: wallet.address, closed: true, swept: [], left: [], notes: [] }]);
  assert.equal((await vaultTransactions(s)).length, earlier + 7);
  assert.equal(await net.lamports(wallet.address), source + held);
  const bytes = JSON.parse(fs.readFileSync(owner.refundKeyFile, 'utf8'));
  for (const secret of [bytes.slice(0, 6).join(), V.hexEncode(Uint8Array.from(bytes.slice(0, 32))), V.base58Encode(Uint8Array.from(bytes)), owner.refundKeyFile]) {
    assert.ok(!(output + again.output).includes(secret));
  }
});

test('a vault closed by its source wallet (this test signs and sends that, and the kit has no command for it): `close` finishes it, and reports what cannot move', { timeout: 900_000 }, async () => {
  const [good, frozen] = [await newMint(V.TOKEN_PROGRAM), await newMint(V.TOKEN_PROGRAM)];
  const owner = await lostPasskey();
  const { s, wallet, wsol, home } = owner;
  const [refundKey, stranger] = [readKeyFile(owner.refundKeyFile), await net.wallet('stranger')];
  const closeBy = (authority) => I.closeToSource({ programId: net.program, authority: authority.address, vault: s.vault });
  await net.fails([closeBy(stranger)], stranger, 'WrongSigner');
  await net.send([closeBy(wallet)], wallet);
  await net.fails([closeBy(refundKey)], net.payer, 'Exiting', [refundKey]);

  // One account that the vault cannot close, though its tokens can move, and one that is frozen.
  const stuck = await giveOther(s, good, 5n, { stuckOpen: true });
  const bad = await giveTokens(s, frozen, V.TOKEN_PROGRAM, 3n);
  await net.send([token(V.TOKEN_PROGRAM, [at(bad, 'w'), at(frozen), at(net.payer.address, 's')], V.u8(10))], net.payer);
  await net.finalized(await net.send([transfer(net.payer.address, s.refundKey, 20_000_000n)], net.payer));
  const [source, key, inWsol] = [await net.lamports(wallet.address), await net.lamports(s.refundKey), await net.lamports(wsol)];
  const { actionCounter } = await net.vault(s);

  const { code, answer, output } = await net.kitResult(home, ['close', '--confirm-close']);
  assert.equal(code, 1, output);
  assert.deepEqual([answer.destination, answer.closed, answer.swept, answer.left.map((x) => x.account)], [wallet.address, true, [wsol, stuck], [bad]], output);
  assert.match(answer.left[0].reason, /did not go through/);
  assert.equal(answer.notes.length, 1);
  assert.ok(answer.notes[0].includes(stuck) && /could not be closed/.test(answer.notes[0]), answer.notes[0]);
  assert.equal(await net.lamports(wallet.address), source + inWsol);
  assert.equal(await net.tokens(V.associatedTokenAddress(wallet.address, good)), 5n);
  assert.deepEqual([await net.tokens(stuck), await net.tokens(bad)], [0n, 3n]);
  assert.equal(await net.account(V.associatedTokenAddress(wallet.address, frozen)), null, 'no rent was spent on the frozen token');
  assert.equal(await net.lamports(s.refundKey), key - 2n * 5_000n - (await rentFor(165)));
  const v = await net.vault(s);
  assert.deepEqual([v.exiting, v.exitDestination, v.actionCounter], [true, wallet.address, actionCounter]);
});

// ---------------------------------------------------------------- a stranger's harmless transactions, and transfers that are not final

test('[stranger] unsigned Assigns before and after the first transfer, final before the helper looks: it still opens', async () => {
  const helper = await net.startHelper();
  const owner = await net.owner();
  const { s, wallet } = owner;
  const stranger = await net.wallet('stranger');
  await net.send([assignToSystem(s.deposit)], stranger);
  await pay(wallet, s.deposit);
  await net.finalized(await net.send([assignToSystem(s.deposit)], stranger));
  const history = await net.rpc('getSignaturesForAddress', [s.deposit, { commitment: 'finalized' }]);
  assert.deepEqual(history.map((e) => e.err), [null, null, null]);
  const checked = await net.status(owner, ['opened', 'stop'], { helper });
  assert.deepEqual([checked.state, checked.creator, checked.otherSenders], ['opened', wallet.address, []], checked.reasons.join());
  await net.openedOnce(s, wallet.address);
});

test('[simulated: when the Assign lands] [stranger] an unsigned Assign after the helper\'s check, before its opening: the kit still accepts the vault', async () => {
  const owner = await net.owner();
  const { s, wallet } = owner;
  const stranger = await net.wallet('stranger');
  let assigned = null;
  const url = await net.proxy(async (method, params, forward) => {
    // The helper has finished checking, and has signed. The Assign is real. Only its timing is arranged.
    if (method === 'sendTransaction' && !assigned) assigned = await net.send([assignToSystem(s.deposit)], stranger);
    return forward();
  });
  const helper = await net.startHelper({ rpc: [url] });
  await pay(wallet, s.deposit);
  const checked = await net.status(owner, ['opened', 'stop'], { helper });
  assert.deepEqual([checked.state, checked.creator], ['opened', wallet.address], checked.reasons.join());
  const order = (await net.rpc('getSignaturesForAddress', [s.deposit, { commitment: 'finalized' }])).map((e) => e.signature);
  const [open] = await net.helperTransactions(s);
  assert.deepEqual(order.slice(0, 2), [open.transaction.signatures[0], assigned], 'the Assign is the last transaction before the opening');
  await net.openedOnce(s, wallet.address);
  await net.send(await net.decide(owner, checked.creator, 'confirm'), net.payer);
  assert.equal((await net.status(owner, ['confirmed', 'stop'])).state, 'confirmed');
});

test('[pending] while a transfer is not final, nothing shows the address, says that nothing was sent, or makes another setup', async () => {
  const helper = await net.startHelper();
  const owner = await net.owner();
  const { s, wallet, home } = owner;
  const stated = '--i-have-not-sent-anything';
  // Before sending, only the owner's statement shows it again.
  assert.equal((await net.kit(home, ['status'])).deposit, null);
  assert.equal((await net.kit(home, ['status', stated])).deposit, s.deposit);
  assert.match((await net.kit(home, owner.setupArgs())).error, /do not send again/);

  const signature = await pay(wallet, s.deposit);
  const answers = [];
  for (const args of [['status'], ['status', stated], ['links'], [...owner.setupArgs(), stated]]) {
    answers.push([args.slice(0, 1).concat(args.includes(stated) ? stated : []).join(' '), await net.kit(home, args)]);
  }
  const { value: [status] } = await net.rpc('getSignatureStatuses', [[signature]]);
  assert.equal(status.confirmationStatus, 'confirmed', 'the transfer was still not final after every command');
  for (const [name, answer] of answers) {
    const text = JSON.stringify(answer);
    assert.ok(!text.includes(s.deposit), name);
    assert.doesNotMatch(text, /nothing (has been|was) sent|Send about/i, name);
    assert.match(text, /do not send (again|more)/i, name);
  }
  for (const [, answer] of answers.slice(0, 2)) {
    assert.deepEqual([answer.state, answer.deposit], ['waiting', null]);
    assert.match(answer.reasons.join(), /already happened/);
  }
  assert.match(answers.at(-1)[1].error, /earlier setup has money/);

  const checked = await net.status(owner, 'opened', { helper });
  assert.equal(checked.creator, wallet.address);
  await net.openedOnce(s, wallet.address);
  assert.ok((await net.kit(home, owner.setupArgs())).deposit, 'once its vault is open, another setup is fine');
});

// ---------------------------------------------------------------- Review Focus 4

test('[focus 4] 1,010 tiny transfers push the first transfer off the first page: the same sender is found', async () => {
  const helper = await net.startHelper();
  const owner = await net.owner();
  const { s, wallet } = owner;
  await pay(wallet, s.deposit);
  const spammer = await net.wallet('spammer');
  let last;
  for (let n = 1; n <= 1010; n += 50) {
    const batch = Array.from({ length: Math.min(50, 1011 - n) }, (_, i) => net.submit([transfer(spammer.address, s.deposit, BigInt(n + i))], spammer, [], { preflight: false }));
    const signatures = await Promise.all(batch);
    for (const signature of signatures) assert.deepEqual(await net.landed(signature), { err: null });
    last = signatures.at(-1);
  }
  await net.finalized(last);
  const page = await net.rpc('getSignaturesForAddress', [s.deposit, { commitment: 'finalized', limit: 1000 }]);
  assert.equal(page.length, 1000);
  const first = await net.rpc('getSignaturesForAddress', [s.deposit, { commitment: 'finalized', limit: 1000, before: page.at(-1).signature }]);
  assert.equal(first.length, 11, 'the first transfer is on the second page');
  const checked = await net.status(owner, 'opened', { helper });
  assert.deepEqual([checked.creator, checked.otherSenders], [wallet.address, []]);
  await net.openedOnce(s, wallet.address);
});

/** Two transfers of X from different wallets that really land in the same slot, in the order the block has them. */
async function sameSlot() {
  for (let tries = 0; tries < 15; tries++) {
    const owner = await net.owner();
    const wallets = [owner.wallet, await net.wallet('other')];
    const signatures = await Promise.all(wallets.map((w) => net.submit([transfer(w.address, owner.s.deposit, X)], w)));
    await Promise.all(signatures.map((x) => net.finalized(x)));
    const slots = await Promise.all(signatures.map(async (x) => (await net.rpc('getTransaction', [x, { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 0 }])).slot));
    if (slots[0] !== slots[1]) continue;
    const block = await net.rpc('getBlock', [slots[0], { commitment: 'finalized', transactionDetails: 'signatures', rewards: false, maxSupportedTransactionVersion: 0 }]);
    const order = wallets.map((w, i) => [block.signatures.indexOf(signatures[i]), w.address]).sort(([a], [b]) => a - b);
    assert.ok(order[0][0] >= 0);
    return { owner, order: order.map(([, w]) => w) };
  }
  throw new Error('no two transfers landed in the same slot');
}

test('[focus 4] two transfers of X in the same slot: the one earlier in the block is the creator', async () => {
  const helper = await net.startHelper();
  const { owner, order } = await sameSlot();
  const checked = await net.status(owner, 'opened', { helper });
  assert.deepEqual([checked.creator, checked.otherSenders], [order[0], [order[1]]]);
  await net.openedOnce(owner.s, order[0]);
});

test('[simulated: the RPC gives no block positions] [focus 4] two real transfers in the same slot are never guessed at', async () => {
  const { owner } = await sameSlot();
  const blind = await net.proxy(async (method, params, forward) => {
    if (method === 'getBlock') return undefined;
    const r = await forward();
    if (method === 'getTransaction' && r) delete r.transactionIndex;
    return r;
  });
  const helper = await net.startHelper({ rpc: [blind] });
  const answer = await helper.open(owner);
  assert.deepEqual([answer.state, /order/.test(answer.reason)], ['none', true], answer.reason);
  const r = await net.kit(owner.home, ['status', '--helper-url', helper.url], blind);
  assert.deepEqual([r.state, r.creator, r.helper], ['waiting', null, null]);
  assert.equal(await net.account(owner.s.vault), null);
});

// ---------------------------------------------------------------- RPCs that are wrong

test('[simulated: one RPC has pruned its history] neither the kit nor the helper uses it', async () => {
  const good = await net.startHelper();
  const { owner } = await openedOwner(good);
  const unopened = await net.owner();
  await net.finalized(await pay(unopened.wallet, unopened.s.deposit));
  const slot = await net.rpc('getSlot', [{ commitment: 'finalized' }]);
  const pruned = await net.proxy((method, params, forward) => (method === 'getFirstAvailableBlock' ? slot : forward()));
  assert.equal((await net.kit(owner.home, ['status'], pruned)).state, 'waiting');
  assert.equal((await net.kit(owner.home, ['status'])).state, 'opened');
  const helper = await net.startHelper({ rpc: [net.url, pruned] });
  const answer = await helper.open(unopened);
  assert.equal(answer.state, 'none');
  assert.match(answer.reason, /does not keep history/);
  assert.equal(await net.account(unopened.s.vault), null);
});

test('[simulated: two RPCs disagree] nothing opens while they disagree, other vaults still open, and it opens once they agree', async () => {
  let lie = false;
  let target;
  const liar = await net.proxy(async (method, params, forward) => {
    const r = await forward();
    if (!lie) return r;
    // It hides everything at the target's deposit address, and the address itself.
    if (method === 'getSignaturesForAddress' && params[0] === target.s.deposit) return [];
    if (method === 'getMultipleAccounts') r.value = r.value.map((a, i) => (params[0][i] === target.s.deposit ? null : a));
    return r;
  });
  const helper = await net.startHelper({ rpc: [net.url, liar] });
  target = await net.owner();
  await net.finalized(await pay(target.wallet, target.s.deposit));
  lie = true;
  const answer = await helper.open(target);
  assert.deepEqual([answer.state, /agree/.test(answer.reason), helper.item(target.s)], ['none', true, undefined], answer.reason);

  // It enters the queue, and then they disagree before anything is signed.
  lie = false;
  const paused = await net.startHelper({
    rpc: [net.url, await net.proxy((method, params, forward) => (method === 'getLatestBlockhash' ? undefined : forward()))],
  });
  assert.equal((await paused.open(target)).state, 'queued');
  await until('a try', () => paused.item(target.s)?.state === 'queued');
  await paused.kill();
  lie = true;
  const again = await net.startHelper({ rpc: [net.url, liar], stateFile: paused.stateFile });
  const other = await net.owner();
  await pay(other.wallet, other.s.deposit);
  assert.equal((await net.status(other, 'opened', { helper: again })).creator, other.wallet.address);
  assert.equal((await again.status(target.s)).state, 'queued');
  assert.equal(await net.account(target.s.vault), null);
  lie = false;
  await until('done', async () => (await again.status(target.s)).state === 'done');
  await net.openedOnce(target.s, target.wallet.address);
});

// ---------------------------------------------------------------- Review Focus 5: crashes

/** A funded owner whose first transfer is final. */
async function funded() {
  const owner = await net.owner();
  await net.finalized(await pay(owner.wallet, owner.s.deposit));
  return owner;
}
/** A helper whose RPC is a proxy with `hook`, asked to open a funded vault. */
async function asked(hook) {
  const owner = await funded();
  const control = { hook };
  const url = await net.proxy((...args) => control.hook(...args));
  const helper = await net.startHelper({ rpc: [url] });
  control.helper = helper;
  assert.equal((await helper.open(owner)).state, 'queued');
  return { owner, helper, control };
}

test('[simulated: a crash while queued, before anything is signed] [focus 5] a restart opens it once', async () => {
  const { owner, helper, control } = await asked(async (method, params, forward) => {
    if (method !== 'getLatestBlockhash') return forward();
    control.helper.kill();
    return undefined;
  });
  await helper.exited;
  assert.deepEqual([helper.item(owner.s).state, helper.item(owner.s).tx], ['queued', null]);
  const again = await net.startHelper({ stateFile: helper.stateFile });
  await until('done', async () => (await again.status(owner.s)).state === 'done');
  await net.openedOnce(owner.s, owner.wallet.address);
});

test('[simulated: a crash after the signed bytes are saved, before they are sent] [focus 5] a restart sends the same bytes', async () => {
  const sent = [];
  const { owner, helper, control } = await asked(async (method, params, forward) => {
    if (method !== 'sendTransaction') return forward();
    sent.push(params[0]);
    control.helper.kill(); // the request never reaches the validator
    return undefined;
  });
  await helper.exited;
  const { state, tx } = helper.item(owner.s);
  assert.deepEqual([state, tx.bytes], ['sent', sent[0]]);
  assert.deepEqual((await net.rpc('getSignatureStatuses', [[tx.signature]])).value, [null], 'it was never sent');
  control.hook = (method, params, forward) => {
    if (method === 'sendTransaction') sent.push(params[0]);
    assert.notEqual(method, 'getLatestBlockhash', 'nothing new is signed');
    return forward();
  };
  const again = await net.startHelper({ stateFile: helper.stateFile, rpc: [await net.proxy((...a) => control.hook(...a))] });
  await until('done', async () => (await again.status(owner.s)).state === 'done');
  assert.deepEqual([...new Set(sent)], [tx.bytes]);
  await net.openedOnce(owner.s, owner.wallet.address);
  assert.equal((await net.helperTransactions(owner.s))[0].transaction.signatures[0], tx.signature);
});

test('[simulated: a crash after sending, before the answer arrives] [focus 5] a restart finds the open vault and pays once', async () => {
  const { owner, helper, control } = await asked(async (method, params, forward) => {
    if (method !== 'sendTransaction') return forward();
    await forward(); // the validator has it
    control.helper.kill(); // the helper never hears back
    return undefined;
  });
  await helper.exited;
  const { state, tx } = helper.item(owner.s);
  assert.equal(state, 'sent');
  assert.deepEqual(await net.landed(tx.signature), { err: null });
  const again = await net.startHelper({ stateFile: helper.stateFile });
  await until('done', async () => (await again.status(owner.s)).state === 'done');
  await net.openedOnce(owner.s, owner.wallet.address);
});

test('[simulated: a crash before sending, and the helper stays off until the transaction has expired] [focus 5] one new transaction opens it', { timeout: 300_000 }, async () => {
  const { owner, helper, control } = await asked(async (method, params, forward) => {
    if (method !== 'sendTransaction') return forward();
    control.helper.kill();
    return undefined;
  });
  await helper.exited;
  const { tx } = helper.item(owner.s);
  await until('the transaction to expire', async () => (await net.rpc('getBlockHeight', [{ commitment: 'finalized' }])) > tx.lastValidBlockHeight, 200);
  const sent = [];
  control.hook = (method, params, forward) => {
    if (method === 'sendTransaction') sent.push(params[0]);
    return forward();
  };
  const again = await net.startHelper({ stateFile: helper.stateFile, rpc: [await net.proxy((...a) => control.hook(...a))] });
  await until('done', async () => (await again.status(owner.s)).state === 'done');
  assert.equal(new Set(sent).size, 1);
  assert.ok(!sent.includes(tx.bytes), 'the expired bytes are not sent again');
  await net.openedOnce(owner.s, owner.wallet.address);
});

test('a crash once it is done: a restart sends nothing more', async () => {
  const owner = await funded();
  const helper = await net.startHelper();
  await helper.open(owner);
  await until('done', async () => (await helper.status(owner.s)).state === 'done');
  await helper.kill();
  const saved = fs.readFileSync(helper.stateFile, 'utf8');
  const methods = [];
  const again = await net.startHelper({
    stateFile: helper.stateFile, rpc: [await net.proxy((method, params, forward) => (methods.push(method), forward()))],
  });
  assert.equal((await again.open(owner)).state, 'done');
  await sleep(4_000);
  assert.deepEqual(methods, []);
  assert.equal(fs.readFileSync(helper.stateFile, 'utf8'), saved);
  await net.openedOnce(owner.s, owner.wallet.address);
});

test('[simulated: an impossible account at the vault address parks it, then a crash] a restart keeps it parked, others open, and asking again opens it', async () => {
  const owner = await funded();
  let wrong = true;
  let reads = 0;
  const url = await net.proxy(async (method, params, forward) => {
    const r = await forward();
    const at = method === 'getMultipleAccounts' ? params[0].indexOf(owner.s.vault) : -1;
    // The check of the request sees nothing there, so the item is queued. From the next read on, there is an impossible account.
    if (at >= 0) reads += 1;
    if (wrong && at >= 0 && reads > 1) r.value[at] = { owner: net.program, lamports: 1, executable: false, data: ['AA==', 'base64'] };
    return r;
  });
  const helper = await net.startHelper({ rpc: [url] });
  assert.equal((await helper.open(owner)).state, 'queued');
  await until('parked', async () => (await helper.status(owner.s)).state === 'parked', 20);
  assert.equal(await net.account(owner.s.vault), null);
  await helper.kill();

  const again = await net.startHelper({ rpc: [url], stateFile: helper.stateFile });
  const other = await net.owner();
  await pay(other.wallet, other.s.deposit);
  assert.equal((await net.status(other, 'opened', { helper: again })).creator, other.wallet.address);
  assert.equal((await again.status(owner.s)).state, 'parked');
  assert.equal(await net.account(owner.s.vault), null);
  wrong = false;
  assert.notEqual((await again.open(owner)).state, 'parked');
  await until('done', async () => (await again.status(owner.s)).state === 'done');
  await net.openedOnce(owner.s, owner.wallet.address);
});

test('nothing the helper prints or saves holds its private key', async () => {
  const helper = await net.startHelper();
  const { owner } = await openedOwner(helper);
  const key = JSON.parse(fs.readFileSync(net.helperFile, 'utf8'));
  const seed = Uint8Array.from(key.slice(0, 32));
  const everything = helper.log() + fs.readFileSync(helper.stateFile, 'utf8');
  assert.ok(everything.includes(owner.s.deposit));
  for (const secret of [V.hexEncode(seed), V.base64urlEncode(seed), Buffer.from(seed).toString('base64'), V.base58Encode(Uint8Array.from(key)), key.slice(0, 6).join()]) {
    assert.ok(!everything.includes(secret));
  }
});
