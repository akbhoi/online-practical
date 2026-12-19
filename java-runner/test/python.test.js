// Python runs against a real Python 3 and bubblewrap. They need /usr/bin/bwrap,
// /usr/bin/prlimit and /usr/bin/python3 (sudo apt-get install bubblewrap python3),
// and JDK 21, because the server starts its Java compiler too. Run them as a
// user other than root: root is not held to the process limit, so the fork
// bomb test would use up the machine.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { startServer } from '../src/server.js';

const quiet = { log() {}, warn() {}, error() {} };
let root;
let config;
let service;

function request(method, url, body, server = config) {
  return new Promise((resolve, reject) => {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request(
      { socketPath: server.socketPath, method, path: url, headers: { 'content-type': 'application/json' } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      },
    );
    req.on('error', reject);
    req.end(text);
  });
}

async function run(source, inputs, extra = {}) {
  const response = await request('POST', '/python/run', inputs === undefined ? { source, ...extra } : { source, inputs, ...extra });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
}

function processesOf(pattern) {
  try {
    return execFileSync('pgrep', ['-f', pattern], { encoding: 'utf8' }).trim();
  } catch (error) {
    if (error.status === 1) return '';
    throw error;
  }
}

function settings(name) {
  const work = path.join(root, name);
  execFileSync('mkdir', ['-p', work]);
  return {
    JAVA_RUNNER_WORK_DIR: work,
    JAVA_RUNNER_SOCKET: path.join(root, `${name}.sock`),
    JAVA_RUN_TIMEOUT_MS: '3000',
    JAVA_RUN_CPU_SECONDS: '2',
    JAVA_MAX_OUTPUT_KB: '8',
    JAVA_CONCURRENT_RUNS: '2',
  };
}

before(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'python-runner-test-'));
  config = loadConfig(settings('work'));
  assert.ok(config.pythonPath, 'No Python 3 found at /usr/bin/python3');
  service = await startServer(config, { log: quiet });
});

after(async () => {
  await service?.close();
  rmSync(root, { recursive: true, force: true });
});

describe('Python programs', () => {
  it('runs a program on each input', async () => {
    const source = 'n = int(input("Enter n: "))\nf = 1\nfor i in range(2, n + 1):\n    f *= i\nprint("Factorial =", f)\n';
    const result = await run(source, ['5\n', '10\n']);
    assert.deepEqual(Object.keys(result), ['runs']);
    assert.deepEqual(result.runs.map((r) => [r.stdout, r.outcome, r.exitCode]), [
      ['Enter n: Factorial = 120\n', 'ok', 0],
      ['Enter n: Factorial = 3628800\n', 'ok', 0],
    ]);
  });

  it('reports a syntax error with the line, as Python does', async () => {
    const result = await run('x = 5\nif x > 3\n    print(x)\n');
    assert.equal(result.runs[0].outcome, 'error');
    assert.equal(result.runs[0].exitCode, 1);
    assert.match(result.runs[0].stderr, /File "\/app\/main\.py", line 2/);
    assert.match(result.runs[0].stderr, /SyntaxError: expected ':'/);
  });

  it('reports exceptions and exit codes', async () => {
    const thrown = await run('print("start")\nprint(10 / 0)\n');
    assert.equal(thrown.runs[0].outcome, 'error');
    assert.equal(thrown.runs[0].stdout, 'start\n');
    assert.match(thrown.runs[0].stderr, /ZeroDivisionError: division by zero\n$/);
    const exited = await run('import sys\nprint("bye")\nsys.exit(3)\n');
    assert.deepEqual([exited.runs[0].exitCode, exited.runs[0].stdout], [3, 'bye\n']);
  });

  it('runs the standard library', async () => {
    const result = await run('import math, random, statistics\nprint(math.sqrt(144), statistics.mean([2, 4, 9]), random.randint(1, 1))\n');
    assert.equal(result.runs[0].stdout, '12.0 5 1\n', result.runs[0].stderr);
  });

  it('skips the inputs after a failed run when asked', async () => {
    const source = 'n = int(input())\nprint(10 // n)\n';
    const stopped = await run(source, ['5', '0', '2'], { stopAfterFailure: true });
    assert.deepEqual(stopped.runs.map((r) => r.outcome), ['ok', 'error', 'skipped']);
    const all = await run(source, ['5', '0', '2']);
    assert.deepEqual(all.runs.map((r) => [r.outcome, r.stdout]), [['ok', '2\n'], ['error', ''], ['ok', '5\n']]);
  });

  it('reads and prints Unicode', async () => {
    const result = await run('name = input()\nprint("नमस्ते", name, "₹100")\n', ['आशीष\n']);
    assert.equal(result.runs[0].stdout, 'नमस्ते आशीष ₹100\n');
  });

  it('explains input() with nothing typed', async () => {
    const result = await run('n = input("Number: ")\n');
    assert.equal(result.runs[0].outcome, 'error');
    assert.match(result.runs[0].stderr, /EOFError: EOF when reading a line\n$/);
  });
});

describe('Python limits', () => {
  it('stops an endless loop at the wall-clock limit and keeps what it printed', async () => {
    const result = await run('import time\nprint("waiting")\nwhile True:\n    time.sleep(0.01)\n');
    assert.equal(result.runs[0].outcome, 'timeout');
    assert.equal(result.runs[0].exitCode, null);
    assert.equal(result.runs[0].stdout, 'waiting\n');
  });

  it('stops a busy loop at the CPU limit', async () => {
    const result = await run('x = 0\nwhile True:\n    x += 1\n');
    assert.ok(['cpu-limit', 'timeout'].includes(result.runs[0].outcome), result.runs[0].outcome);
  });

  it('stops a program that prints too much', async () => {
    const result = await run('while True:\n    print("spam spam spam")\n');
    assert.equal(result.runs[0].outcome, 'output-limit');
    assert.equal(Buffer.byteLength(result.runs[0].stdout), 8 * 1024);
  });

  it('limits memory and recursion', async () => {
    const memory = await run('blocks = []\nwhile True:\n    blocks.append(bytearray(50 * 1024 * 1024))\n');
    assert.equal(memory.runs[0].outcome, 'memory-limit', memory.runs[0].stderr);
    const recursion = await run('def f(n):\n    return f(n + 1) + 1\nf(0)\n');
    assert.equal(recursion.runs[0].outcome, 'stack-overflow');
    assert.match(recursion.runs[0].stderr, /RecursionError/);
  });

  it('survives a fork bomb', async () => {
    const result = await run('import os\nwhile True:\n    os.fork()\n');
    assert.notEqual(result.runs[0].outcome, 'ok');
    const next = await run('print("fine")');
    assert.equal(next.runs[0].stdout, 'fine\n');
  });
});

describe('Python sandbox', () => {
  it('has no network', async () => {
    const result = await run(`import socket
try:
    socket.create_connection(("1.1.1.1", 80), timeout=2)
    print("connected")
except OSError:
    print("blocked")
try:
    socket.gethostbyname("example.com")
    print("resolved")
except OSError:
    print("no dns")
`);
    assert.equal(result.runs[0].stdout, 'blocked\nno dns\n', result.runs[0].stderr);
  });

  it('cannot see the system, the work folder or MySQL', async () => {
    const paths = ['/etc/passwd', '/etc/mysql-console', '/var/run/mysqld/mysqld.sock', '/home', '/root',
      '/var/lib', config.workDir, root];
    const result = await run(`import os\nfor p in ${JSON.stringify(paths)}:\n    print(os.path.exists(p))\n`);
    assert.equal(result.runs[0].stdout, 'False\n'.repeat(paths.length), result.runs[0].stderr);
  });

  it('cannot change its own program or the system, but can use /tmp', async () => {
    const result = await run(`for p in ["/app/main.py", "/usr/evil", "/etc/evil"]:
    try:
        open(p, "w").write("x")
        print("wrote", p)
    except OSError:
        print("refused")
with open("/tmp/notes.txt", "w") as f:
    f.write("scratch is fine")
print(open("/tmp/notes.txt").read())
`);
    assert.equal(result.runs[0].stdout, 'refused\nrefused\nrefused\nscratch is fine\n', result.runs[0].stderr);
  });

  it('sees only its own processes, and leaves none behind', async () => {
    const marker = `pymarker${Date.now()}`;
    const result = await run(`import os, subprocess, time
print("few" if len([p for p in os.listdir("/proc") if p.isdigit()]) < 10 else "many")
subprocess.Popen(["/usr/bin/sleep", "302"])
subprocess.Popen(["/usr/bin/sh", "-c", "exec -a ${marker} /usr/bin/sleep 303"])
while True:
    time.sleep(0.05)
`);
    assert.equal(result.runs[0].stdout, 'few\n', result.runs[0].stderr);
    assert.equal(result.runs[0].outcome, 'timeout');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(processesOf(marker), '');
    assert.equal(processesOf('sleep 302'), '');
  });

  it('does not pass the environment in', async () => {
    process.env.RUNNER_TEST_SECRET = 'do-not-leak';
    const result = await run('import os\nprint(os.environ.get("RUNNER_TEST_SECRET"))\n');
    delete process.env.RUNNER_TEST_SECRET;
    assert.equal(result.runs[0].stdout, 'None\n');
  });
});

describe('Python HTTP', () => {
  it('rejects bad requests', async () => {
    assert.equal((await request('POST', '/python/run', '{not json')).status, 400);
    assert.equal((await request('POST', '/python/run', { source: ' ' })).status, 400);
  });

  it('refuses Python runs when the server has no Python', async () => {
    const noPython = { ...loadConfig(settings('nopython')), pythonPath: null };
    const other = await startServer(noPython, { log: quiet });
    try {
      const response = await request('POST', '/python/run', { source: 'print(1)' }, noPython);
      assert.deepEqual(response, { status: 501, body: { error: 'Python is not installed on this server' } });
    } finally {
      await other.close();
    }
  });
});
