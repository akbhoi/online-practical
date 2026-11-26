// Prints a scrypt hash for the teacher password, for TEACHER_PASSWORD_HASH.
// Usage: npm run hash-password            (prompts, input hidden)
//        printf '%s' 'secret' | npm run hash-password --silent
import { stdin, stdout, stderr } from 'node:process';
import { hashPassword } from '../src/passwords.js';

const MIN_LENGTH = 10;

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (char) => {
      if (char === '\u0003') {
        stdin.setRawMode(false);
        reject(new Error('Cancelled'));
      } else if (char === '\r' || char === '\n') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.off('data', onData);
        stderr.write('\n');
        resolve(value);
      } else if (char === '\u007f') {
        value = value.slice(0, -1);
      } else {
        value += char;
      }
    };
    stdin.on('data', onData);
  });
}

async function readPiped() {
  let data = '';
  for await (const chunk of stdin) data += chunk;
  return data.replace(/\r?\n$/, '');
}

async function main() {
  let password;
  if (stdin.isTTY) {
    password = await readHidden('Teacher password: ');
    const again = await readHidden('Repeat password: ');
    if (password !== again) throw new Error('Passwords do not match');
  } else {
    password = await readPiped();
  }
  if (password.length < MIN_LENGTH) throw new Error(`Use at least ${MIN_LENGTH} characters`);
  stdout.write(`${await hashPassword(password)}\n`);
}

main().catch((error) => {
  stderr.write(`${error.message}\n`);
  process.exit(1);
});
