// Private files: 0600, in 0700 folders, safely on disk before anything relies on them.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_BYTES = 64 * 1024 * 1024;
export const kitHome = () => process.env.AGENT_VAULT_HOME || path.join(os.homedir(), '.config', 'agent-vault', 'devnet');

function syncFolder(dir) {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Makes `dir` (0700) if needed. Throws if others can use it. */
export function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const s = fs.statSync(dir);
  if (!s.isDirectory()) throw new Error(`${dir} is not a folder`);
  if (s.mode & 0o077) throw new Error(`others can open the folder ${dir}: make it private first (its mode must be 0700)`);
  return dir;
}

/** Writes a new file (0600). Never replaces anything, not even a link. */
export function writeNew(file, text) {
  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
  } catch (e) {
    if (e.code === 'EEXIST') throw new Error(`${file} already exists, and is never overwritten`);
    throw new Error(`${file} cannot be written: check that its folder exists and that you can write to it`);
  }
  try {
    if ((fs.fstatSync(fd).mode & 0o777) !== 0o600) throw new Error(`${file} cannot be made private there: choose another disk`);
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } catch (e) {
    fs.rmSync(file, { force: true });
    throw e;
  } finally {
    fs.closeSync(fd);
  }
  syncFolder(path.dirname(file));
}

/** Atomically publish the first complete record. Concurrent callers read the winner. */
export function writeOnce(file, text) {
  const temporary = file + '.' + randomUUID();
  writeNew(temporary, text);
  try {
    fs.linkSync(temporary, file);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  } finally {
    fs.unlinkSync(temporary);
    syncFolder(path.dirname(file));
  }
}

/** Replaces a file in one step: after a crash it holds either the old text or the new. One writer at a time. */
export function writeAtomic(file, text) {
  const temporary = `${file}.tmp`;
  fs.rmSync(temporary, { force: true }); // left by an interrupted write
  writeNew(temporary, text);
  fs.renameSync(temporary, file);
  syncFolder(path.dirname(file));
}

/** Reads a private file. Errors never quote what is in it. */
export function readPrivate(file) {
  let s;
  try {
    s = fs.lstatSync(file);
  } catch {
    throw new Error(`${file} cannot be read`);
  }
  if (s.isSymbolicLink()) throw new Error(`${file} is a link, not a file`);
  if (!s.isFile() || s.size > MAX_BYTES) throw new Error(`${file} is not a file of a reasonable size`);
  if (s.mode & 0o077) throw new Error(`${file} must be readable by only you (mode 0600)`);
  return fs.readFileSync(file, 'utf8');
}

/** Writes the same new file in two folders and reads both back. If anything fails, neither is left behind. */
export function writeBoth(first, second, text) {
  const folder = (file) => {
    try {
      return fs.realpathSync(path.dirname(path.resolve(file)));
    } catch {
      throw new Error(`the folder of ${file} does not exist`);
    }
  };
  if (folder(first) === folder(second)) throw new Error('the second copy must be in another folder');
  const written = [];
  try {
    for (const file of [first, second]) {
      writeNew(file, text);
      written.push(file);
    }
    for (const file of written) if (readPrivate(file) !== text) throw new Error(`${file} could not be read back correctly`);
  } catch (e) {
    for (const file of written) fs.rmSync(file, { force: true });
    throw e;
  }
}
