// Reads and validates the Java runner's configuration from environment
// variables, so a misconfigured VM fails at startup, not on a student's run.

import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { cpus } from 'node:os';
import path from 'node:path';

function integer(env, name, fallback, { min, max }) {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${name} must be a whole number, got "${raw}"`);
  }
  const value = Number(raw.trim());
  if (value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}, got ${value}`);
  }
  return value;
}

function absoluteDirectory(name, value) {
  if (!path.isAbsolute(value)) throw new Error(`${name} must be an absolute path, got "${value}"`);
  if (!existsSync(value) || !statSync(value).isDirectory()) {
    throw new Error(`${name} is not a folder: ${value}`);
  }
  return realpathSync(value);
}

function findJavaHome(env) {
  const configured = env.JAVA_HOME?.trim();
  if (configured) return absoluteDirectory('JAVA_HOME', configured);
  for (const candidate of ['/usr/lib/jvm/java-21-openjdk-amd64', '/usr/lib/jvm/java-21-openjdk-arm64']) {
    if (existsSync(path.join(candidate, 'bin', 'javac'))) return realpathSync(candidate);
  }
  throw new Error('JAVA_HOME is not set and no JDK 21 was found under /usr/lib/jvm');
}

// The Python interpreter, resolved through links (/usr/bin/python3 is a link
// to python3.12 on Ubuntu 24.04). null when there is none: Java still works
// and Python runs are refused.
function findPython(env) {
  const configured = env.PYTHON_PATH?.trim();
  const candidate = configured || '/usr/bin/python3';
  if (!path.isAbsolute(candidate)) throw new Error(`PYTHON_PATH must be an absolute path, got "${candidate}"`);
  if (!existsSync(candidate)) {
    if (configured) throw new Error(`PYTHON_PATH does not exist: ${candidate}`);
    return null;
  }
  const real = realpathSync(candidate);
  if (!real.startsWith('/usr/')) {
    // The sandbox shows /usr read-only and nothing else of the system.
    throw new Error(`Python must be under /usr so the sandbox can see it, got ${real}`);
  }
  return real;
}

// Debian and Ubuntu JDKs keep part of their configuration under /etc and link
// to it from the JDK folder, so the sandbox needs it read-only too.
function defaultReadOnlyExtras() {
  const extras = [];
  if (existsSync('/etc')) {
    for (const name of readdirSync('/etc')) {
      if (/^java-\d+-openjdk$/.test(name)) extras.push(path.join('/etc', name));
    }
  }
  if (existsSync('/etc/ld.so.cache')) extras.push('/etc/ld.so.cache');
  return extras;
}

function readOnlyExtras(env) {
  const raw = env.JAVA_RUNNER_EXTRA_READONLY?.trim();
  if (!raw) return defaultReadOnlyExtras();
  return raw.split(':').filter(Boolean).map((entry) => {
    if (!path.isAbsolute(entry) || !existsSync(entry)) {
      throw new Error(`JAVA_RUNNER_EXTRA_READONLY entry is not an existing absolute path: ${entry}`);
    }
    return entry;
  });
}

function socketMode(env) {
  const raw = env.JAVA_RUNNER_SOCKET_MODE?.trim();
  if (!raw) return 0o660;
  if (!/^0?[0-7]{3}$/.test(raw)) throw new Error(`JAVA_RUNNER_SOCKET_MODE must be an octal mode like 0660, got "${raw}"`);
  return Number.parseInt(raw, 8);
}

export function loadConfig(env = process.env) {
  const javaHome = findJavaHome(env);
  if (!javaHome.startsWith('/usr/')) {
    // The sandbox shows /usr read-only and nothing else of the system.
    throw new Error(`JAVA_HOME must be under /usr so the sandbox can see it, got ${javaHome}`);
  }
  const workDir = env.JAVA_RUNNER_WORK_DIR?.trim() || '/var/lib/java-runner/work';

  return Object.freeze({
    socketPath: env.JAVA_RUNNER_SOCKET?.trim() || '/run/java-runner/runner.sock',
    // Who may connect. The service sets 0666 and relies on the socket's
    // folder, which only the runner's user and the gateway's group can open.
    socketMode: socketMode(env),
    javaHome,
    pythonPath: findPython(env),
    bwrapPath: env.BWRAP_PATH?.trim() || '/usr/bin/bwrap',
    prlimitPath: env.PRLIMIT_PATH?.trim() || '/usr/bin/prlimit',
    workDir: absoluteDirectory('JAVA_RUNNER_WORK_DIR', workDir),
    readOnlyExtras: readOnlyExtras(env),
    timeZone: env.JAVA_RUNNER_TIMEZONE?.trim() || 'Asia/Kolkata',
    limits: Object.freeze({
      maxSourceBytes: integer(env, 'JAVA_MAX_SOURCE_KB', 64, { min: 1, max: 1024 }) * 1024,
      maxInputBytes: integer(env, 'JAVA_MAX_INPUT_KB', 16, { min: 1, max: 1024 }) * 1024,
      maxInputs: integer(env, 'JAVA_MAX_INPUTS', 20, { min: 1, max: 100 }),
      compileTimeoutMs: integer(env, 'JAVA_COMPILE_TIMEOUT_MS', 10000, { min: 1000, max: 60000 }),
      runTimeoutMs: integer(env, 'JAVA_RUN_TIMEOUT_MS', 10000, { min: 500, max: 60000 }),
      runCpuSeconds: integer(env, 'JAVA_RUN_CPU_SECONDS', 5, { min: 1, max: 60 }),
      runHeapMb: integer(env, 'JAVA_RUN_HEAP_MB', 64, { min: 16, max: 1024 }),
      // Address space for the whole program. A JVM with a 64 MB heap needs
      // about 512 MB of address space just to start; this bounds what it can
      // take with threads and native memory on top.
      runAddressSpaceMb: integer(env, 'JAVA_RUN_ADDRESS_SPACE_MB', 768, { min: 512, max: 8192 }),
      // A Python program starts in about 30 MB; this leaves room for lists
      // and strings a practical program might build.
      pythonAddressSpaceMb: integer(env, 'PYTHON_RUN_ADDRESS_SPACE_MB', 512, { min: 64, max: 8192 }),
      maxOutputBytes: integer(env, 'JAVA_MAX_OUTPUT_KB', 64, { min: 1, max: 4096 }) * 1024,
      maxFileBytes: integer(env, 'JAVA_MAX_FILE_KB', 1024, { min: 0, max: 102400 }) * 1024,
      // Processes and threads of the runner's Linux user, all runs together
      // (Linux counts this limit per user, not per program).
      maxUserTasks: integer(env, 'JAVA_MAX_USER_TASKS', 512, { min: 64, max: 32768 }),
      concurrentRuns: integer(env, 'JAVA_CONCURRENT_RUNS', Math.max(1, Math.min(4, cpus().length)), {
        min: 1,
        max: 64,
      }),
      maxQueued: integer(env, 'JAVA_MAX_QUEUED', 100, { min: 0, max: 10000 }),
      queueWaitMs: integer(env, 'JAVA_QUEUE_WAIT_MS', 30000, { min: 1000, max: 300000 }),
    }),
  });
}
