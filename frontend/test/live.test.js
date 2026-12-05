import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { liveUrl, parseHint, retryDelay, throttle } from '../src/live.js';

describe('live updates', () => {
  it('builds the socket URL from the API origin', () => {
    assert.equal(liveUrl('https://mysql-api.example.com', 'student'), 'wss://mysql-api.example.com/api/live?role=student');
    assert.equal(liveUrl('http://localhost:8787', 'teacher'), 'ws://localhost:8787/api/live?role=teacher');
  });

  it('reads topics and ignores anything else', () => {
    assert.deepEqual(parseHint('{"topics":["worksheet","databases"]}'), ['worksheet', 'databases']);
    assert.deepEqual(parseHint('{"topics":["worksheet",3,null]}'), ['worksheet']);
    assert.deepEqual(parseHint('pong'), []);
    assert.deepEqual(parseHint('{"topics":"worksheet"}'), []);
    assert.deepEqual(parseHint('null'), []);
  });

  it('backs off with jitter up to a minute', () => {
    assert.equal(retryDelay(0, () => 0), 500);
    assert.equal(retryDelay(0, () => 1), 1000);
    assert.equal(retryDelay(3, () => 1), 8000);
    assert.equal(retryDelay(20, () => 1), 60000);
    assert.equal(retryDelay(20, () => 0), 30000);
  });

  it('collapses bursts into one call per interval', async () => {
    let calls = 0;
    const run = throttle(() => {
      calls += 1;
    }, 40);
    run();
    run();
    run();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(calls, 1);
    run();
    run();
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(calls, 1, 'waits out the interval');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(calls, 2);
  });
});
