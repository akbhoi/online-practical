// HTTP over a Unix socket. Only the gateway can reach it: the socket is in a
// folder that only the runner's user and the gateway's group can open.
//
//   POST /run          { "source": "...", "inputs": ["5\n", ...] }  (Java)
//   POST /python/run   the same, for a Python program
//   GET  /health  { "ok": true }

import { chmod, rm } from 'node:fs/promises';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { Compiler } from './compiler.js';
import { loadConfig } from './config.js';
import { BusyError, RequestError, Runner, UnavailableError } from './runner.js';

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new RequestError('The request is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new RequestError('The request is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

export function createHandler(runner, { log = console } = {}) {
  return async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/health') {
        send(res, 200, { ok: true });
      } else if (req.method === 'POST' && (req.url === '/run' || req.url === '/python/run')) {
        if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) {
          throw new RequestError('The request must be JSON');
        }
        const body = await readJson(req);
        send(res, 200, req.url === '/run' ? await runner.run(body) : await runner.runPython(body));
      } else {
        send(res, 404, { error: 'Not found' });
      }
    } catch (error) {
      if (error instanceof RequestError) {
        send(res, 400, { error: error.message });
      } else if (error instanceof BusyError) {
        send(res, 503, { error: 'The runner is busy. Try again in a few seconds.' });
      } else if (error instanceof UnavailableError) {
        send(res, 501, { error: error.message });
      } else {
        log.error('Run failed:', error);
        if (!res.headersSent) send(res, 500, { error: 'The Java runner failed' });
      }
    }
  };
}

export async function startServer(config, { log = console } = {}) {
  const compiler = new Compiler(config, { log });
  const runner = new Runner(config, compiler);
  await runner.cleanWorkDir();
  await compiler.warmUp();
  await rm(config.socketPath, { force: true });
  const server = http.createServer(createHandler(runner, { log }));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.socketPath, resolve);
  });
  await chmod(config.socketPath, config.socketMode);
  return {
    server,
    runner,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await compiler.close();
    },
  };
}

async function main() {
  const config = loadConfig();
  const service = await startServer(config);
  console.log(`Java runner listening on ${config.socketPath}`);
  console.log(config.pythonPath ? `Python programs run with ${config.pythonPath}` : 'No Python found: Python runs are refused');
  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`Received ${signal}, shutting down`);
    try {
      await service.close();
      process.exit(0);
    } catch (error) {
      console.error('Error during shutdown', error);
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error('Java runner failed to start:', error.message);
    process.exit(1);
  });
}
