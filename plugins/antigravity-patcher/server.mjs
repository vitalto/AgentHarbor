import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createPatcherApp } from './patcher-app.mjs';

const MAX_BODY_BYTES = 64 * 1024;

const dataDir = process.env.AH_PATCHER_DATA_DIR
  || path.join(os.homedir(), '.agentharbor', 'plugin-data', 'antigravity-patcher');

const app = createPatcherApp({ dataDir });

async function readJsonBody(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > MAX_BODY_BYTES) throw new Error('Request body is too large');
  }
  return body ? JSON.parse(body) : undefined;
}

const server = http.createServer(async (request, response) => {
  let payload;
  try {
    const url = new URL(request.url, 'http://plugin');
    const result = await app.handle({
      method: request.method ?? 'GET',
      path: url.pathname,
      body: request.method === 'GET' ? undefined : await readJsonBody(request),
    });
    payload = result.payload;
  } catch (error) {
    payload = { error: error?.message ?? String(error) };
  }
  response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
});

server.listen(0, '127.0.0.1', () => {
  console.log(JSON.stringify({ ready: true, port: server.address().port }));
});
