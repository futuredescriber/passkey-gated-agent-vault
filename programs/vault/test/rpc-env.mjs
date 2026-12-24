// The test harness's environment over JSON-RPC, for a real
// solana-test-validator (validator tests) or a local mainnet fork. Reads are
// synchronous (curl) so the harness's helpers work unchanged.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createKeyPairSignerFromBytes, generateKeyPairSigner, getBase64EncodedWireTransaction } from '@solana/kit';
import { Env, V } from './harness.mjs';

export function rpcCall(url, method, params = []) {
  const out = execFileSync('curl', ['-s', url, '-H', 'content-type: application/json', '-d', JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })]);
  const j = JSON.parse(out);
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const keyFile = async (file) => createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(file))));

/** The harness's environment, over RPC. */
export class RpcEnv extends Env {
  static async make(url, { payer, mintAuthority } = {}) {
    const env = new RpcEnv();
    env.url = url;
    env.payer = payer ?? (await generateKeyPairSigner());
    await env.fund(env.payer.address, 50_000_000_000n);
    env.mintAuthority = mintAuthority ?? (await generateKeyPairSigner());
    await env.fund(env.mintAuthority.address, 1_000_000_000n);
    return env;
  }
  rpc(method, params) {
    return rpcCall(this.url, method, params);
  }
  now() {
    const clock = Uint8Array.from(Buffer.from(this.rpc('getAccountInfo', ['SysvarC1ock11111111111111111111111111111111', { encoding: 'base64', commitment: 'confirmed' }]).value.data[0], 'base64'));
    return Number(V.readI64(clock, 32));
  }
  advance() {
    throw new Error('the real clock cannot be moved');
  }
  async fund(addr, amount) {
    const sig = this.rpc('requestAirdrop', [addr, Number(amount)]);
    for (let i = 0; i < 720 && !this.rpc('getSignatureStatuses', [[sig]]).value[0]?.confirmationStatus; i++) await sleep(250);
  }
  rent(len) {
    return BigInt(this.rpc('getMinimumBalanceForRentExemption', [Number(len)]));
  }
  account(addr) {
    const v = this.rpc('getAccountInfo', [addr, { encoding: 'base64', commitment: 'confirmed' }]).value;
    return v ? { data: Buffer.from(v.data[0], 'base64'), lamports: BigInt(v.lamports), programAddress: v.owner, owner: v.owner, executable: v.executable } : null;
  }
  async lifetime() {
    const { value } = this.rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
    return { blockhash: value.blockhash, lastValidBlockHeight: BigInt(value.lastValidBlockHeight) };
  }
  async submit(signed, bytes) {
    const sig = this.rpc('sendTransaction', [getBase64EncodedWireTransaction(signed), { encoding: 'base64', skipPreflight: true }]);
    let status;
    for (let i = 0; i < 720; i++) { // three minutes: a validator on a busy machine can be many times slower
      status = this.rpc('getSignatureStatuses', [[sig]]).value[0];
      if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') break;
      await sleep(250);
    }
    const t = this.rpc('getTransaction', [sig, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
    if (t === null) throw new Error(`transaction ${sig} did not land in three minutes`);
    const err = t.meta.err;
    const custom = err?.InstructionError?.[1]?.Custom;
    return { ok: !err, err: err ? JSON.stringify(err) : null, code: custom ?? null, logs: t.meta.logMessages ?? [], cu: t.meta.computeUnitsConsumed, bytes };
  }
}

