// The shared first-sender test cases.

import fs from 'node:fs';
import path from 'node:path';

export const VECTORS = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../../../test-vectors/first-sender.json'), 'utf8'));
