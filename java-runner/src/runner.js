// Compiles a student's Java program once and runs it on each input, each run
// in a fresh sandboxed JVM; runs a Python program on each input, each run in
// a fresh sandboxed interpreter. Runs wait in a queue so the VM is never asked to run
// more JVMs at once than it has room for.

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runSandboxed } from './sandbox.js';

const SANDBOX_CLASSES = '/app';
const JAVA_CLASS_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
// The CPU-time limit sends SIGXCPU, then SIGKILL if the program is still
// running a second later. Nothing else kills a run with SIGKILL except the
// runner itself on a timeout or too much output, which are checked first.
const SIGXCPU = 24;
const SIGKILL = 9;

const SANDBOX_PYTHON_DIR = '/app';
const PYTHON_FILE = 'main.py';

export class RequestError extends Error {}
export class BusyError extends Error {}
// Python runs were asked for, but the VM has no Python interpreter.
export class UnavailableError extends Error {}

export class Semaphore {
  constructor(size, { maxQueued, waitMs }) {
    this.free = size;
    this.maxQueued = maxQueued;
    this.waitMs = waitMs;
    this.waiting = [];
  }

  acquire() {
    if (this.free > 0) {
      this.free--;
      return Promise.resolve();
    }
    if (this.waiting.length >= this.maxQueued) {
      return Promise.reject(new BusyError('Too many programs are waiting to run'));
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, timer: null };
      entry.timer = setTimeout(() => {
        const index = this.waiting.indexOf(entry);
        if (index !== -1) this.waiting.splice(index, 1);
        reject(new BusyError('Waited too long for a free slot'));
      }, this.waitMs);
      this.waiting.push(entry);
    });
  }

  release() {
    const next = this.waiting.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve();
    } else {
      this.free++;
    }
  }
}

// Checks the body of a run request: { source, inputs?, stopAfterFailure? }.
// stopAfterFailure: once a run does not end normally (an exception, a time
// or memory limit), the inputs after it are not run. Checking an answer
// needs only the first failure, and a program stuck in a loop then costs
// one time limit instead of one per input.
export function validateRequest(body, limits) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new RequestError('The request must be a JSON object');
  }
  const { source } = body;
  if (typeof source !== 'string' || source.trim() === '') {
    throw new RequestError('source must be a non-empty string');
  }
  if (Buffer.byteLength(source, 'utf8') > limits.maxSourceBytes) {
    throw new RequestError(`The program is longer than ${limits.maxSourceBytes / 1024} KB`);
  }
  const inputs = body.inputs ?? [''];
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new RequestError('inputs must be a non-empty list of strings');
  }
  if (inputs.length > limits.maxInputs) {
    throw new RequestError(`At most ${limits.maxInputs} inputs can be run at once`);
  }
  for (const input of inputs) {
    if (typeof input !== 'string') throw new RequestError('Every input must be a string');
    if (Buffer.byteLength(input, 'utf8') > limits.maxInputBytes) {
      throw new RequestError(`An input is longer than ${limits.maxInputBytes / 1024} KB`);
    }
  }
  const stopAfterFailure = body.stopAfterFailure ?? false;
  if (typeof stopAfterFailure !== 'boolean') throw new RequestError('stopAfterFailure must be true or false');
  return { source, inputs, stopAfterFailure };
}

function outcomeOf(result) {
  if (result.timedOut) return 'timeout';
  if (/java\.lang\.StackOverflowError/.test(result.stderr)) return 'stack-overflow';
  if (result.outputLimited) return 'output-limit';
  // bubblewrap reports a program ended by a signal as 128 + the signal.
  if (result.exitCode === 128 + SIGXCPU || result.exitCode === 128 + SIGKILL) return 'cpu-limit';
  if (/java\.lang\.OutOfMemoryError|insufficient memory for the Java Runtime/.test(result.stderr)) return 'memory-limit';
  return result.exitCode === 0 ? 'ok' : 'error';
}

// The last line Python prints for an uncaught exception names it, e.g.
// "ZeroDivisionError: division by zero".
function pythonOutcomeOf(result) {
  if (result.timedOut) return 'timeout';
  if (result.outputLimited) return 'output-limit';
  if (result.exitCode === 128 + SIGXCPU || result.exitCode === 128 + SIGKILL) return 'cpu-limit';
  const lastLine = result.stderr.trimEnd().split('\n').pop() ?? '';
  if (/^RecursionError\b/.test(lastLine)) return 'stack-overflow';
  if (/^MemoryError\b/.test(lastLine)) return 'memory-limit';
  return result.exitCode === 0 ? 'ok' : 'error';
}

function compileMessage(compiled, errors) {
  switch (compiled.status) {
    case 'error':
      return errors;
    case 'nomain':
      return 'No main method found. Add one to your class:\n    public static void main(String[] args)\n';
    case 'manymain':
      return `More than one class has a main method (${compiled.classes.join(', ')}). Make the one to run public.\n`;
    case 'failed':
      return compiled.reason === 'timeout'
        ? 'Compiling took too long. Make the program shorter or simpler.\n'
        : 'The compiler could not handle this program. Check it for very deep nesting or very long lines.\n';
    default:
      throw new Error(`Unknown compile status ${compiled.status}`);
  }
}

export class Runner {
  constructor(config, compiler) {
    this.config = config;
    this.compiler = compiler;
    this.slots = new Semaphore(config.limits.concurrentRuns, {
      maxQueued: config.limits.maxQueued,
      waitMs: config.limits.queueWaitMs,
    });
  }

  // Removes work folders left behind by a previous process.
  async cleanWorkDir() {
    for (const entry of await readdir(this.config.workDir)) {
      if (/^r-[0-9a-f]{24}$/.test(entry)) {
        await rm(path.join(this.config.workDir, entry), { recursive: true, force: true });
      }
    }
  }

  // Returns { compile: { ok, errors, mainClass? }, runs?: [...] }.
  async run(body) {
    const { source, inputs, stopAfterFailure } = validateRequest(body, this.config.limits);
    const dirName = `r-${randomBytes(12).toString('hex')}`;
    const dir = path.join(this.config.workDir, dirName);
    await mkdir(path.join(dir, 'classes'), { recursive: true, mode: 0o700 });
    try {
      await writeFile(path.join(dir, 'Source.java.txt'), source, { encoding: 'utf8', mode: 0o600 });
      const compiled = await this.compiler.compile(dirName);
      if (compiled.status !== 'ok') {
        const errors = compiled.status === 'error' ? await readFile(path.join(dir, 'errors.txt'), 'utf8') : '';
        return { compile: { ok: false, errors: compileMessage(compiled, errors) } };
      }
      if (!JAVA_CLASS_NAME.test(compiled.mainClass)) {
        throw new Error(`The compiler named an invalid main class: ${compiled.mainClass.slice(0, 100)}`);
      }
      const runs = [];
      for (const input of inputs) {
        if (stopAfterFailure && runs.some((r) => r.outcome !== 'ok')) {
          runs.push({ stdout: '', stderr: '', exitCode: null, outcome: 'skipped', timeMs: 0 });
          continue;
        }
        runs.push(await this.#runOnce(path.join(dir, 'classes'), compiled.mainClass, input));
      }
      return { compile: { ok: true, errors: '', mainClass: compiled.mainClass }, runs };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Runs a Python program on each input, each run a fresh interpreter in a
  // sandbox. Python has no compile step: a syntax error is a run that ends
  // with outcome 'error' and Python's own message. Returns { runs: [...] }.
  async runPython(body) {
    const { source, inputs, stopAfterFailure } = validateRequest(body, this.config.limits);
    if (!this.config.pythonPath) throw new UnavailableError('Python is not installed on this server');
    const dir = path.join(this.config.workDir, `r-${randomBytes(12).toString('hex')}`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      await writeFile(path.join(dir, PYTHON_FILE), source, { encoding: 'utf8', mode: 0o600 });
      const runs = [];
      for (const input of inputs) {
        if (stopAfterFailure && runs.some((r) => r.outcome !== 'ok')) {
          runs.push({ stdout: '', stderr: '', exitCode: null, outcome: 'skipped', timeMs: 0 });
          continue;
        }
        runs.push(await this.#runPythonOnce(dir, input));
      }
      return { runs };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async #runPythonOnce(dir, stdin) {
    const limits = this.config.limits;
    await this.slots.acquire();
    try {
      const result = await runSandboxed(this.config, {
        binds: [{ from: dir, to: SANDBOX_PYTHON_DIR, writable: false }],
        command: [
          this.config.pythonPath,
          // Isolated: no user site-packages, no PYTHON* variables, and the
          // script's folder is not put first on the import path.
          '-I',
          // Unbuffered, so a program stopped by a limit still shows what it
          // printed; no .pyc files; UTF-8 whatever the locale.
          '-u',
          '-B',
          '-X', 'utf8',
          path.posix.join(SANDBOX_PYTHON_DIR, PYTHON_FILE),
        ],
        stdin,
        cpuSeconds: limits.runCpuSeconds,
        addressSpaceBytes: limits.pythonAddressSpaceMb * 1024 * 1024,
        timeoutMs: limits.runTimeoutMs,
        maxOutputBytes: limits.maxOutputBytes,
      });
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.timedOut || result.outputLimited ? null : result.exitCode,
        outcome: pythonOutcomeOf(result),
        timeMs: result.timeMs,
      };
    } finally {
      this.slots.release();
    }
  }

  async #runOnce(classesDir, mainClass, stdin) {
    const limits = this.config.limits;
    await this.slots.acquire();
    try {
      const result = await runSandboxed(this.config, {
        binds: [{ from: classesDir, to: SANDBOX_CLASSES, writable: false }],
        command: [
          path.join(this.config.javaHome, 'bin', 'java'),
          `-Xmx${limits.runHeapMb}m`,
          '-Xss512k',
          // A stack overflow would otherwise print 1,024 lines of trace.
          '-XX:MaxJavaStackTraceDepth=32',
          '-XX:MaxMetaspaceSize=48m',
          '-XX:CompressedClassSpaceSize=16m',
          '-XX:ReservedCodeCacheSize=16m',
          '-XX:MaxDirectMemorySize=16m',
          '-XX:+UseSerialGC',
          '-XX:TieredStopAtLevel=1',
          '-XX:CICompilerCount=1',
          '-XX:ActiveProcessorCount=1',
          '-XX:-UsePerfData',
          '-Xshare:auto',
          '-Djava.awt.headless=true',
          '-Dstdout.encoding=UTF-8',
          '-Dstderr.encoding=UTF-8',
          '-cp',
          SANDBOX_CLASSES,
          mainClass,
        ],
        stdin,
        cpuSeconds: limits.runCpuSeconds,
        addressSpaceBytes: limits.runAddressSpaceMb * 1024 * 1024,
        timeoutMs: limits.runTimeoutMs,
        maxOutputBytes: limits.maxOutputBytes,
      });
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.timedOut || result.outputLimited ? null : result.exitCode,
        outcome: outcomeOf(result),
        timeMs: result.timeMs,
      };
    } finally {
      this.slots.release();
    }
  }
}
