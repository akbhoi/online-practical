import { writeFile } from 'node:fs/promises';

// Records when the console was last used, for the VM's idle power-off
// (infra/vm/idle-stop.sh powers the VM off when this file's modification time
// is older than IDLE_STOP_MINUTES). Routes that pages call on a timer, or
// reload by themselves when told something changed, do not count, or an open
// browser tab would keep the VM on all day.
export const PASSIVE_ROUTES = new Set([
  'student/session',
  'student/worksheet',
  'student/databases',
  'teacher/students',
  'teacher/classes',
  'teacher/practicals',
  'teacher/worksheets',
  'teacher/session/list',
  'teacher/session/overview',
  'teacher/student-activity',
  'teacher/history/stats',
]);

const WRITE_INTERVAL_MS = 60000;

export function createActivityRecorder({ file, logger = console, now = Date.now }) {
  let lastWrite = 0;
  return {
    record(route) {
      if (!file || PASSIVE_ROUTES.has(route)) return;
      const time = now();
      if (time - lastWrite < WRITE_INTERVAL_MS) return;
      lastWrite = time;
      // On failure lastWrite stays set, so a broken file logs once a minute
      // at most instead of on every request.
      writeFile(file, `${new Date(time).toISOString()}\n`).catch((error) => {
        logger.error(`Could not record activity in ${file}: ${error.message}`);
      });
    },
  };
}
