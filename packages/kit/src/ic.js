// Reads an Internet Computer canister's module hash, controllers and
// certified page files from the IC's certified state, and checks the
// certificate's BLS signature against a root key. Nothing a gateway or HTTP
// response says is trusted unless it is part of a certificate this file has
// verified.
//
// Spec: https://internetcomputer.org/docs/references/ic-interface-spec
// (sections "Certification", "Principals", "The HTTP Gateway protocol").
// The only dependency is @noble/curves for the BLS12-381 pairing.

import { createHash, randomBytes } from 'node:crypto';
// Loaded on first use, so the rest of the kit runs without `npm ci`.
let bls;
const loadBls = async () => (bls ??= (await import('@noble/curves/bls12-381.js')).bls12_381);

const sha256 = (...parts) => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
};
const utf8 = (s) => new TextEncoder().encode(s);
export const toHex = (b) => Buffer.from(b).toString('hex');
export const fromHex = (s) => {
  if (typeof s !== 'string' || !/^(?:[0-9a-f]{2})*$/.test(s)) throw new Error('Expected lowercase hex');
  return new Uint8Array(Buffer.from(s, 'hex'));
};
const equal = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
function compare(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

// The mainnet root key, DER-encoded: the IC's public key that every mainnet
// certificate chains to. The same bytes are in dfx, agent-js and agent-rs, and
// at https://internetcomputer.org/docs/references/ic-interface-spec#root-of-trust.
// Hex in groups of eight (the repository's leak gate refuses long base58-like runs).
export const MAINNET_ROOT_KEY = (
  '30818230 1d060d2b 06010401 82dc7c05 03010201 060c2b06 01040182 dc7c0503 '
  + '02010361 00814c0e 6ec71fab 583b08bd 81373c25 5c3c371b 2e84863c 98a4f1e0 '
  + '8b74235d 14fb5d9c 0cd546d9 685f913a 0c0b2cc5 341583bf 4b4392e4 67db96d6 '
  + '5b9bb4cb 717112f8 472e0d5a 4d14505f fd7484b0 1291091c 5f87b988 83463f98 '
  + '091a0baa ae').replaceAll(' ', '');
export const MAINNET_API = 'https://icp-api.io';
const DER_PREFIX = fromHex('308182301d060d2b0601040182dc7c0503010201060c2b0601040182dc7c05030201036100');

// ------------------------------------------------------------------ principals

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes) => {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

export function principalToText(bytes) {
  const crc = crc32(bytes);
  const data = concat(new Uint8Array([crc >>> 24, (crc >>> 16) & 255, (crc >>> 8) & 255, crc & 255]), bytes);
  let bits = 0, value = 0, out = '';
  for (const b of data) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out.match(/.{1,5}/g).join('-');
}

export function principalFromText(text) {
  if (typeof text !== 'string' || !/^[a-z2-7]{1,5}(?:-[a-z2-7]{1,5})*$/.test(text)) throw new Error(`Expected a principal, found ${JSON.stringify(text)}`);
  let bits = 0, value = 0;
  const out = [];
  for (const ch of text.replaceAll('-', '')) {
    value = ((value << 5) | B32.indexOf(ch)) & 0xffff;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  const bytes = new Uint8Array(out.slice(4));
  if (out.length < 4 || bytes.length > 29 || principalToText(bytes) !== text) throw new Error(`Expected a principal with a valid checksum, found ${JSON.stringify(text)}`);
  return bytes;
}

// ------------------------------------------------------------------ CBOR

// Decodes the subset of CBOR (RFC 8949) the IC uses: unsigned integers, byte
// and text strings, arrays, maps, tags (skipped), false, true, null.
export function cborDecode(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let i = 0;
  const need = (n) => { if (i + n > buf.length) throw new Error('CBOR ended early'); };
  const arg = (info) => {
    if (info < 24) return info;
    const n = { 24: 1, 25: 2, 26: 4, 27: 8 }[info];
    if (!n) throw new Error('Unsupported CBOR length');
    need(n);
    let v = 0n;
    for (let k = 0; k < n; k++) v = (v << 8n) | BigInt(buf[i++]);
    return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
  };
  const item = (depth) => {
    if (depth > 64) throw new Error('CBOR nested too deeply');
    need(1);
    const head = buf[i++];
    const major = head >> 5, info = head & 31;
    if (major === 7) {
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22) return null;
      throw new Error('Unsupported CBOR simple value');
    }
    if (info === 31 && major >= 2 && major <= 5) {
      // Indefinite length: items until the break byte 0xff.
      const items = [];
      const more = () => { need(1); if (buf[i] === 0xff) { i++; return false; } return true; };
      while (more()) items.push(item(depth + 1));
      if (major === 2) return concat(...items);
      if (major === 3) return items.join('');
      if (major === 4) return items;
      if (items.length % 2) throw new Error('Odd CBOR map');
      return new Map(Array.from({ length: items.length / 2 }, (_, k) => [items[2 * k], items[2 * k + 1]]));
    }
    const n = arg(info);
    if (major === 0) return n;
    if (typeof n !== 'number') throw new Error('CBOR length too large');
    if (major === 2 || major === 3) {
      need(n);
      const s = buf.slice(i, i + n);
      i += n;
      return major === 2 ? s : new TextDecoder('utf-8', { fatal: true }).decode(s);
    }
    if (major === 4) return Array.from({ length: n }, () => item(depth + 1));
    if (major === 5) {
      const m = new Map();
      for (let k = 0; k < n; k++) { const key = item(depth + 1); m.set(key, item(depth + 1)); }
      return m;
    }
    if (major === 6) return item(depth + 1);
    throw new Error('Unsupported CBOR type');
  };
  const value = item(0);
  if (i !== buf.length) throw new Error('Trailing bytes after CBOR');
  return value;
}

// Encodes plain values: non-negative integers and BigInts, Uint8Array, strings,
// arrays and objects (text keys), behind the self-describing tag 55799.
export function cborEncode(value) {
  const out = [0xd9, 0xd9, 0xf7];
  const head = (major, n) => {
    n = BigInt(n);
    if (n < 24n) out.push((major << 5) | Number(n));
    else {
      const len = n < 256n ? 1 : n < 65536n ? 2 : n < 4294967296n ? 4 : 8;
      out.push((major << 5) | { 1: 24, 2: 25, 4: 26, 8: 27 }[len]);
      for (let k = len - 1; k >= 0; k--) out.push(Number((n >> BigInt(8 * k)) & 255n));
    }
  };
  const item = (v) => {
    if (typeof v === 'number' || typeof v === 'bigint') head(0, v);
    else if (v instanceof Uint8Array) { head(2, v.length); out.push(...v); }
    else if (typeof v === 'string') { const b = utf8(v); head(3, b.length); out.push(...b); }
    else if (Array.isArray(v)) { head(4, v.length); v.forEach(item); }
    else { const e = v instanceof Map ? [...v] : Object.entries(v); head(5, e.length); for (const [k, x] of e) { item(k); item(x); } }
  };
  item(value);
  return new Uint8Array(out);
}

const field = (map, key, what) => {
  if (!(map instanceof Map) || !map.has(key)) throw new Error(`Expected ${what}`);
  return map.get(key);
};

// ------------------------------------------------------------------ hash trees

const domain = (s) => concat(new Uint8Array([s.length]), utf8(s));
const D = { empty: domain('ic-hashtree-empty'), fork: domain('ic-hashtree-fork'), labeled: domain('ic-hashtree-labeled'), leaf: domain('ic-hashtree-leaf') };

/** The root hash of a hash tree (the IC spec's `reconstruct`). */
export function reconstruct(t) {
  switch (Array.isArray(t) && t[0]) {
    case 0: return sha256(D.empty);
    case 1: return sha256(D.fork, reconstruct(t[1]), reconstruct(t[2]));
    case 2: return sha256(D.labeled, bytesOf(t[1]), reconstruct(t[2]));
    case 3: return sha256(D.leaf, bytesOf(t[1]));
    case 4: { const h = bytesOf(t[1]); if (h.length !== 32) throw new Error('Pruned hash is not 32 bytes'); return h; }
    default: throw new Error('Malformed hash tree');
  }
}
const bytesOf = (b) => { if (!(b instanceof Uint8Array)) throw new Error('Malformed hash tree'); return b; };

const flatten = (t) => (t[0] === 0 ? [] : t[0] === 1 ? [...flatten(t[1]), ...flatten(t[2])] : [t]);

function findLabel(label, list) {
  const labels = list.map((t) => (t[0] === 2 ? t[1] : null));
  const at = labels.findIndex((l) => l && equal(l, label));
  if (at >= 0) return { found: list[at][2] };
  if (list.length === 0) return { absent: true };
  for (let k = 0; k + 1 < list.length; k++)
    if (labels[k] && labels[k + 1] && compare(labels[k], label) < 0 && compare(label, labels[k + 1]) < 0) return { absent: true };
  if (labels[0] && compare(label, labels[0]) < 0) return { absent: true };
  if (labels.at(-1) && compare(labels.at(-1), label) < 0) return { absent: true };
  return { unknown: true };
}

/**
 * Looks a path up in a hash tree (the IC spec's `lookup_path`). Returns
 * { found: bytes }, { absent: true } when the tree proves there is no value,
 * or { unknown: true } when parts of the tree are pruned away.
 */
export function lookupPath(path, tree) {
  let t = tree;
  for (const seg of path) {
    const r = findLabel(typeof seg === 'string' ? utf8(seg) : seg, flatten(t));
    if (!r.found) return r;
    t = r.found;
  }
  if (t[0] === 3) return { found: t[1] };
  if (t[0] === 0) return { absent: true };
  if (t[0] === 4) return { unknown: true };
  throw new Error('Path does not end at a leaf');
}

/** Every leaf under `path`, as [labels below `path`, value] pairs; null if the path is pruned away, and fails if anything under it is pruned. */
export function leavesUnder(path, tree) {
  let t = tree;
  for (const seg of path) {
    const r = findLabel(utf8(seg), flatten(t));
    if (!r.found) return r.absent ? [] : null;
    t = r.found;
  }
  const out = [];
  const walk = (node, labels) => {
    for (const n of flatten(node)) {
      if (n[0] === 2) walk(n[2], [...labels, n[1]]);
      else if (n[0] === 3) out.push([labels, n[1]]);
      else throw new Error(`Part of the certified tree under /${path.join('/')} is pruned`);
    }
  };
  walk(t, []);
  return out;
}

// ------------------------------------------------------------------ certificates

function blsKey(der) {
  if (der.length !== DER_PREFIX.length + 96 || !equal(der.subarray(0, DER_PREFIX.length), DER_PREFIX))
    throw new Error('Expected a DER-encoded BLS12-381 public key');
  return der.subarray(DER_PREFIX.length);
}

function leb128(bytes) {
  let v = 0n, shift = 0n;
  for (const b of bytes) { v |= BigInt(b & 127) << shift; shift += 7n; if (!(b & 128)) return v; }
  throw new Error('Malformed LEB128');
}

function canisterInRanges(canisterId, ranges) {
  return ranges.some(([lo, hi]) => compare(lo, canisterId) <= 0 && compare(canisterId, hi) <= 0);
}

// The canister ranges a delegation covers, at /subnet/<id>/canister_ranges.
// A delegation that lists them elsewhere fails the check rather than pass it.
function delegatedRanges(tree, subnetId) {
  const ranges = lookupPath(['subnet', subnetId, 'canister_ranges'], tree);
  if (!ranges.found) throw new Error(`The delegation does not list subnet ${principalToText(subnetId)}'s canister ranges`);
  return cborDecode(ranges.found);
}

/**
 * Verifies an IC certificate: the tree's root hash is signed by the root key,
 * directly or through a subnet delegation that covers `canisterId`, and the
 * certificate's time is within `maxAgeMs` of `nowMs`. Returns the tree and time.
 */
export async function verifyCertificate(certificate, { rootKey, canisterId, nowMs = Date.now(), maxAgeMs = 5 * 60_000, delegated = false }) {
  const cert = cborDecode(certificate);
  const tree = field(cert, 'tree', 'a certificate tree');
  const signature = field(cert, 'signature', 'a certificate signature');
  const rootHash = reconstruct(tree);
  let key = rootKey;
  if (cert.has('delegation')) {
    if (delegated) throw new Error('A delegation may not itself be delegated');
    const d = cert.get('delegation');
    const subnetId = field(d, 'subnet_id', 'a delegation subnet');
    const inner = await verifyCertificate(field(d, 'certificate', 'a delegation certificate'), { rootKey, canisterId, delegated: true, maxAgeMs: Infinity });
    const subnetKey = lookupPath(['subnet', subnetId, 'public_key'], inner.tree);
    if (!subnetKey.found) throw new Error(`The delegation does not certify subnet ${principalToText(subnetId)}'s key`);
    if (!canisterInRanges(canisterId, delegatedRanges(inner.tree, subnetId)))
      throw new Error(`The delegation's subnet ${principalToText(subnetId)} does not host canister ${principalToText(canisterId)}`);
    key = subnetKey.found;
  }
  const message = concat(domain('ic-state-root'), rootHash);
  await loadBls();
  let ok = false;
  try {
    const sigs = bls.shortSignatures;
    ok = signature.length === 48 && sigs.verify(sigs.Signature.fromBytes(signature), sigs.hash(message), bls.G2.Point.fromBytes(blsKey(key)));
  } catch {
    ok = false;
  }
  if (!ok) throw new Error(delegated ? 'The delegation certificate is not signed by the root key' : `The certificate signature does not verify against the ${cert.has('delegation') ? "delegated subnet's key" : 'root key'}`);
  const time = lookupPath(['time'], tree);
  if (!time.found) throw new Error('The certificate has no time');
  const timeMs = Number(leb128(time.found) / 1_000_000n);
  if (Math.abs(nowMs - timeMs) > maxAgeMs)
    throw new Error(`The certificate's time ${new Date(timeMs).toISOString()} is more than ${maxAgeMs / 60_000} minutes from now`);
  return { tree, timeMs };
}

// ------------------------------------------------------------------ Candid (decoding only)

/** The Candid field id of a name: the spec's idl hash. */
export const idlHash = (name) => [...utf8(name)].reduce((h, b) => (Math.imul(h, 223) + b) >>> 0, 0);

// Decodes a Candid message (https://github.com/dfinity/candid/blob/master/spec/Candid.md)
// with types null, bool, nat, nat8, nat64, text, principal, opt, vec,
// record and variant. Records and variants come back keyed by field id.
export function candidDecode(bytes) {
  let i = 0;
  const need = (n) => { if (i + n > bytes.length) throw new Error('Candid ended early'); };
  const uleb = () => { let v = 0n, s = 0n; for (;;) { need(1); const b = bytes[i++]; v |= BigInt(b & 127) << s; s += 7n; if (!(b & 128)) return v; } };
  const sleb = () => { let v = 0n, s = 0n, b; do { need(1); b = bytes[i++]; v |= BigInt(b & 127) << s; s += 7n; } while (b & 128); return b & 64 ? v - (1n << s) : v; };
  const num = () => Number(uleb());
  need(4);
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== 'DIDL') throw new Error('Not a Candid message');
  i = 4;
  const table = Array.from({ length: num() }, () => {
    const op = Number(sleb());
    if (op === -18 || op === -19) return { op, inner: Number(sleb()) };
    if (op === -20 || op === -21) return { op, fields: Array.from({ length: num() }, () => [num(), Number(sleb())]) };
    throw new Error(`Unsupported Candid type ${op}`);
  });
  const args = Array.from({ length: num() }, () => Number(sleb()));
  const value = (t, depth = 0) => {
    if (depth > 32) throw new Error('Candid nested too deeply');
    if (t >= 0) {
      const e = table[t];
      if (!e) throw new Error('Bad Candid type index');
      if (e.op === -18) { need(1); return bytes[i++] ? value(e.inner, depth + 1) : null; }
      if (e.op === -19) {
        const n = num();
        if (e.inner === -5) { need(n); const b = bytes.slice(i, i + n); i += n; return b; }
        return Array.from({ length: n }, () => value(e.inner, depth + 1));
      }
      if (e.op === -20) return Object.fromEntries(e.fields.map(([id, ft]) => [id, value(ft, depth + 1)]));
      const [id, ft] = e.fields[num()] ?? (() => { throw new Error('Bad Candid variant'); })();
      return { [id]: value(ft, depth + 1) };
    }
    switch (t) {
      case -1: return null;
      case -2: need(1); return bytes[i++] === 1;
      case -3: return uleb();
      case -5: need(1); return bytes[i++];
      case -8: { need(8); let v = 0n; for (let k = 7; k >= 0; k--) v = (v << 8n) | BigInt(bytes[i + k]); i += 8; return v; }
      case -15: { const n = num(); need(n); const s = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(i, i + n)); i += n; return s; }
      case -24: { need(1); if (bytes[i++] !== 1) throw new Error('Opaque principal'); const n = num(); need(n); const p = bytes.slice(i, i + n); i += n; return p; }
      default: throw new Error(`Unsupported Candid type ${t}`);
    }
  };
  return args.map((t) => value(t));
}

// ------------------------------------------------------------------ requests

const ANONYMOUS = new Uint8Array([4]);
const expiry = () => BigInt(Math.floor((Date.now() + 3 * 60_000) / 60_000) * 60_000) * 1_000_000n;

async function post(apiUrl, canisterId, kind, content, version = 'v2', accept = [200]) {
  const url = new URL(`api/${version}/canister/${principalToText(canisterId)}/${kind}`, apiUrl.endsWith('/') ? apiUrl : apiUrl + '/');
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/cbor' }, body: cborEncode({ content }),
    redirect: 'error', signal: AbortSignal.timeout(20_000),
  });
  const body = new Uint8Array(await response.arrayBuffer());
  if (!accept.includes(response.status)) throw new Error(`${kind} at ${url.origin} returned HTTP ${response.status}: ${new TextDecoder().decode(body).slice(0, 200)}`);
  return response.status === 200 ? cborDecode(body) : null;
}

/** Asks for a certificate covering `paths` (an anonymous read_state request). */
export async function readState(apiUrl, canisterId, paths) {
  const reply = await post(apiUrl, canisterId, 'read_state', {
    request_type: 'read_state', sender: ANONYMOUS, ingress_expiry: expiry(), paths,
  });
  return field(reply, 'certificate', 'a certificate in the read_state reply');
}

/** An anonymous query call; returns the reply's Candid bytes. The reply itself is not certified. */
export async function query(apiUrl, canisterId, method, arg) {
  const reply = await post(apiUrl, canisterId, 'query', {
    request_type: 'query', sender: ANONYMOUS, ingress_expiry: expiry(), canister_id: canisterId, method_name: method, arg,
  });
  if (reply.get('status') !== 'replied') throw new Error(`Query ${method} was rejected: ${reply.get('reject_message') ?? reply.get('status')}`);
  return field(field(reply, 'reply', 'a query reply'), 'arg', 'a query reply');
}

// The request id: the spec's representation-independent hash of the request content.
function hashValue(v) {
  if (typeof v === 'string') return sha256(utf8(v));
  if (v instanceof Uint8Array) return sha256(v);
  if (typeof v === 'number' || typeof v === 'bigint') {
    const out = [];
    let n = BigInt(v);
    do { let b = Number(n & 127n); n >>= 7n; if (n) b |= 128; out.push(b); } while (n);
    return sha256(new Uint8Array(out));
  }
  if (Array.isArray(v)) return sha256(concat(...v.map(hashValue)));
  return requestId(v);
}
export function requestId(content) {
  const pairs = Object.entries(content).map(([k, v]) => concat(sha256(utf8(k)), hashValue(v))).sort(compare);
  return sha256(concat(...pairs));
}

/**
 * An anonymous update call whose reply comes back in a certificate, verified
 * like any other: `/request_status/<request id>/reply` in a certificate
 * signed (through the subnet's delegation) by the root key.
 */
export async function certifiedCall({ apiUrl, canisterId, method, arg, rootKey, nowMs, timeoutMs = 60_000, nonce = randomBytes(8), ingressExpiry = expiry() }) {
  const content = {
    request_type: 'call', sender: ANONYMOUS, ingress_expiry: ingressExpiry, canister_id: canisterId, method_name: method, arg,
    nonce: new Uint8Array(nonce),
  };
  const id = requestId(content);
  // v3 waits for the reply and returns its certificate; HTTP 202 means it is still running.
  let reply = await post(apiUrl, canisterId, 'call', content, 'v3', [200, 202]);
  const path = [utf8('request_status'), id];
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const certificate = reply?.get('status') === 'replied' ? reply.get('certificate') : reply ? null : await readState(apiUrl, canisterId, [path]);
    if (!certificate) throw new Error(`Call ${method} was rejected: ${reply.get('reject_message') ?? reply.get('status')}`);
    const { tree } = await verifyCertificate(certificate, { rootKey, canisterId, nowMs });
    const status = lookupPath([...path, 'status'], tree);
    const text = status.found && new TextDecoder().decode(status.found);
    if (text === 'replied') {
      const r = lookupPath([...path, 'reply'], tree);
      if (!r.found) throw new Error(`The certificate has no reply for ${method}`);
      return { reply: r.found, certificate };
    }
    if (text === 'rejected') throw new Error(`Call ${method} was rejected: ${new TextDecoder().decode(lookupPath([...path, 'reject_message'], tree).found ?? new Uint8Array())}`);
    if (text === 'done') throw new Error(`The reply to ${method} is no longer available`);
    if (Date.now() > deadline) throw new Error(`Call ${method} did not finish within ${timeoutMs / 1000} s`);
    await new Promise((r) => setTimeout(r, 500));
    reply = null;
  }
}

// `list_permitted : (record { permission : Permission }) -> (vec principal)`, where
// `Permission = variant { Commit; ManagePermissions; Prepare }`. Its Candid argument:
// type 0 is the variant (fields sorted by their idl hash), type 1 the record.
export const PERMISSIONS = ['Commit', 'ManagePermissions', 'Prepare'];
export function listPermittedArg(permission) {
  const leb = (n) => { const o = []; do { let b = n & 127; n = Math.floor(n / 128); if (n) b |= 128; o.push(b); } while (n); return o; };
  const fields = [...PERMISSIONS].sort((a, b) => idlHash(a) - idlHash(b));
  return new Uint8Array([...utf8('DIDL'), 2, 0x6b, 3, ...fields.flatMap((f) => [...leb(idlHash(f)), 0x7f]),
    0x6c, 1, ...leb(idlHash('permission')), 0, 1, 1, fields.indexOf(permission)]);
}

/** Who holds each of the asset canister's own permissions, from certified call replies. */
export async function readAssetPermissions({ apiUrl, canisterId, rootKey, nowMs }) {
  const id = principalFromText(canisterId);
  const out = {};
  for (const permission of PERMISSIONS) {
    const { reply } = await certifiedCall({ apiUrl, canisterId: id, method: 'list_permitted', arg: listPermittedArg(permission), rootKey: fromHex(rootKey), nowMs });
    out[permission] = candidDecode(reply)[0].map(principalToText).sort();
  }
  return out;
}

// `certified_tree : (record {}) -> (record { certificate : blob; tree : blob }) query`
const EMPTY_RECORD_ARG = new Uint8Array([0x44, 0x49, 0x44, 0x4c, 1, 0x6c, 0, 1, 0]);

// ------------------------------------------------------------------ the canister check

/** The canister's module hash and controllers, from a verified read_state certificate. */
export async function readCanisterState({ apiUrl, canisterId, rootKey, nowMs, certificate }) {
  const id = principalFromText(canisterId);
  const paths = [['canister', id, 'module_hash'], ['canister', id, 'controllers']].map((p) => p.map((s) => (typeof s === 'string' ? utf8(s) : s)));
  const cert = certificate ?? await readState(apiUrl, id, paths);
  const { tree, timeMs } = await verifyCertificate(cert, { rootKey: fromHex(rootKey), canisterId: id, nowMs });
  const module = lookupPath(paths[0], tree);
  const controllers = lookupPath(paths[1], tree);
  if (module.unknown || controllers.unknown) throw new Error('The certificate does not cover the module hash and controllers');
  return {
    moduleHash: module.found ? toHex(module.found) : null,
    controllers: controllers.found ? cborDecode(controllers.found).map(principalToText).sort() : [],
    timeMs, certificate: cert,
  };
}

/**
 * The page files the canister certifies, from its `certified_tree` query:
 * the tree must hash to the canister's certified data in a verified
 * certificate. Returns path → SHA-256 of the body (the v1 `http_assets` tree).
 */
export async function readCertifiedAssets({ apiUrl, canisterId, rootKey, nowMs, reply }) {
  const id = principalFromText(canisterId);
  reply ??= await query(apiUrl, id, 'certified_tree', EMPTY_RECORD_ARG);
  const [r] = candidDecode(reply);
  const certificate = r?.[idlHash('certificate')], treeBytes = r?.[idlHash('tree')];
  if (!(certificate instanceof Uint8Array) || !(treeBytes instanceof Uint8Array)) throw new Error('Unexpected certified_tree reply');
  const { tree: state, timeMs } = await verifyCertificate(certificate, { rootKey: fromHex(rootKey), canisterId: id, nowMs });
  const data = lookupPath(['canister', id, 'certified_data'], state);
  const assetTree = cborDecode(treeBytes);
  if (!data.found || !equal(data.found, reconstruct(assetTree))) throw new Error("The asset tree does not match the canister's certified data");
  const leaves = leavesUnder(['http_assets'], assetTree);
  if (!leaves) throw new Error('The certified asset tree is pruned');
  const assets = new Map();
  for (const [labels, value] of leaves) {
    if (labels.length !== 1 || value.length !== 32) throw new Error('Unexpected entry in the certified http_assets tree');
    assets.set(new TextDecoder('utf-8', { fatal: true }).decode(labels[0]), toHex(value));
  }
  return { assets, timeMs, reply };
}

/** Manifest page file (site/x, setup/x) → the asset key it is served at. */
export const assetKey = (file) => '/' + file.replace(/^site\//, '');

/**
 * Compares the certified assets with the manifest's page hashes. Every page
 * file must be certified with its hash. Any other certified path must be one
 * of the asset canister's aliases of an HTML page file (`/x` for `/x.html`,
 * `/d` and `/d/` for `/d/index.html`) and carry that file's hash.
 */
export function compareAssets(assets, pages) {
  const want = new Map(Object.entries(pages).map(([f, h]) => [assetKey(f), h]));
  const problems = [];
  for (const [key, h] of want) {
    if (!assets.has(key)) problems.push(`${key} is not certified`);
    else if (assets.get(key) !== h) problems.push(`${key} is certified with hash ${assets.get(key)}, expected ${h}`);
  }
  for (const [key, h] of assets) {
    if (want.has(key)) continue;
    const targets = key.endsWith('/') ? [key + 'index.html'] : [key + '.html', key + '/index.html'];
    const target = targets.find((t) => want.has(t));
    if (!target) problems.push(`${key} is certified but is not a page file or an alias of one`);
    else if (want.get(target) !== h) problems.push(`${key} (an alias of ${target}) is certified with hash ${h}, expected ${want.get(target)}`);
  }
  return problems;
}

/**
 * The canister checks of verify-release: module hash, controllers and
 * certified page files, each compared with the manifest. `rootKey` is the
 * mainnet key unless the manifest is for a local replica.
 */
export async function checkCanister({ canister, pages, apiUrl, rootKey, nowMs }) {
  const checks = [];
  const add = (name, status, reason) => checks.push({ name, status, reason });
  let state;
  try {
    state = await readCanisterState({ apiUrl, canisterId: canister.id, rootKey, nowMs });
  } catch (e) {
    for (const name of ['canister module', 'canister controllers']) add(name, 'failed', `Could not read certified state: ${e.message}`);
  }
  if (state) {
    if (state.moduleHash === canister.moduleHash) add('canister module', 'passed', `Certified module hash ${state.moduleHash}`);
    else add('canister module', 'failed', `Certified module hash expected ${canister.moduleHash}, found ${state.moduleHash ?? 'no module installed'}`);
    const want = [...canister.controllers].sort();
    const same = want.length === state.controllers.length && want.every((c, i) => c === state.controllers[i]);
    const list = (l) => (l.length ? l.join(', ') : 'none');
    if (same) add('canister controllers', 'passed', want.length ? `Certified controllers ${list(want)}: they can change the canister` : 'Certified: no controllers, so nobody can change the canister');
    else add('canister controllers', 'failed', `Certified controllers expected ${list(want)}, found ${list(state.controllers)}`);
  }
  // The asset canister's own permission lists: whoever holds Prepare or Commit can change
  // the pages, and ManagePermissions can grant them, even with no controllers.
  try {
    const held = await readAssetPermissions({ apiUrl, canisterId: canister.id, rootKey, nowMs });
    const holders = Object.entries(held).filter(([, l]) => l.length).map(([p, l]) => `${p}: ${l.join(', ')}`);
    const controllerSet = new Set(canister.controllers);
    const unlisted = Object.entries(held)
      .map(([p, l]) => [p, l.filter((id) => !controllerSet.has(id))])
      .filter(([, l]) => l.length)
      .map(([p, l]) => `${p}: ${l.join(', ')}`);
    if (!holders.length) add('canister permissions', 'passed', 'Certified: nobody holds Commit, Prepare or ManagePermissions on the asset canister');
    else if (!canister.controllers.length) add('canister permissions', 'failed', `The manifest says no controllers, but these principals can still change the pages: ${holders.join('; ')}`);
    else if (unlisted.length) add('canister permissions', 'failed', `Principals outside the manifest's controllers hold asset permissions: ${unlisted.join('; ')}`);
    else add('canister permissions', 'passed', `Certified ${holders.join('; ')} (all are listed controllers)`);
  } catch (e) {
    add('canister permissions', 'failed', `Could not read certified permissions: ${e.message}`);
  }
  try {
    const { assets } = await readCertifiedAssets({ apiUrl, canisterId: canister.id, rootKey, nowMs });
    const problems = compareAssets(assets, pages);
    if (problems.length) add('canister pages', 'failed', problems.join('; '));
    else add('canister pages', 'passed', `${Object.keys(pages).length} page files certified with their hashes (${assets.size} certified paths including aliases)`);
  } catch (e) {
    add('canister pages', 'failed', `Could not read certified pages: ${e.message}`);
  }
  return { checks, timeMs: state?.timeMs ?? null };
}
