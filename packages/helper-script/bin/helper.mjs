#!/usr/bin/env node
// Runs the helper: helper.mjs --config FILE (see README.md). Required settings
// must be in the file. Nothing is filled in, and no key is ever made or
// printed.

import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { readKeyFile } from '../../kit/src/keys.js';
import { DEVNET, checkUrl, createRpc, isCount, requireTestNetwork } from '../../kit/src/rpc.js';
import { readPrivate, writeNew } from '../../kit/src/store.js';
import { Helper } from '../src/helper.js';
import { serve } from '../src/server.js';

const SETTINGS = {
  port: (v) => isCount(v) && v <= 65_535,
  rpc: (v) => Array.isArray(v) && v.length > 0 && v.every((u) => typeof u === 'string') && new Set(v.map((u) => checkUrl(u).href)).size === v.length,
  programId: (v) => typeof v === 'string',
  network: (v) => typeof v === 'string',
  cyclesRecipient: (v) => typeof v === 'string',
  historyFrom: isCount,
  keyFile: (v) => typeof v === 'string',
  stateFile: (v) => typeof v === 'string',
};

function readConfig(file) {
  let config;
  const text = readPrivate(file);
  try {
    config = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON`); // never quoted: an RPC URL can hold a key
  }
  for (const [name, ok] of Object.entries(SETTINGS)) {
    if (name === 'historyFrom' && config?.[name] === undefined) continue;
    if (config?.[name] === undefined) throw new Error(`${name} is missing from ${file}`);
    if (!ok(config[name])) throw new Error(`${name} in ${file} is not valid`);
  }
  for (const name of Object.keys(config)) if (!(name in SETTINGS)) throw new Error(`${file} has an unknown setting`);
  return config;
}

function isRunning(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0); // only checks
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** Makes sure only one helper uses a state file. Uses exclusive creation; replaces a stale lock once, and removes only its own. */
function lock(file) {
  const mine = `${process.pid}\n`;
  const acquire = () => {
    const fd = fs.openSync(file, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, mine);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  };
  try {
    acquire();
  } catch (e) {
    if (e.code !== 'EEXIST') throw new Error(`could not create lock file ${file}: ${e.code ?? 'error'}`);
    let held = NaN;
    try {
      held = Number(fs.readFileSync(file, 'utf8').trim());
    } catch { /* disappeared or unreadable */ }
    if (isRunning(held)) throw new Error(`another helper (pid ${held}) is already using this state file (lock file: ${file})`);
    fs.rmSync(file, { force: true });
    try {
      acquire();
    } catch {
      throw new Error(`another helper is already using this state file (lock file: ${file})`);
    }
  }
  process.on('exit', () => {
    try {
      if (fs.readFileSync(file, 'utf8') === mine) fs.rmSync(file, { force: true });
    } catch { /* already gone */ }
  });
}

try {
  const { values } = parseArgs({ options: { config: { type: 'string' } } });
  if (!values.config) throw new Error('usage: helper.mjs --config FILE');
  const { port, rpc, keyFile, stateFile, ...config } = readConfig(values.config);
  config.network = config.network === 'devnet' ? DEVNET : config.network;
  const kind = requireTestNetwork(config.network, rpc);
  const key = readKeyFile(keyFile);
  lock(`${stateFile}.lock`);
  const helper = new Helper({ ...config, rpcs: rpc.map((url) => createRpc(url)), key, stateFile, log: (line) => console.log(line) });
  const server = await serve(helper, port);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
  helper.start();
  console.log(`helper ${key.address} for program ${config.programId} on ${kind}, cycles recipient ${config.cyclesRecipient}, with ${rpc.length} RPC source(s)`);
  console.log(`listening on 127.0.0.1:${server.address().port}`);
} catch (e) {
  console.error(`Error: ${e.message}`);
  process.exit(1);
}
