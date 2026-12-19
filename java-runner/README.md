# Java runner

Compiles and runs students' Java programs for the Java mode of the console.
It runs on the VM as its own Linux user and listens on a Unix socket that only
the gateway can open; the browser never reaches it directly.

```
gateway ──Unix socket──▶ java-runner (Node.js)
                           ├─ CompileServer (one JVM, stays loaded, in a sandbox)
                           └─ one fresh JVM per run, in a sandbox
```

## API

`POST /run` with `{ "source": "...", "inputs": ["5\n", "10\n"] }` compiles the
program once and runs it once per input (what the program reads from
`System.in`, e.g. with `Scanner`). `inputs` defaults to one empty input.
With `"stopAfterFailure": true`, the inputs after the first run that does not
end with `ok` are not run; their outcome is `skipped`. The gateway uses this to
check worksheet answers, so a program stuck in a loop costs one time limit.

```json
{
  "compile": { "ok": true, "errors": "", "mainClass": "Factorial" },
  "runs": [
    { "stdout": "Enter n: Factorial = 120\n", "stderr": "", "exitCode": 0, "outcome": "ok", "timeMs": 90 }
  ]
}
```

* Any class name works. The class with `public static void main(String[] args)`
  is run; if several have one, the public class is run.
* When compiling fails, `compile.errors` holds javac's own messages
  (`Bad.java:3: error: ';' expected`, the line and a caret) and there are no
  `runs`.
* `outcome` is `ok`, `error` (exception or non-zero exit), `timeout`,
  `cpu-limit`, `memory-limit`, `stack-overflow`, `output-limit` or `skipped`.
* `POST /python/run` takes the same body for a **Python** program and answers
  `{ "runs": [...] }` with the same run fields. Python has no compile step: a
  syntax error is a run with outcome `error` and Python's own message in
  `stderr`. A `RecursionError` is `stack-overflow` and a `MemoryError` is
  `memory-limit`. Each run is a fresh `python3 -I -u` in the same sandbox and
  the same queue as Java; with no Python on the server it answers 501.
* `GET /health` answers `{ "ok": true }`. A full queue answers 503.

## Sandbox

Java's SecurityManager is gone from JDK 24 on, so isolation comes from the
operating system. Every run is a new JVM inside [bubblewrap](https://github.com/containers/bubblewrap):

* its own user, process, network, IPC and hostname namespaces: **no network**,
  and it sees only its own processes;
* a read-only file system with only `/usr` (the JDK and libraries), the JDK's
  configuration under `/etc/java-*-openjdk`, its compiled classes at `/app` and
  a 16 MB scratch `/tmp`. The runner's work folder, the gateway's files,
  MySQL's socket, `/home` and the rest of `/etc` are not there;
* an empty environment;
* limits set with `prlimit`: CPU time, address space, file size, open files and
  tasks; plus a wall-clock limit and an output limit enforced by the runner,
  which kills the whole sandbox (every process in it) when one is reached.

The compiler runs in the same kind of sandbox, with write access only to the
work folder. Annotation processing is off, so compiling runs no student code.
It compiles in tens of milliseconds because it stays loaded; if a compile takes
too long or the compiler dies, that one compile fails and it is restarted.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `JAVA_RUNNER_SOCKET` | `/run/java-runner/runner.sock` | Unix socket to listen on |
| `JAVA_RUNNER_WORK_DIR` | `/var/lib/java-runner/work` | Scratch folder for sources and classes (must exist) |
| `JAVA_HOME` | JDK 21 under `/usr/lib/jvm` | JDK to compile and run with; must be under `/usr` |
| `JAVA_RUNNER_TIMEZONE` | `Asia/Kolkata` | Time zone programs see |
| `PYTHON_PATH` | `/usr/bin/python3` (followed through links) | Python to run programs with; must be under `/usr` |
| `PYTHON_RUN_ADDRESS_SPACE_MB` | 512 | Address space per Python run (CPU, time and output limits are the Java ones) |
| `JAVA_RUN_TIMEOUT_MS` | 10000 | Wall-clock limit per run |
| `JAVA_RUN_CPU_SECONDS` | 5 | CPU-time limit per run |
| `JAVA_RUN_HEAP_MB` | 64 | Java heap per run |
| `JAVA_RUN_ADDRESS_SPACE_MB` | 768 | Address space per run (a JVM needs about 512 MB to start) |
| `JAVA_MAX_OUTPUT_KB` | 64 | stdout and stderr together, per run |
| `JAVA_MAX_FILE_KB` | 1024 | Largest file a program can write in `/tmp` |
| `JAVA_MAX_USER_TASKS` | 512 | Processes and threads of the runner's user, all runs together |
| `JAVA_CONCURRENT_RUNS` | CPU count, at most 4 | JVMs running at once; the rest wait in a queue |
| `JAVA_MAX_QUEUED` / `JAVA_QUEUE_WAIT_MS` | 100 / 30000 | Queue size and longest wait before a 503 |
| `JAVA_MAX_SOURCE_KB` / `JAVA_MAX_INPUT_KB` / `JAVA_MAX_INPUTS` | 64 / 16 / 20 | Request limits |
| `JAVA_COMPILE_TIMEOUT_MS` | 10000 | Longest compile |

## Tests

They run real programs, so they need JDK 21, bubblewrap and prlimit
(`sudo apt-get install openjdk-21-jdk-headless bubblewrap util-linux`). Run
them as an ordinary user, as the service will run:

```sh
cd java-runner && npm test
```

They check compiling and running, every limit, and that a program cannot
reach the network, read the system or the work folder, write outside `/tmp`,
leave processes behind or see the runner's environment.
