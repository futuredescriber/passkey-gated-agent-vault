// Serves the checkout's pages as a hosted origin would (site/ at /, setup/
// at /setup/) on a free local port, and prints the port. A separate process,
// so that the test's synchronous tool calls do not block it. Stops when its
// parent closes standard input.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const app = path.resolve(import.meta.dirname, '../../../../apps/approval-page');
const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  const rel = pathname === '/' ? 'site/index.html'
    : pathname === '/setup/' ? 'setup/index.html'
    : pathname.startsWith('/setup/') ? `setup/${pathname.slice(7)}` : `site${pathname}`;
  const file = path.join(app, rel);
  if (!file.startsWith(app + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200);
  res.end(fs.readFileSync(file));
});
server.listen(0, () => console.log(server.address().port));
process.stdin.on('end', () => process.exit(0));
process.stdin.resume();
