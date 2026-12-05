import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { createActivityRecorder } from '../src/activity.js';

const dir = await mkdtemp(join(tmpdir(), 'activity-'));
after(() => rm(dir, { recursive: true, force: true }));

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const exists = (file) => stat(file).then(() => true, () => false);

describe('activity recorder', () => {
  it('writes the file for real work and skips timer-driven routes', async () => {
    const file = join(dir, 'a');
    const recorder = createActivityRecorder({ file, now: () => Date.parse('2026-11-26T10:00:00Z') });
    recorder.record('student/worksheet');
    recorder.record('teacher/session/overview');
    // The teacher page reloads these lists by itself when they change.
    recorder.record('teacher/students');
    recorder.record('teacher/practicals');
    recorder.record('teacher/worksheets');
    await settle();
    assert.equal(await exists(file), false);
    recorder.record('student/query');
    await settle();
    assert.equal(await readFile(file, 'utf8'), '2026-11-26T10:00:00.000Z\n');
  });

  it('writes at most once a minute', async () => {
    const file = join(dir, 'b');
    let time = Date.parse('2026-11-26T10:00:00Z');
    const recorder = createActivityRecorder({ file, now: () => time });
    recorder.record('student/query');
    await settle();
    time += 30000;
    recorder.record('student/query');
    await settle();
    assert.equal(await readFile(file, 'utf8'), '2026-11-26T10:00:00.000Z\n');
    time += 31000;
    recorder.record('student/submit');
    await settle();
    assert.equal(await readFile(file, 'utf8'), '2026-11-26T10:01:01.000Z\n');
  });

  it('does nothing without a file and logs a failing write once a minute at most', async () => {
    createActivityRecorder({ file: null }).record('student/query');
    const errors = [];
    const recorder = createActivityRecorder({ file: join(dir, 'missing', 'x'), logger: { error: (m) => errors.push(m) } });
    recorder.record('student/query');
    await settle();
    recorder.record('student/query');
    await settle();
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Could not record activity/);
  });
});
