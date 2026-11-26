import { normalizeRoll, ValidationError } from './identity.js';
import { positiveId } from './progress.js';

function optionalId(value, field) {
  return value === undefined || value === null ? null : positiveId(value, field);
}

// Gateway routes for progress tracking. requireStudent(body) checks the
// network policy and that the student still exists, and returns the
// student id; limitStudent(studentId) applies the per-student rate limit.
export function progressRoutes({ progress, requireStudent, limitStudent }) {
  return {
    async 'student/worksheet'(body) {
      const studentId = await requireStudent(body);
      return progress.studentWorksheet(studentId);
    },

    async 'student/check'(body) {
      const studentId = await requireStudent(body);
      limitStudent(studentId);
      const questionId = positiveId(body.questionId, 'questionId');
      if (typeof body.sql !== 'string') throw new ValidationError('sql is required');
      return progress.checkAnswer(studentId, questionId, body.sql);
    },

    async 'student/submit'(body) {
      const studentId = await requireStudent(body);
      limitStudent(studentId);
      const questionId = positiveId(body.questionId, 'questionId');
      if (typeof body.sql !== 'string') throw new ValidationError('sql is required');
      return progress.submitAnswer(studentId, questionId, body.sql);
    },

    async 'teacher/worksheets'() {
      return { worksheets: await progress.listWorksheets() };
    },

    async 'teacher/worksheet/get'(body) {
      return progress.getWorksheet(positiveId(body.id, 'id'));
    },

    async 'teacher/worksheet/save'(body) {
      return progress.saveWorksheet(optionalId(body.id, 'id'), body.worksheet);
    },

    async 'teacher/worksheet/delete'(body) {
      await progress.deleteWorksheet(positiveId(body.id, 'id'));
      return { deleted: 1 };
    },

    async 'teacher/session/list'() {
      return { running: await progress.runningSession(), sessions: await progress.listSessions() };
    },

    async 'teacher/session/start'(body) {
      return progress.startSession({ title: body.title, worksheetId: body.worksheetId });
    },

    async 'teacher/session/end'() {
      return progress.endSession();
    },

    async 'teacher/session/overview'(body) {
      return progress.overview(positiveId(body.sessionId, 'sessionId'));
    },

    async 'teacher/session/recheck'(body) {
      return progress.recheckSession(positiveId(body.sessionId, 'sessionId'));
    },

    async 'teacher/session/export'(body) {
      return progress.exportCsv(positiveId(body.sessionId, 'sessionId'));
    },

    async 'teacher/student-activity'(body) {
      return progress.studentDetail(optionalId(body.sessionId, 'sessionId'), normalizeRoll(body.roll));
    },

    async 'teacher/history/stats'() {
      return progress.historyStats();
    },

    async 'teacher/history/retention'(body) {
      return progress.setRetentionDays(body.days);
    },

    async 'teacher/history/clear'(body) {
      if (body.confirm !== true) throw new ValidationError('Confirm clearing the history');
      return { deleted: await progress.clearHistory() };
    },
  };
}
