// Simulates a class pressing Run at the same moment, against the running
// Java runner. On the VM, as the gateway's user (it can open the socket):
//
//   sudo -u mysqlconsole node /opt/mysql-console/java-runner/scripts/load-test.mjs 40
//
// Prints how long the slowest student waited. Each program reads a number
// and prints its factorial, so a wrong answer shows up as a failure.

import http from 'node:http';

const SOCKET = process.env.JAVA_RUNNER_SOCKET || '/run/java-runner/runner.sock';
const students = Number(process.argv[2] ?? 40);
if (!Number.isInteger(students) || students < 1 || students > 500) {
  console.error('Usage: load-test.mjs [students, 1-500]');
  process.exit(2);
}

function program(n) {
  return `import java.util.Scanner;
public class Student${n} {
    public static void main(String[] args) {
        Scanner in = new Scanner(System.in);
        int n = in.nextInt();
        long f = 1;
        for (int i = 2; i <= n; i++) f *= i;
        System.out.println("Factorial = " + f);
    }
}`;
}

function run(n) {
  return new Promise((resolve) => {
    const started = Date.now();
    const body = JSON.stringify({ source: program(n), inputs: ['5\n'] });
    const req = http.request(
      { socketPath: SOCKET, path: '/run', method: 'POST', headers: { 'content-type': 'application/json' } },
      (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => {
          let ok = false;
          try {
            ok = res.statusCode === 200 && JSON.parse(text).runs?.[0]?.stdout === 'Factorial = 120\n';
          } catch {
            ok = false;
          }
          resolve({ ms: Date.now() - started, ok, status: res.statusCode });
        });
      },
    );
    req.on('error', (error) => resolve({ ms: Date.now() - started, ok: false, status: error.code }));
    req.end(body);
  });
}

const started = Date.now();
const results = await Promise.all(Array.from({ length: students }, (_, i) => run(i)));
const times = results.map((r) => r.ms).sort((a, b) => a - b);
const failed = results.filter((r) => !r.ok);
console.log(`${students} students pressed Run together; all done in ${Date.now() - started} ms.`);
console.log(`Wait: median ${times[Math.floor(times.length / 2)]} ms, slowest ${times.at(-1)} ms.`);
if (failed.length > 0) {
  console.log(`${failed.length} failed (statuses: ${[...new Set(failed.map((r) => r.status))].join(', ')}).`);
  process.exit(1);
}
console.log('Every program gave the right answer.');
