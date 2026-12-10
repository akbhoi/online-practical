// Keeps one CompileServer (compiler/CompileServer.java) running in a sandbox
// and sends it one compile at a time. A compile that takes too long, or a
// compiler that dies, fails that one compile and the server is restarted for
// the next.

import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { killSandbox, spawnSandboxed } from './sandbox.js';

const COMPILER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'compiler');
const SANDBOX_WORK = '/work';
const SANDBOX_COMPILER = '/compiler';
const STARTUP_TIMEOUT_MS = 30000;
const COMPILER_HEAP_MB = 256;
const COMPILER_ADDRESS_SPACE = 2048 * 1024 * 1024;

export class CompilerUnavailableError extends Error {}

export class Compiler {
  constructor(config, { log = console } = {}) {
    this.config = config;
    this.log = log;
    this.process = null;
    this.ready = null;
    this.pending = null;
    this.chain = Promise.resolve();
    this.nextJob = 1;
    this.closed = false;
  }

  // Compiles <workDir>/<dirName>/Source.java.txt. Resolves with
  // { status: 'ok', mainClass } | { status: 'error' } | { status: 'nomain' }
  // | { status: 'manymain', classes } | { status: 'failed', reason }.
  compile(dirName) {
    const result = this.chain.then(() => this.#compileNow(dirName));
    this.chain = result.catch(() => {});
    return result;
  }

  // Starts the compiler now, so the first student does not wait for it.
  warmUp() {
    return this.#start();
  }

  async close() {
    this.closed = true;
    this.#stop();
  }

  async #compileNow(dirName) {
    if (this.closed) throw new CompilerUnavailableError('The compiler is shut down');
    await this.#start();
    const job = `j${this.nextJob++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        this.log.warn?.(`Compile ${dirName} took longer than ${this.config.limits.compileTimeoutMs} ms; restarting the compiler`);
        this.#stop();
        resolve({ status: 'failed', reason: 'timeout' });
      }, this.config.limits.compileTimeoutMs);
      this.pending = {
        job,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      this.process.stdin.write(`${job} ${dirName}\n`);
    });
  }

  #start() {
    if (this.ready) return this.ready;
    const child = spawnSandboxed(this.config, {
      binds: [
        { from: this.config.workDir, to: SANDBOX_WORK, writable: true },
        { from: COMPILER_DIR, to: SANDBOX_COMPILER, writable: false },
      ],
      command: [
        path.join(this.config.javaHome, 'bin', 'java'),
        `-Xmx${COMPILER_HEAP_MB}m`,
        '-Xss8m',
        '-XX:+UseSerialGC',
        '-XX:-UsePerfData',
        '-Xshare:auto',
        `${SANDBOX_COMPILER}/CompileServer.java`,
        SANDBOX_WORK,
      ],
      addressSpaceBytes: COMPILER_ADDRESS_SPACE,
    });
    this.process = child;
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });

    this.ready = new Promise((resolve, reject) => {
      const startTimer = setTimeout(() => {
        reject(new CompilerUnavailableError('The compiler did not start in time'));
        this.#stop();
      }, STARTUP_TIMEOUT_MS);
      let started = false;
      const lines = createInterface({ input: child.stdout });
      lines.on('line', (line) => {
        if (!started) {
          if (line === 'READY') {
            started = true;
            clearTimeout(startTimer);
            resolve();
          }
          return;
        }
        this.#reply(line);
      });
      child.on('error', (error) => {
        clearTimeout(startTimer);
        reject(new CompilerUnavailableError(`Could not start the compiler: ${error.message}`));
      });
      child.on('close', (code, signal) => {
        clearTimeout(startTimer);
        if (this.process === child) {
          this.process = null;
          this.ready = null;
        }
        const detail = stderr.trim() ? `: ${stderr.trim()}` : '';
        if (!started) {
          reject(new CompilerUnavailableError(`The compiler exited during startup (${signal ?? code})${detail}`));
          return;
        }
        if (!this.closed) this.log.warn?.(`The compiler exited (${signal ?? code})${detail}`);
        const pending = this.pending;
        this.pending = null;
        pending?.resolve({ status: 'failed', reason: 'compiler exited' });
      });
    });
    // Without a waiting compile, a failed start would be an unhandled rejection.
    this.ready.catch(() => {});
    return this.ready;
  }

  #reply(line) {
    const pending = this.pending;
    const space = line.indexOf(' ');
    if (!pending || space < 0 || line.slice(0, space) !== pending.job) {
      this.log.error?.(`Unexpected reply from the compiler: ${line.slice(0, 200)}`);
      return;
    }
    this.pending = null;
    const [status, ...rest] = line.slice(space + 1).split(' ');
    const detail = rest.join(' ');
    switch (status) {
      case 'OK':
        pending.resolve({ status: 'ok', mainClass: detail });
        break;
      case 'ERROR':
        pending.resolve({ status: 'error' });
        break;
      case 'NOMAIN':
        pending.resolve({ status: 'nomain' });
        break;
      case 'MANYMAIN':
        pending.resolve({ status: 'manymain', classes: detail.split(',') });
        break;
      case 'FAILED':
        pending.resolve({ status: 'failed', reason: detail });
        break;
      default:
        pending.reject(new Error(`Unexpected reply from the compiler: ${line.slice(0, 200)}`));
    }
  }

  #stop() {
    const child = this.process;
    this.process = null;
    this.ready = null;
    if (child) killSandbox(child);
  }
}
