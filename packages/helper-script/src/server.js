// The helper's HTTP API. It has two requests, no others, and no admin
// request:
//
//   POST /open {"setup": "<base64url>"}    ask for a vault to be opened
//   GET  /status/<deposit address>         none, queued, sent, done or parked
//
// Both answer { address, state, reason }. POST /open can also answer "busy",
// with status 503. It listens only on 127.0.0.1. Web pages cannot use it: it
// refuses any request with an Origin header, or with a Host other than its
// own (which stops DNS rebinding), and it sends no CORS headers.

import http from 'node:http';
import { addressBytes } from '../../vault-client/src/index.js';
import { BadRequest } from './helper.js';

const MAX_BODY = 4096;

class Refused extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readSetup(request) {
  if (!/^application\/json(; *charset=utf-8)?$/i.test(request.headers['content-type'] ?? '') || 'content-encoding' in request.headers) {
    throw new Refused(415, 'send application/json');
  }
  if (Number(request.headers['content-length'] ?? 0) > MAX_BODY) throw new Refused(413, 'the request is too large');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Refused(413, 'the request is too large');
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    body = null;
  }
  if (body === null || typeof body !== 'object' || Object.keys(body).some((k) => !['setup', 'deposit_signature'].includes(k)) || typeof body.setup !== 'string') {
    throw new Refused(400, 'send exactly {"setup": "..."}');
  }
  return [body.setup, body.deposit_signature];
}

async function answer(helper, request, port) {
  const hosts = request.rawHeaders.filter((_, i) => i % 2 === 0 && request.rawHeaders[i].toLowerCase() === 'host');
  if (hosts.length !== 1 || ![`127.0.0.1:${port}`, `localhost:${port}`].includes(request.headers.host) || 'origin' in request.headers) {
    throw new Refused(403, 'only local programs can use this, not web pages');
  }
  const only = (method) => {
    if (request.method !== method) throw new Refused(405, `use ${method}`);
  };
  if (request.url === '/open') {
    only('POST');
    return helper.open(...await readSetup(request));
  }
  const address = /^\/status\/([^/?#]+)$/.exec(request.url)?.[1];
  if (!address) throw new Refused(404, 'not found');
  only('GET');
  try {
    addressBytes(address);
  } catch {
    throw new Refused(400, 'not an address');
  }
  return helper.status(address);
}

/** Starts the API on 127.0.0.1 (port 0: any free port). Resolves to the listening server. */
export function serve(helper, port, { bodyMs = 10_000 } = {}) {
  const limits = {
    headersTimeout: Math.min(5_000, bodyMs), requestTimeout: bodyMs, keepAliveTimeout: 1_000, connectionsCheckingInterval: Math.min(1_000, bodyMs), maxHeaderSize: 8192,
  };
  const server = http.createServer(limits, async (request, response) => {
    let status = 200;
    let body;
    try {
      body = await answer(helper, request, server.address().port);
      if (body.state === 'busy') status = 503;
    } catch (e) {
      status = e instanceof Refused ? e.status : e instanceof BadRequest ? 400 : 500;
      body = { error: status === 500 ? 'something went wrong' : e.message };
    }
    if (response.destroyed) return;
    // After an error, part of the request may be unread, so the connection closes.
    response.writeHead(status, {
      'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...(status === 200 ? {} : { connection: 'close' }),
    });
    response.end(JSON.stringify(body));
  });
  server.maxConnections = 64;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}
