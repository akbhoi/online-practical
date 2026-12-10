// Starts programs inside a bubblewrap sandbox with resource limits.
//
// Every sandbox has its own user, process, network, IPC and hostname
// namespaces: no network at all, no view of other processes, and a file
// system that holds only /usr read-only (the JDK and libraries), a few JDK
// configuration files, an empty /tmp and whatever the caller binds in. The
// runner's work folder, the gateway's files, MySQL's socket and /home are not
// there. prlimit sets CPU time, address space, file size, open files and task
// limits before bubblewrap starts, and every program inside inherits them.

import { spawn } from 'node:child_process';

// Arguments for bubblewrap. binds: [{ from, to, writable }].
export function sandboxArgs(config, binds, command) {
  const args = [
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--cap-drop', 'ALL',
    '--ro-bind', '/usr', '/usr',
    '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64',
    '--symlink', 'usr/bin', '/bin',
    '--proc', '/proc',
    '--dev', '/dev',
    '--size', String(16 * 1024 * 1024), '--tmpfs', '/tmp',
  ];
  for (const extra of config.readOnlyExtras) args.push('--ro-bind', extra, extra);
  for (const bind of binds) args.push(bind.writable ? '--bind' : '--ro-bind', bind.from, bind.to);
  // The sandbox's root folder is otherwise writable (though thrown away).
  args.push('--remount-ro', '/');
  args.push(
    '--clearenv',
    '--setenv', 'PATH', '/usr/bin',
    '--setenv', 'HOME', '/tmp',
    '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'TZ', config.timeZone,
    // Each thread can otherwise reserve its own 64 MB malloc arena, which
    // would use up the address-space limit.
    '--setenv', 'MALLOC_ARENA_MAX', '2',
    '--chdir', '/tmp',
    '--',
    ...command,
  );
  return args;
}

// Arguments for prlimit, which applies the limits and then starts bubblewrap.
export function limitArgs(config, { cpuSeconds, addressSpaceBytes }) {
  const limits = config.limits;
  const args = [
    `--nproc=${limits.maxUserTasks}`,
    `--fsize=${limits.maxFileBytes}`,
    '--nofile=256',
    '--core=0',
  ];
  // SIGXCPU at the limit, SIGKILL a second later if the program ignores it.
  if (cpuSeconds) args.push(`--cpu=${cpuSeconds}:${cpuSeconds + 1}`);
  if (addressSpaceBytes) args.push(`--as=${addressSpaceBytes}`);
  return args;
}

// Starts a command in the sandbox and returns the child process. The child
// leads its own process group, so killSandbox can end it however it forks.
export function spawnSandboxed(config, { binds = [], command, cpuSeconds, addressSpaceBytes }) {
  const args = [
    ...limitArgs(config, { cpuSeconds, addressSpaceBytes }),
    '--',
    config.bwrapPath,
    ...sandboxArgs(config, binds, command),
  ];
  return spawn(config.prlimitPath, args, { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
}

// Ends a sandboxed program and everything it started. Killing bubblewrap's
// process group ends the sandbox's first process, and the kernel then ends
// every process in its PID namespace.
export function killSandbox(child) {
  // No pid: the process never started, so there is nothing to kill.
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

// Runs a sandboxed program to the end with stdin, a wall-clock limit and an
// output limit (stdout and stderr together).
export function runSandboxed(config, { binds, command, stdin, cpuSeconds, addressSpaceBytes, timeoutMs, maxOutputBytes }) {
  return new Promise((resolve, reject) => {
    const started = process.hrtime.bigint();
    const child = spawnSandboxed(config, { binds, command, cpuSeconds, addressSpaceBytes });
    const stdout = [];
    const stderr = [];
    let outputBytes = 0;
    let outputLimited = false;
    let timedOut = false;

    const take = (chunks) => (chunk) => {
      if (outputLimited) return;
      const room = maxOutputBytes - outputBytes;
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, room));
        outputBytes = maxOutputBytes;
        outputLimited = true;
        killSandbox(child);
        return;
      }
      chunks.push(chunk);
      outputBytes += chunk.length;
    };
    child.stdout.on('data', take(stdout));
    child.stderr.on('data', take(stderr));

    const timer = setTimeout(() => {
      timedOut = true;
      killSandbox(child);
    }, timeoutMs);

    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`Could not start the sandbox: ${error.message}`));
    });
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        exitCode,
        signal,
        timedOut,
        outputLimited,
        timeMs: Number((process.hrtime.bigint() - started) / 1000000n),
      });
    });

    // The program may exit without reading its input; that is not an error.
    child.stdin.on('error', (error) => {
      if (error.code !== 'EPIPE' && error.code !== 'ECONNRESET') {
        clearTimeout(timer);
        killSandbox(child);
        reject(error);
      }
    });
    child.stdin.end(stdin ?? '');
  });
}
