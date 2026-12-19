// Talks to the Java runner (java-runner/) over its Unix socket. The runner
// compiles and runs students' Java programs, and runs their Python programs,
// in a sandbox; the gateway only checks who is asking, passes the program on
// and records the run.

import http from 'node:http';

// Longer than the runner can take: queue wait (30 s) + compile (10 s) + run
// (10 s); shorter than the Worker's 60 s wait for the gateway.
const REQUEST_TIMEOUT_MS = 55000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

// Statuses below 500, so the gateway and the Worker show the message to the
// student instead of a generic internal error: 424 when the runner cannot be
// reached, 429 (with a retry delay) when it is busy.
export class JavaRunnerError extends Error {
  constructor(status, message, retryAfterSeconds) {
    super(message);
    this.status = status;
    if (retryAfterSeconds) this.retryAfterSeconds = retryAfterSeconds;
  }
}

const UNAVAILABLE = 'Java is not available on the lab server right now. Tell your teacher.';
const PYTHON_UNAVAILABLE = 'Python is not available on the lab server right now. Tell your teacher.';

function post(socketPath, path, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request(
      {
        socketPath,
        path,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        const chunks = [];
        let size = 0;
        // Set once the response is too large: later stream events are ignored.
        let aborted = false;
        res.on('data', (chunk) => {
          if (aborted) return;
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            aborted = true;
            req.destroy(new Error('The Java runner sent too large a response'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (aborted) return;
          let parsed;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            reject(new Error(`The Java runner answered ${res.statusCode} with a body that is not JSON`));
            return;
          }
          resolve({ status: res.statusCode, body: parsed });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('The Java runner did not answer in time')));
    req.on('error', reject);
    req.end(body);
  });
}

function isRun(value) {
  return value !== null && typeof value === 'object'
    && typeof value.stdout === 'string' && typeof value.stderr === 'string'
    && typeof value.outcome === 'string'
    && (value.exitCode === null || Number.isInteger(value.exitCode))
    && Number.isFinite(value.timeMs);
}

// Checks the runner's answer has the shape the console relies on: after a
// successful compile, one run per input.
function validResponse(body, inputCount) {
  const compile = body?.compile;
  if (!compile || typeof compile.ok !== 'boolean' || typeof compile.errors !== 'string') return false;
  if (!compile.ok) return true;
  return typeof compile.mainClass === 'string' && Array.isArray(body.runs)
    && body.runs.length === inputCount && body.runs.every(isRun);
}

export function createJavaClient({ socketPath, logger = console }) {
  return {
    configured: Boolean(socketPath),

    // Compiles source once and runs it on each input. Resolves with the
    // runner's { compile, runs? }. stopAfterFailure: the inputs after the
    // first run that fails are skipped (outcome 'skipped').
    async run(source, inputs, { stopAfterFailure = false } = {}) {
      if (!socketPath) throw new JavaRunnerError(424, UNAVAILABLE);
      let response;
      try {
        response = await post(socketPath, '/run', { source, inputs, stopAfterFailure });
      } catch (error) {
        logger.error('Java runner request failed', error);
        throw new JavaRunnerError(424, UNAVAILABLE);
      }
      const { status, body } = response;
      if (status === 400) throw new JavaRunnerError(400, String(body?.error ?? 'The program could not be run'));
      if (status === 503) throw new JavaRunnerError(429, 'Too many programs are running. Try again in a few seconds.', 5);
      if (status !== 200 || !validResponse(body, inputs.length)) {
        logger.error(`Java runner answered ${status}: ${JSON.stringify(body).slice(0, 500)}`);
        throw new JavaRunnerError(502, 'The Java runner failed. Try again; tell your teacher if it keeps happening.');
      }
      return body;
    },

    // Runs a Python program on each input. Resolves with the runner's
    // { runs }: one run per input; a syntax error is a run with outcome
    // 'error'.
    async runPython(source, inputs, { stopAfterFailure = false } = {}) {
      if (!socketPath) throw new JavaRunnerError(424, PYTHON_UNAVAILABLE);
      let response;
      try {
        response = await post(socketPath, '/python/run', { source, inputs, stopAfterFailure });
      } catch (error) {
        logger.error('Python run request failed', error);
        throw new JavaRunnerError(424, PYTHON_UNAVAILABLE);
      }
      const { status, body } = response;
      if (status === 400) throw new JavaRunnerError(400, String(body?.error ?? 'The program could not be run'));
      if (status === 501) throw new JavaRunnerError(424, PYTHON_UNAVAILABLE);
      if (status === 503) throw new JavaRunnerError(429, 'Too many programs are running. Try again in a few seconds.', 5);
      const runs = body?.runs;
      if (status !== 200 || !Array.isArray(runs) || runs.length !== inputs.length || !runs.every(isRun)) {
        logger.error(`Python run answered ${status}: ${JSON.stringify(body).slice(0, 500)}`);
        throw new JavaRunnerError(502, 'Running Python failed. Try again; tell your teacher if it keeps happening.');
      }
      return body;
    },
  };
}

// One line for the query history: why a Python run did not succeed, or
// null. Python's last line names what went wrong, e.g.
// "ZeroDivisionError: division by zero" or "SyntaxError: invalid syntax".
export function pythonRunProblem(run) {
  if (run.outcome === 'error') {
    const last = run.stderr.trimEnd().split('\n').pop()?.trim();
    return last || `Exited with code ${run.exitCode}`;
  }
  if (run.outcome === 'stack-overflow') return 'Stopped: RecursionError';
  return runProblem(run);
}

// One line for the query history: why a run did not succeed, or null.
export function javaRunProblem(response) {
  if (!response.compile.ok) {
    const first = response.compile.errors.split('\n').find((line) => line.trim() !== '');
    return first ? `Compile error: ${first.trim()}` : 'Compile error';
  }
  return runProblem(response.runs[0]);
}

// Why one run of a compiled program did not end normally, or null.
export function runProblem(run) {
  switch (run.outcome) {
    case 'ok':
      return null;
    case 'timeout':
      return 'Stopped: ran too long';
    case 'cpu-limit':
      return 'Stopped: used too much CPU time';
    case 'memory-limit':
      return 'Stopped: ran out of memory';
    case 'stack-overflow':
      return 'Stopped: StackOverflowError';
    case 'output-limit':
      return 'Stopped: printed too much';
    case 'skipped':
      return 'Not run';
    default: {
      const exception = run.stderr.split('\n').find((line) => /Exception|Error/.test(line));
      return exception ? exception.trim() : `Exited with code ${run.exitCode}`;
    }
  }
}
