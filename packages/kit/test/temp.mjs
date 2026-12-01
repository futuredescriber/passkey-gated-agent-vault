// A fresh folder under the system's temporary directory, removed when the tests end.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-vault-test-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;
export const tempDir = () => {
  const dir = path.join(root, String(++n));
  fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
};
export const mode = (file) => fs.statSync(file).mode & 0o777;
