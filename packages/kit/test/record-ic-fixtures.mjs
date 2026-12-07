#!/usr/bin/env node
// Records the certificates test/ic.test.mjs checks offline:
//
//   node test/record-ic-fixtures.mjs local     a local PocketIC replica (apps/approval-page/canister)
//   node test/record-ic-fixtures.mjs mainnet   one anonymous read_state of the Internet Identity
//                                              canister's module hash and controllers on the IC
//
// Bytes are stored as hex in groups of eight (the leak gate refuses long
// base58-like runs), as in apps/approval-page/*.PAGE_HASHES.

import fs from 'node:fs';
import path from 'node:path';
import { certifiedCall, fromHex, listPermittedArg, MAINNET_API, MAINNET_ROOT_KEY, readCanisterState, readCertifiedAssets, toHex } from '../src/ic.js';

const DIR = path.join(import.meta.dirname, 'fixtures');
const grouped = (bytes) => toHex(bytes).match(/.{1,8}/g).join(' ');
const write = (name, value) => {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(path.join(DIR, name), `${JSON.stringify(value, null, 1)}\n`);
  console.log(`wrote test/fixtures/${name}`);
};

const which = process.argv[2];
if (which === 'mainnet') {
  const canisterId = 'rdmx6-jaaaa-aaaaa-aaadq-cai';
  const s = await readCanisterState({ apiUrl: MAINNET_API, canisterId, rootKey: MAINNET_ROOT_KEY });
  write('ic-mainnet.json', { recordedWith: 'node test/record-ic-fixtures.mjs mainnet', canisterId, timeMs: s.timeMs,
    moduleHash: grouped(Buffer.from(s.moduleHash, 'hex')), controllers: s.controllers, certificate: grouped(s.certificate) });
} else if (which === 'local') {
  const { deployLocal, PIN } = await import('../../../apps/approval-page/canister/local-replica.mjs');
  const { replica, canisterId, canisterBytes } = await deployLocal();
  try {
    const read = () => readCanisterState({ apiUrl: replica.apiUrl, canisterId, rootKey: replica.rootKey });
    // A fixed nonce and expiry, so a test can rebuild the request id the certificate names.
    const ingressExpiry = BigInt(Date.now() + 120_000) * 1_000_000n, nonce = new Uint8Array(8);
    const commit = async () => {
      const { certificate } = await certifiedCall({ apiUrl: replica.apiUrl, canisterId: canisterBytes, method: 'list_permitted',
        arg: listPermittedArg('Commit'), rootKey: fromHex(replica.rootKey), nonce, ingressExpiry });
      return grouped(certificate);
    };
    const controlled = { ...await read(), commit: await commit() };
    const assets = await readCertifiedAssets({ apiUrl: replica.apiUrl, canisterId, rootKey: replica.rootKey });
    await replica.lock(canisterBytes);
    // Another nonce: the same request again would be refused as a replay.
    nonce[0] = 1;
    const locked = { ...await read(), commit: await commit() };
    write('ic-local.json', {
      recordedWith: 'node test/record-ic-fixtures.mjs local', canisterId, rootKey: grouped(Buffer.from(replica.rootKey, 'hex')),
      moduleHash: PIN.wasm.sha256, controllers: controlled.controllers,
      pages: Object.fromEntries([...assets.assets].map(([k, v]) => [k, grouped(Buffer.from(v, 'hex'))])),
      listPermittedCommit: { ingressExpiry: String(ingressExpiry), nonces: [0, 1] },
      controlled: { timeMs: controlled.timeMs, certificate: grouped(controlled.certificate), commitCall: controlled.commit },
      locked: { timeMs: locked.timeMs, certificate: grouped(locked.certificate), commitCall: locked.commit },
      certifiedTree: { timeMs: assets.timeMs, reply: grouped(assets.reply) },
    });
  } finally {
    await replica.stop();
  }
} else {
  console.error('usage: node test/record-ic-fixtures.mjs local|mainnet');
  process.exitCode = 2;
}
