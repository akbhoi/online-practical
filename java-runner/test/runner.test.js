// Tests against a real JDK and bubblewrap. They need /usr/bin/bwrap,
// /usr/bin/prlimit and JDK 21 (sudo apt-get install bubblewrap openjdk-21-jdk-headless).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { BusyError, RequestError, Semaphore, validateRequest } from '../src/runner.js';
import { startServer } from '../src/server.js';

const quiet = { log() {}, warn() {}, error() {} };
let root;
let config;
let service;

function request(method, url, body, contentType = 'application/json') {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request(
      { socketPath: config.socketPath, method, path: url, headers: { 'content-type': contentType } },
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
  const response = await request('POST', '/run', inputs === undefined ? { source, ...extra } : { source, inputs, ...extra });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
}

// Wraps statements in a class with main.
function program(body, imports = '') {
  return `${imports}\npublic class Prog {\n  public static void main(String[] args) throws Exception {\n${body}\n  }\n}\n`;
}

function processesOf(pattern) {
  try {
    return execFileSync('pgrep', ['-f', pattern], { encoding: 'utf8' }).trim();
  } catch (error) {
    if (error.status === 1) return '';
    throw error;
  }
}

before(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'java-runner-test-'));
  const work = path.join(root, 'work');
  execFileSync('mkdir', ['-p', work]);
  config = loadConfig({
    JAVA_RUNNER_WORK_DIR: work,
    JAVA_RUNNER_SOCKET: path.join(root, 'runner.sock'),
    JAVA_RUN_TIMEOUT_MS: '3000',
    JAVA_RUN_CPU_SECONDS: '2',
    JAVA_MAX_OUTPUT_KB: '8',
    JAVA_CONCURRENT_RUNS: '2',
  });
  service = await startServer(config, { log: quiet });
});

after(async () => {
  await service?.close();
  rmSync(root, { recursive: true, force: true });
});

describe('validateRequest', () => {
  const limits = { maxSourceBytes: 100, maxInputBytes: 10, maxInputs: 2 };
  it('defaults to one empty input', () => {
    assert.deepEqual(validateRequest({ source: 'x' }, limits), { source: 'x', inputs: [''], stopAfterFailure: false });
    assert.equal(validateRequest({ source: 'x', stopAfterFailure: true }, limits).stopAfterFailure, true);
  });
  it('rejects bad shapes and sizes', () => {
    for (const body of [null, [], { source: '' }, { source: 5 }, { source: 'x'.repeat(101) },
      { source: 'x', inputs: [] }, { source: 'x', inputs: ['a', 'b', 'c'] }, { source: 'x', inputs: [1] },
      { source: 'x', inputs: ['x'.repeat(11)] }, { source: 'x', inputs: 'a' }, { source: 'x', stopAfterFailure: 'yes' }]) {
      assert.throws(() => validateRequest(body, limits), RequestError, JSON.stringify(body));
    }
  });
});

describe('Semaphore', () => {
  it('queues, then refuses when the queue is full or the wait is too long', async () => {
    const slots = new Semaphore(1, { maxQueued: 1, waitMs: 50 });
    await slots.acquire();
    const waiting = slots.acquire();
    await assert.rejects(slots.acquire(), BusyError);
    await assert.rejects(waiting, BusyError);
    slots.release();
    await slots.acquire();
  });
});

describe('compiling', () => {
  it('runs a program on each input', async () => {
    const source = `import java.util.Scanner;
public class Factorial {
  public static void main(String[] args) {
    Scanner in = new Scanner(System.in);
    System.out.print("Enter n: ");
    int n = in.nextInt();
    long f = 1;
    for (int i = 2; i <= n; i++) f *= i;
    System.out.println("Factorial = " + f);
  }
}`;
    const result = await run(source, ['5\n', '10\n']);
    assert.equal(result.compile.ok, true);
    assert.equal(result.compile.mainClass, 'Factorial');
    assert.deepEqual(result.runs.map((r) => [r.stdout, r.outcome, r.exitCode]), [
      ['Enter n: Factorial = 120\n', 'ok', 0],
      ['Enter n: Factorial = 3628800\n', 'ok', 0],
    ]);
  });

  it('accepts any class name, public or not, and helper classes', async () => {
    const result = await run('class Helper { static int twice(int x) { return 2 * x; } }\n'
      + 'class Marks { public static void main(String[] a) { System.out.println(Helper.twice(21)); } }');
    assert.equal(result.compile.mainClass, 'Marks');
    assert.equal(result.runs[0].stdout, '42\n');
  });

  it('prefers the public class when several have main', async () => {
    const result = await run('class A { public static void main(String[] a) { System.out.println("A"); } }\n'
      + 'public class B { public static void main(String... a) { System.out.println("B"); } }');
    assert.equal(result.runs[0].stdout, 'B\n');
  });

  it('asks which class to run when several have main and none is public', async () => {
    const result = await run('class A { public static void main(String[] a) {} }\nclass B { public static void main(String[] a) {} }');
    assert.equal(result.compile.ok, false);
    assert.match(result.compile.errors, /More than one class has a main method \(A, B\)/);
  });

  it('reports a main method written without parameter types as a compile error', async () => {
    const result = await run('public class A { public static void main(args) { } }');
    assert.equal(result.compile.ok, false);
    assert.match(result.compile.errors, /^A\.java:1: error: <identifier> expected\n/);
  });

  it('explains a missing main method', async () => {
    const result = await run('public class Area { static double area(double r) { return Math.PI * r * r; } }');
    assert.equal(result.compile.ok, false);
    assert.match(result.compile.errors, /No main method found/);
  });

  it('reports compile errors like javac, with the line and a caret', async () => {
    const result = await run('public class Bad {\n  public static void main(String[] a) {\n    int x = "s"\n  }\n}');
    assert.equal(result.compile.ok, false);
    assert.equal(result.compile.errors, "Bad.java:3: error: ';' expected\n    int x = \"s\"\n               ^\n1 error\n");
    const typeError = await run('public class Bad {\n  public static void main(String[] a) {\n    int x = "s";\n  }\n}');
    assert.match(typeError.compile.errors, /^Bad\.java:3: error: incompatible types: String cannot be converted to int\n/);
  });

  it('recovers when the compiler dies', async () => {
    const compiler = service.runner.compiler;
    await compiler.warmUp();
    process.kill(-compiler.process.pid, 'SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 200));
    const result = await run(program('System.out.println("back");'));
    assert.equal(result.runs[0].stdout, 'back\n');
  });
});

describe('running', () => {
  it('reports exceptions and exit codes', async () => {
    const thrown = await run(program('int[] a = new int[2]; System.out.println(a[5]);'));
    assert.equal(thrown.runs[0].outcome, 'error');
    assert.match(thrown.runs[0].stderr, /ArrayIndexOutOfBoundsException/);
    const exited = await run(program('System.out.println("bye"); System.exit(3);'));
    assert.equal(exited.runs[0].exitCode, 3);
    assert.equal(exited.runs[0].stdout, 'bye\n');
  });

  it('skips the inputs after a failed run when asked', async () => {
    const source = program('int n = new java.util.Scanner(System.in).nextInt(); System.out.println(10 / n);');
    const stopped = await run(source, ['5', '0', '2'], { stopAfterFailure: true });
    assert.deepEqual(stopped.runs.map((r) => r.outcome), ['ok', 'error', 'skipped']);
    assert.deepEqual(stopped.runs[2], { stdout: '', stderr: '', exitCode: null, outcome: 'skipped', timeMs: 0 });
    const all = await run(source, ['5', '0', '2']);
    assert.deepEqual(all.runs.map((r) => [r.outcome, r.stdout]), [['ok', '2\n'], ['error', ''], ['ok', '5\n']]);
  });

  it('keeps Unicode output intact', async () => {
    const result = await run(program('System.out.println("नमस्ते ₹100");'));
    assert.equal(result.runs[0].stdout, 'नमस्ते ₹100\n');
  });

  it('stops an endless loop at the wall-clock limit', async () => {
    const result = await run(program('while (true) { Thread.sleep(10); }'));
    assert.equal(result.runs[0].outcome, 'timeout');
    assert.equal(result.runs[0].exitCode, null);
  });

  it('stops a busy loop at the CPU limit', async () => {
    const result = await run(program('long x = 0; while (true) { x++; }'));
    assert.ok(['cpu-limit', 'timeout'].includes(result.runs[0].outcome), result.runs[0].outcome);
  });

  it('stops a program that prints too much', async () => {
    const result = await run(program('while (true) System.out.println("spam spam spam");'));
    assert.equal(result.runs[0].outcome, 'output-limit');
    assert.equal(Buffer.byteLength(result.runs[0].stdout), 8 * 1024);
  });

  it('limits memory and recursion', async () => {
    const memory = await run(program('java.util.List<long[]> l = new java.util.ArrayList<>(); while (true) l.add(new long[1 << 20]);'));
    assert.equal(memory.runs[0].outcome, 'memory-limit');
    const recursion = await run('public class R { static int f(int n) { return f(n + 1) + 1; } '
      + 'public static void main(String[] a) { f(0); } }');
    assert.equal(recursion.runs[0].outcome, 'stack-overflow');
  });

  it('survives a thread bomb', async () => {
    const result = await run(program(
      'while (true) { Thread t = new Thread(() -> { try { Thread.sleep(60000); } catch (InterruptedException e) {} }); t.setDaemon(true); t.start(); }'));
    assert.notEqual(result.runs[0].outcome, 'ok');
    const next = await run(program('System.out.println("fine");'));
    assert.equal(next.runs[0].stdout, 'fine\n');
  });
});

describe('sandbox', () => {
  it('has no network', async () => {
    const result = await run(program(`
      try { new java.net.Socket("1.1.1.1", 80); System.out.println("connected"); }
      catch (java.io.IOException e) { System.out.println("blocked"); }
      try { java.net.InetAddress.getByName("example.com"); System.out.println("resolved"); }
      catch (java.io.IOException e) { System.out.println("no dns"); }`));
    assert.equal(result.runs[0].stdout, 'blocked\nno dns\n');
  });

  it('cannot see the system, the work folder or MySQL', async () => {
    const paths = ['/etc/passwd', '/etc/mysql-console', '/var/run/mysqld/mysqld.sock', '/home', '/root',
      '/var/lib', config.workDir, root];
    const checks = paths.map((p) => `System.out.println(java.nio.file.Files.exists(java.nio.file.Path.of(${JSON.stringify(p)})));`);
    const result = await run(program(checks.join('\n')));
    assert.equal(result.runs[0].stdout, 'false\n'.repeat(paths.length), result.runs[0].stderr);
  });

  it('cannot change its own classes or the system', async () => {
    const result = await run(program(`
      for (String p : new String[] {"/app/Prog.class", "/usr/evil", "/etc/evil"}) {
        try { java.nio.file.Files.writeString(java.nio.file.Path.of(p), "x"); System.out.println("wrote " + p); }
        catch (Exception e) { System.out.println("refused"); }
      }
      java.nio.file.Files.writeString(java.nio.file.Path.of("/tmp/notes.txt"), "scratch is fine");
      System.out.println(java.nio.file.Files.readString(java.nio.file.Path.of("/tmp/notes.txt")));`));
    assert.equal(result.runs[0].stdout, 'refused\nrefused\nrefused\nscratch is fine\n', result.runs[0].stderr);
  });

  it('sees only its own processes, and leaves none behind', async () => {
    const marker = `marker${Date.now()}`;
    const result = await run(program(`
      long count = ProcessHandle.allProcesses().count();
      System.out.println(count < 10 ? "few" : "many: " + count);
      new ProcessBuilder("/usr/bin/sleep", "300").start();
      new ProcessBuilder("/usr/bin/sh", "-c", "exec -a ${marker} /usr/bin/sleep 301").start();
      while (true) Thread.sleep(50);`));
    assert.equal(result.runs[0].stdout, 'few\n');
    assert.equal(result.runs[0].outcome, 'timeout');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(processesOf(marker), '');
    assert.equal(processesOf('sleep 300'), '');
  });

  it('does not pass the environment in', async () => {
    process.env.RUNNER_TEST_SECRET = 'do-not-leak';
    const result = await run(program('System.out.println(System.getenv("RUNNER_TEST_SECRET"));'));
    delete process.env.RUNNER_TEST_SECRET;
    assert.equal(result.runs[0].stdout, 'null\n');
  });
});

describe('HTTP', () => {
  it('answers health checks and rejects bad requests', async () => {
    assert.deepEqual(await request('GET', '/health'), { status: 200, body: { ok: true } });
    assert.equal((await request('POST', '/run', '{not json')).status, 400);
    assert.equal((await request('POST', '/run', { source: 'x' }, 'text/plain')).status, 400);
    assert.equal((await request('POST', '/run', { source: '' })).status, 400);
    assert.equal((await request('GET', '/nope')).status, 404);
  });

  it('runs requests side by side', async () => {
    const results = await Promise.all([1, 2, 3, 4].map((n) => run(program(`System.out.println(${n} * ${n});`))));
    assert.deepEqual(results.map((r) => r.runs[0].stdout), ['1\n', '4\n', '9\n', '16\n']);
  });
});
