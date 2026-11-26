import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compareSummaries, summarizeResult } from '../src/answer-check.js';
import { AnswerError, singleSelect } from '../src/answer-runner.js';
import { toCsv, validateRetentionDays, validateWorksheet } from '../src/progress.js';

const result = (columns, rows) => summarizeResult({ columns, rows });

describe('answer check', () => {
  const reference = result(['ENAME', 'SAL'], [['ANIL', '80000.00'], ['MEENA', '85000.00']]);

  it('accepts the same rows under other column names and in any order', () => {
    const answer = result(['name', 'salary'], [['MEENA', '85000.00'], ['ANIL', '80000.00']]);
    assert.deepEqual(compareSummaries(reference, answer, { orderMatters: false }), { correct: true, reason: null });
  });
  it('requires the order when the question asks for it', () => {
    const answer = result(['ENAME', 'SAL'], [['MEENA', '85000.00'], ['ANIL', '80000.00']]);
    assert.deepEqual(compareSummaries(reference, answer, { orderMatters: true }), {
      correct: false,
      reason: 'Right rows in the wrong order',
    });
  });
  it('explains column, row and value differences', () => {
    assert.match(compareSummaries(reference, result(['ENAME'], [['ANIL'], ['MEENA']]), { orderMatters: false }).reason, /1 column/);
    assert.match(compareSummaries(reference, result(['A', 'B'], [['ANIL', '80000.00']]), { orderMatters: false }).reason, /1 row/);
    assert.equal(
      compareSummaries(reference, result(['A', 'B'], [['ANIL', '80000'], ['MEENA', '85000.00']]), { orderMatters: false }).reason,
      'Same number of rows but different values',
    );
  });
  it('keeps NULL different from the text NULL and counts duplicate rows', () => {
    assert.notEqual(result(['a'], [[null]]).unorderedHash, result(['a'], [['NULL']]).unorderedHash);
    assert.notEqual(result(['a'], [['x'], ['x'], ['y']]).unorderedHash, result(['a'], [['x'], ['y'], ['y']]).unorderedHash);
  });
});

describe('singleSelect', () => {
  it('accepts one SELECT or WITH query, with or without a semicolon', () => {
    assert.equal(singleSelect('SELECT * FROM EMP;'), 'SELECT * FROM EMP');
    assert.equal(singleSelect('  with t as (select 1) select * from t'), 'with t as (select 1) select * from t');
    assert.equal(singleSelect('(SELECT 1) UNION (SELECT 2)'), '(SELECT 1) UNION (SELECT 2)');
  });
  it('rejects other statements, several statements and empty input', () => {
    for (const sql of ['', '-- note', 'DELETE FROM EMP', 'SELECT 1; DELETE FROM EMP', 'UPDATE EMP SET SAL = 0', "SELECT 'x"]) {
      assert.throws(() => singleSelect(sql), AnswerError, sql);
    }
  });
});

describe('worksheet validation', () => {
  const question = { prompt: 'List employees', database: 'prac_school', referenceSql: 'SELECT * FROM EMP' };

  it('normalises a valid worksheet', () => {
    const ws = validateWorksheet({ title: ' Practical 1 ', questions: [question, { ...question, id: 7, orderMatters: true }] });
    assert.equal(ws.title, 'Practical 1');
    assert.deepEqual(ws.questions.map((q) => [q.id, q.position, q.orderMatters]), [[null, 1, false], [7, 2, true]]);
  });
  it('rejects missing parts, non-practical databases and repeated ids', () => {
    assert.throws(() => validateWorksheet({ title: 'x', questions: [] }), /at least one question/);
    assert.throws(() => validateWorksheet({ title: '', questions: [question] }), /title is required/);
    assert.throws(() => validateWorksheet({ title: 'x', questions: [{ ...question, database: 's_1201' }] }), /prac_/);
    assert.throws(() => validateWorksheet({ title: 'x', questions: [{ ...question, prompt: ' ' }] }), /Question 1 text/);
    assert.throws(
      () => validateWorksheet({ title: 'x', questions: [{ ...question, id: 3 }, { ...question, id: 3 }] }),
      /repeats/,
    );
  });
  it('checks the retention period', () => {
    assert.equal(validateRetentionDays(30), 30);
    for (const bad of [0, -1, 1.5, '30', 4000]) assert.throws(() => validateRetentionDays(bad));
  });
});

describe('toCsv', () => {
  it('quotes where needed and defuses spreadsheet formulas', () => {
    assert.equal(toCsv([['Roll', 'Name'], ['1', 'Rao, "Ravi"'], ['2', '=1+1'], ['3', null]]),
      'Roll,Name\r\n1,"Rao, ""Ravi"""\r\n2,\'=1+1\r\n3,\r\n');
  });
});
