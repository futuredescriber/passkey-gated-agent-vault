// Deploys the two pages to the pinned asset canister on a local PocketIC
// replica, for tests and the reviewer check. Local only: it never talks to the
// Internet Computer mainnet. Usage: node canister/local-replica.mjs --help
//
// PocketIC's REST API: https://github.com/dfinity/ic/tree/master/packages/pocket-ic
// (src/common/rest.rs). Candid: https://github.com/dfinity/candid/blob/master/spec/Candid.md

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { candidDecode, checkCanister, idlHash, principalFromText, principalToText } from '../../../packages/kit/src/ic.js';
import { PAGES, siteFiles } from '../scripts/page.mjs';

const HERE = import.meta.dirname;
export const PIN = JSON.parse(fs.readFileSync(path.join(HERE, 'asset-canister.json'), 'utf8'));
const CACHE = path.join(HERE, '.cache');
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const pinHash = (s) => s.replaceAll(' ', '');

// ------------------------------------------------------------------ pinned downloads

async function download(url, file, want) {
  if (fs.existsSync(file) && sha256(fs.readFileSync(file)) === want) return file;
  const r = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!r.ok) throw new Error(`Download of ${url} failed: HTTP ${r.status}`);
  const bytes = Buffer.from(await r.arrayBuffer());
  if (sha256(bytes) !== want) throw new Error(`${url} has SHA-256 ${sha256(bytes)}, expected ${want}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

/** The pinned asset canister Wasm (gzipped, as released), checked against its pinned SHA-256. */
export async function assetWasm() {
  const file = await download(PIN.wasm.url, path.join(CACHE, path.basename(PIN.wasm.url)), pinHash(PIN.wasm.sha256));
  return fs.readFileSync(file);
}

/** A PocketIC server binary: $POCKET_IC_BIN, or the pinned release for this platform, downloaded and checked. */
export async function pocketIcBinary() {
  if (process.env.POCKET_IC_BIN) return process.env.POCKET_IC_BIN;
  const name = `pocket-ic-${{ x64: 'x86_64', arm64: 'arm64' }[process.arch]}-${{ darwin: 'darwin', linux: 'linux' }[process.platform]}.gz`;
  const want = PIN.pocketIc.sha256[name];
  if (!want) throw new Error(`No pinned PocketIC build for ${process.platform} ${process.arch}`);
  // The server refuses to run under any name but pocket-ic.
  const bin = path.join(CACHE, `pocket-ic-${PIN.pocketIc.version}`, 'pocket-ic');
  if (!fs.existsSync(bin)) {
    const gz = await download(`${PIN.pocketIc.url}/${name}`, path.join(CACHE, name), pinHash(want));
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, gunzipSync(fs.readFileSync(gz)), { mode: 0o755 });
  }
  return bin;
}

// ------------------------------------------------------------------ Candid (encoding only)

const uleb = (n) => { n = BigInt(n); const o = []; do { let b = Number(n & 127n); n >>= 7n; if (n) b |= 128; o.push(b); } while (n); return o; };
const sleb = (n) => { n = BigInt(n); const o = []; for (;;) { const b = Number(n & 127n); n >>= 7n; if ((n === 0n && !(b & 64)) || (n === -1n && b & 64)) { o.push(b); return o; } o.push(b | 128); } };
export const C = {
  null: { p: -1 }, bool: { p: -2 }, nat: { p: -3 }, nat8: { p: -5 }, nat64: { p: -8 }, text: { p: -15 }, principal: { p: -24 },
  opt: (t) => ({ k: -18, t }), vec: (t) => ({ k: -19, t }),
  record: (f) => ({ k: -20, f }), variant: (f) => ({ k: -21, f }),
};
C.blob = C.vec(C.nat8);
const sorted = (f) => Object.entries(f).map(([n, t]) => [idlHash(n), n, t]).sort((a, b) => a[0] - b[0]);

/** Encodes `values` of Candid types `types` into a Candid message. */
export function candidEncode(types, values) {
  const table = [], index = new Map();
  const ref = (t) => {
    if ('p' in t) return sleb(t.p);
    const entry = 'f' in t ? [...sleb(t.k), ...uleb(sorted(t.f).length), ...sorted(t.f).flatMap(([id, , ft]) => [...uleb(id), ...ref(ft)])]
      : [...sleb(t.k), ...ref(t.t)];
    const key = entry.join();
    if (!index.has(key)) { index.set(key, table.length); table.push(entry); }
    return sleb(index.get(key));
  };
  const refs = types.map(ref);
  const val = (t, v) => {
    if ('p' in t) {
      switch (t.p) {
        case -1: return [];
        case -2: return [v ? 1 : 0];
        case -3: return uleb(v);
        case -5: return [v];
        case -8: return Array.from({ length: 8 }, (_, k) => Number((BigInt(v) >> BigInt(8 * k)) & 255n));
        case -15: { const b = [...new TextEncoder().encode(v)]; return [...uleb(b.length), ...b]; }
        case -24: return [1, ...uleb(v.length), ...v];
      }
    }
    if (t.k === -18) return v === undefined || v === null ? [0] : [1, ...val(t.t, v)];
    if (t.k === -19) return t.t.p === -5 ? [...uleb(v.length), ...v] : [...uleb(v.length), ...v.flatMap((x) => val(t.t, x))];
    if (t.k === -20) return sorted(t.f).flatMap(([, n, ft]) => val(ft, v[n]));
    const fields = sorted(t.f), [name] = Object.keys(v), at = fields.findIndex(([, n]) => n === name);
    return [...uleb(at), ...val(fields[at][2], v[name])];
  };
  return new Uint8Array([...new TextEncoder().encode('DIDL'), ...uleb(table.length), ...table.flat(), ...uleb(types.length), ...refs.flat(),
    ...types.flatMap((t, i) => val(t, values[i]))]);
}

// ------------------------------------------------------------------ PocketIC

const b64 = (b) => Buffer.from(b).toString('base64');
const MANAGEMENT = new Uint8Array();
/** The test principal that deploys the local canister: 28 bytes of 0x07 and the self-authenticating tag 0x02. No key exists for it. */
export const TEST_CONTROLLER = new Uint8Array([...new Uint8Array(28).fill(7), 2]);

export class LocalReplica {
  constructor({ server, dir }) { Object.assign(this, { server, dir }); }

  /** The base URL of this instance's IC HTTP API (read_state, query), as verify-release's --ic-url. */
  get apiUrl() { return `${this.url}/instances/${this.instance}/`; }

  static async start({ timeoutMs = 120_000 } = {}) {
    const bin = await pocketIcBinary();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-vault-pic-'));
    const portFile = path.join(dir, 'port');
    // Its own process group, so stop() ends the server and its sandbox processes together.
    // --ttl ends the server 60 s after its last request; --hard-ttl 15 minutes after launch regardless.
    const server = spawn(bin, ['--port-file', portFile, '--ttl', '60', '--hard-ttl', '900'], { stdio: 'ignore', detached: true });
    const replica = new LocalReplica({ server, dir });
    try {
      const deadline = Date.now() + 30_000;
      const port = () => (fs.existsSync(portFile) ? fs.readFileSync(portFile, 'utf8').trim() : '');
      while (!/^\d+$/.test(port())) {
        if (server.exitCode !== null) throw new Error(`PocketIC exited with code ${server.exitCode}`);
        if (Date.now() > deadline) throw new Error('PocketIC did not start within 30 s');
        await new Promise((r) => setTimeout(r, 100));
      }
      replica.url = `http://127.0.0.1:${port()}`;
      const spec = { state_config: 'New', instruction_config: 'Production' };
      const created = await rest(replica.url, 'POST', '/instances', {
        subnet_config_set: { nns: spec, sns: null, ii: null, fiduciary: null, bitcoin: null, system: [], application: [spec], verified_application: [] },
        initial_time: { AutoProgress: { artificial_delay_ms: null } },
      }, timeoutMs);
      if (!created?.Created) throw new Error(`PocketIC instance not created: ${JSON.stringify(created).slice(0, 300)}`);
      const { instance_id: instance, topology } = created.Created;
      const subnets = Object.entries(topology.subnet_configs);
      replica.instance = instance;
      replica.appSubnet = principalFromText(subnets.find(([, c]) => c.subnet_kind === 'Application')[0]);
      const nns = principalFromText(subnets.find(([, c]) => c.subnet_kind === 'NNS')[0]);
      // The root key: the NNS subnet's public key, which signs the application subnet's delegation.
      const key = Buffer.from(await rest(replica.url, 'POST', `/instances/${instance}/read/pub_key`, { subnet_id: b64(nns) }, timeoutMs)).toString('hex');
      replica.rootKey = key.length === 266 ? key : '308182301d060d2b0601040182dc7c0503010201060c2b0601040182dc7c05030201036100' + key;
      return replica;
    } catch (e) {
      await replica.stop();
      throw e;
    }
  }

  /** Ends the server and every process it started, and waits (at most 10 s) until all are gone. */
  async stop() {
    const pids = [this.server.pid, ...descendants(this.server.pid)];
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGTERM');
    const deadline = Date.now() + 10_000;
    while (pids.some(alive)) {
      if (Date.now() > deadline) { for (const pid of pids.filter(alive)) process.kill(pid, 'SIGKILL'); break; }
      await new Promise((r) => setTimeout(r, 100));
    }
    fs.rmSync(this.dir, { recursive: true, force: true });
  }

  async call(canisterId, method, arg, { sender = TEST_CONTROLLER, effective = { CanisterId: b64(canisterId) }, query = false } = {}) {
    const body = { sender: b64(sender), canister_id: b64(canisterId), effective_principal: effective, method, payload: b64(arg) };
    const base = `/instances/${this.instance}`;
    const result = query ? await rest(this.url, 'POST', `${base}/read/query`, body)
      : await rest(this.url, 'POST', `${base}/update/await_ingress_message`, unwrap(await rest(this.url, 'POST', `${base}/update/submit_ingress_message`, body)));
    return new Uint8Array(Buffer.from(unwrap(result), 'base64'));
  }

  async createCanister({ controllers = [TEST_CONTROLLER] } = {}) {
    const settings = C.opt(C.record({ controllers: C.opt(C.vec(C.principal)) }));
    const arg = candidEncode([C.record({ amount: C.opt(C.nat), settings, specified_id: C.opt(C.principal) })],
      [{ amount: 10n ** 13n, settings: { controllers }, specified_id: null }]);
    const reply = await this.call(MANAGEMENT, 'provisional_create_canister_with_cycles', arg, { effective: { SubnetId: b64(this.appSubnet) } });
    return candidDecode(reply)[0][idlHash('canister_id')];
  }

  async installCode(canisterId, wasm, mode = 'install') {
    const arg = candidEncode([C.record({ mode: C.variant({ install: C.null, reinstall: C.null, upgrade: C.opt(C.record({})) }), canister_id: C.principal, wasm_module: C.blob, arg: C.blob })],
      [{ mode: { [mode]: null }, canister_id: canisterId, wasm_module: wasm, arg: new Uint8Array([0x44, 0x49, 0x44, 0x4c, 0, 0]) }]);
    await this.call(MANAGEMENT, 'install_code', arg, { effective: { CanisterId: b64(canisterId) } });
  }

  async setControllers(canisterId, controllers, sender = TEST_CONTROLLER) {
    const arg = candidEncode([C.record({ canister_id: C.principal, settings: C.record({ controllers: C.opt(C.vec(C.principal)) }) })],
      [{ canister_id: canisterId, settings: { controllers } }]);
    await this.call(MANAGEMENT, 'update_settings', arg, { sender, effective: { CanisterId: b64(canisterId) } });
  }

  /** Revokes one of the asset canister's own permissions (Commit, Prepare, ManagePermissions) from `principal`. */
  async revokePermission(canisterId, principal, permission, sender = TEST_CONTROLLER) {
    const arg = candidEncode([C.record({ of_principal: C.principal, permission: C.variant({ Commit: C.null, Prepare: C.null, ManagePermissions: C.null }) })],
      [{ of_principal: principal, permission: { [permission]: null } }]);
    await this.call(canisterId, 'revoke_permission', arg, { sender });
  }

  /**
   * Locks the canister: the deployer gives up the Commit permission the asset
   * canister granted it at install, then the canister's controllers are removed.
   * Removing the controllers alone leaves the pages changeable.
   */
  async lock(canisterId) {
    await this.revokePermission(canisterId, TEST_CONTROLLER, 'Commit');
    await this.setControllers(canisterId, []);
  }

  /**
   * Uploads files ({ key, content }) to the asset canister, in batches of at
   * most 256 KiB of content: the canister refuses to decode one message that
   * holds every page file ("Skipping cost exceeds the limit").
   */
  async upload(canisterId, files) {
    const batches = [[]];
    let size = 0;
    for (const f of files) {
      const length = f.content?.length ?? 0;
      if (size > 0 && size + length > 256 * 1024) { batches.push([]); size = 0; }
      batches.at(-1).push(f);
      size += length;
    }
    for (const batch of batches) await this.uploadBatch(canisterId, batch);
  }

  async uploadBatch(canisterId, files) {
    const batch = await this.call(canisterId, 'create_batch', candidEncode([C.record({})], [{}]));
    const batchId = candidDecode(batch)[0][idlHash('batch_id')];
    const header = C.record({ name: C.text, value: C.text });
    const op = C.variant({
      CreateAsset: C.record({ key: C.text, content_type: C.text, max_age: C.opt(C.nat64), headers: C.opt(C.vec(header)), enable_aliasing: C.opt(C.bool), allow_raw_access: C.opt(C.bool) }),
      SetAssetContent: C.record({ key: C.text, content_encoding: C.text, chunk_ids: C.vec(C.nat), last_chunk: C.opt(C.blob), sha256: C.opt(C.blob) }),
      DeleteAsset: C.record({ key: C.text }),
    });
    const operations = files.flatMap(({ key, content, remove }) => remove ? [{ DeleteAsset: { key } }] : [
      { DeleteAsset: { key } },
      { CreateAsset: { key, content_type: contentType(key), max_age: null, headers: HEADERS, enable_aliasing: true, allow_raw_access: false } },
      { SetAssetContent: { key, content_encoding: 'identity', chunk_ids: [], last_chunk: content, sha256: new Uint8Array(createHash('sha256').update(content).digest()) } },
    ]);
    await this.call(canisterId, 'commit_batch', candidEncode([C.record({ batch_id: C.nat, operations: C.vec(op) })], [{ batch_id: batchId, operations }]));
  }
}

// The recommended response headers (apps/approval-page/README.md, "Serve them locally").
const HEADERS = [
  ['Content-Security-Policy', "frame-ancestors 'none'"], ['Cross-Origin-Opener-Policy', 'same-origin'], ['X-Content-Type-Options', 'nosniff'],
].map(([name, value]) => ({ name, value }));
const TYPES = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', svg: 'image/svg+xml', png: 'image/png', txt: 'text/plain' };
export const contentType = (key) => TYPES[key.split('.').pop()] ?? 'application/octet-stream';

/** The manifest's `pages`: each file of site.PAGE_HASHES and setup.PAGE_HASHES with its SHA-256. */
export function manifestPages() {
  const pages = {};
  for (const page of Object.keys(PAGES))
    for (const line of fs.readFileSync(path.join(HERE, `../${page}.PAGE_HASHES`), 'utf8').trimEnd().split('\n')) {
      const [sum, file] = line.split('  ');
      pages[`${page}/${file}`] = sum.replaceAll(' ', '');
    }
  return pages;
}

/** The pages' files as asset canister keys: site/x at /x, setup/x at /setup/x. */
export function pageAssets() {
  return Object.entries(PAGES).flatMap(([page, dir]) => siteFiles(dir).map((f) => ({
    key: page === 'site' ? `/${f}` : `/setup/${f}`, content: fs.readFileSync(path.join(dir, f)),
  })));
}

// Every process below `pid`, from `ps` (macOS and Linux).
function descendants(pid) {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  const rows = (r.stdout ?? '').trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
  const out = [];
  for (let frontier = [pid]; frontier.length;) {
    frontier = rows.filter(([, ppid]) => frontier.includes(ppid)).map(([p]) => p);
    out.push(...frontier);
  }
  return out;
}

const unwrap = (r) => {
  if (r && typeof r === 'object' && 'Err' in r) throw new Error(`Canister call rejected: ${r.Err.reject_message ?? JSON.stringify(r.Err)}`);
  return r && typeof r === 'object' && 'Ok' in r ? r.Ok : r;
};

async function rest(url, method, route, body, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  const send = (u, m, b) => fetch(u, { method: m, headers: b === undefined ? {} : { 'content-type': 'application/json' }, body: b === undefined ? undefined : JSON.stringify(b), signal: AbortSignal.timeout(timeoutMs) });
  for (;;) {
    let r = await send(url + route, method, body);
    if (r.status === 202) {
      const { state_label, op_id } = await r.json();
      do {
        if (Date.now() > deadline) throw new Error(`PocketIC ${route} did not finish within ${timeoutMs / 1000} s`);
        await new Promise((res) => setTimeout(res, 20));
        r = await send(`${url}/read_graph/${state_label}/${op_id}`, 'GET');
      } while (r.status === 404);
    }
    if (r.status === 409) {
      if (Date.now() > deadline) throw new Error(`PocketIC stayed busy for ${timeoutMs / 1000} s`);
      await new Promise((res) => setTimeout(res, 20));
      continue;
    }
    const text = await r.text();
    if (!r.ok) throw new Error(`PocketIC ${route}: HTTP ${r.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  }
}

/**
 * Starts a local replica, installs the pinned asset canister, uploads the pages
 * and, with `lock`, locks it. The caller must call `replica.stop()`.
 */
export async function deployLocal({ lock = false, files = pageAssets() } = {}) {
  const wasm = await assetWasm();
  const replica = await LocalReplica.start();
  try {
    const id = await replica.createCanister();
    await replica.installCode(id, wasm);
    await replica.upload(id, files);
    if (lock) await replica.lock(id);
    return { replica, canisterId: principalToText(id), canisterBytes: id };
  } catch (e) {
    await replica.stop();
    throw e;
  }
}

const USAGE = `Usage: node canister/local-replica.mjs <command>

  fetch      download the pinned asset canister Wasm and PocketIC into canister/.cache and check their SHA-256
  hash       print the SHA-256 of the pinned Wasm (the module hash a canister running it reports)
  demo       start a local replica, deploy and lock the pages, run verify-release's canister checks
             against it with a local manifest, print the result, then stop the replica`;

if (process.argv[1] === import.meta.filename) {
  const cmd = process.argv[2];
  try {
    if (cmd === 'fetch') {
      await assetWasm();
      console.log(`asset canister Wasm ${pinHash(PIN.wasm.sha256)} and PocketIC ${await pocketIcBinary()} are ready`);
    } else if (cmd === 'hash') {
      console.log(sha256(await assetWasm()));
    } else if (cmd === 'demo') {
      const { replica, canisterId } = await deployLocal({ lock: true });
      try {
        const canister = { network: 'local', id: canisterId, moduleHash: pinHash(PIN.wasm.sha256), controllers: [] };
        const { checks } = await checkCanister({ canister, pages: manifestPages(), apiUrl: replica.apiUrl, rootKey: replica.rootKey });
        console.log(`Local replica ${replica.apiUrl} (root key given locally; not the IC mainnet key), canister ${canisterId}`);
        for (const c of checks) console.log(`${c.name} ${c.status} — ${c.reason}`);
        if (checks.some((c) => c.status !== 'passed')) process.exitCode = 1;
      } finally {
        await replica.stop();
      }
    } else {
      console.log(USAGE);
      process.exitCode = cmd ? 2 : 0;
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
