import { ValidationError } from './identity.js';
import { positiveId } from './progress.js';

function optionalId(value, field) {
  return value === undefined || value === null ? null : positiveId(value, field);
}

// Gateway routes for progress tracking. requireStudent(body) checks the
// network policy and that the student's login is still valid, and returns
// their profile ({ studentId, classId, ... }); limitStudent(studentId)
// applies the per-student rate limit; teacherStudentId(body) finds the
// student a teacher request is about.
export function progressRoutes({ progress, requireStudent, limitStudent, teacherStudentId }) {
  return {
    async 'student/worksheet'(body) {
      return progress.studentWorksheet(await requireStudent(body));
    },

    async 'student/check'(body) {
      const student = await requireStudent(body);
      limitStudent(student.studentId);
      const questionId = positiveId(body.questionId, 'questionId');
      if (typeof body.sql !== 'string') throw new ValidationError('sql is required');
      return progress.checkAnswer(student, questionId, body.sql);
    },

    async 'student/submit'(body) {
      const student = await requireStudent(body);
      limitStudent(student.studentId);
      const questionId = positiveId(body.questionId, 'questionId');
      if (typeof body.sql !== 'string') throw new ValidationError('sql is required');
      return progress.submitAnswer(student, questionId, body.sql);
    },

    // Puts the student's workspace for a question that changes tables back
    // to how it was at the start of the question.
    async 'student/workspace/reset'(body) {
      const student = await requireStudent(body);
      limitStudent(student.studentId);
      return progress.resetWorkspace(student, positiveId(body.questionId, 'questionId'));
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
      return { running: await progress.runningSessions(), sessions: await progress.listSessions() };
    },

    async 'teacher/session/start'(body) {
      return progress.startSession({ title: body.title, worksheetId: body.worksheetId, classId: body.classId });
    },

    async 'teacher/session/end'(body) {
      return progress.endSession(optionalId(body.sessionId, 'sessionId'));
    },

    async 'teacher/session/resume'(body) {
      return progress.resumeSession(positiveId(body.sessionId, 'sessionId'));
    },

    async 'teacher/session/delete'(body) {
      return progress.deleteSession(positiveId(body.sessionId, 'sessionId'));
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
      return progress.studentDetail(optionalId(body.sessionId, 'sessionId'), await teacherStudentId(body));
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
