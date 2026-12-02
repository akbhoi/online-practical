import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compareSummaries, summarizeResult } from '../src/answer-check.js';
import { AnswerError, singleSelect } from '../src/answer-runner.js';
import { toCsv, validateRetentionDays, validateWorksheet } from '../src/progress.js';
import { compareStates, rowsDigest } from '../src/table-state.js';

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

describe('questions that change tables', () => {
  const column = (type, extra = {}) => ({ type, nullable: true, default: null, autoIncrement: false, ...extra });
  const table = (overrides = {}) => ({
    columns: { id: column('int', { nullable: false }), title: column('varchar(30)') },
    primaryKey: ['id'],
    unique: [],
    foreignKeys: [],
    rowCount: 1,
    tooLarge: false,
    rowsHash: rowsDigest([['1', 'SQL']]),
    ...overrides,
  });
  const state = (tables) => ({ tables });

  it('accepts the same tables whatever order rows were inserted in', () => {
    const a = table({ rowCount: 2, rowsHash: rowsDigest([['1', 'A'], ['2', 'B']]) });
    const b = table({ rowCount: 2, rowsHash: rowsDigest([['2', 'B'], ['1', 'A']]) });
    assert.deepEqual(compareStates(state({ book: a }), state({ book: b })), { correct: true, reason: null });
  });
  it('names the first difference', () => {
    const expected = state({ book: table() });
    const cases = [
      [state({}), 'Table book does not exist'],
      [state({ book: table(), temp: table() }), 'Table temp should not be there'],
      [state({ book: table({ columns: { id: column('int', { nullable: false }) } }) }), 'Table book: column title is missing'],
      [state({ book: table({ columns: { ...table().columns, title: column('char(30)') } }) }), 'Table book: column title has the wrong data type (char(30))'],
      [state({ book: table({ columns: { ...table().columns, id: column('int') } }) }), 'Table book: column id should not allow NULL (NOT NULL)'],
      [state({ book: table({ columns: { ...table().columns, title: column('varchar(30)', { default: 'x' }) } }) }), 'Table book: column title has the wrong DEFAULT value'],
      [state({ book: table({ primaryKey: [] }) }), 'Table book has no primary key'],
      [state({ book: table({ unique: ['title'] }) }), 'Table book: the UNIQUE constraints are not right'],
      [state({ book: table({ rowCount: 0, rowsHash: rowsDigest([]) }) }), 'Table book: 0 row(s) instead of 1'],
      [state({ book: table({ rowsHash: rowsDigest([['1', 'XML']]) }) }), 'Table book: right number of rows but different values'],
    ];
    for (const [actual, reason] of cases) assert.deepEqual(compareStates(expected, actual), { correct: false, reason });
  });
  it('validates the question type and lets a change question start from an empty database', () => {
    const { questions } = validateWorksheet({
      title: 'T',
      questions: [
        { prompt: 'a', database: 'prac_x', referenceSql: 'SELECT 1' },
        { kind: 'change', prompt: 'b', database: null, referenceSql: 'CREATE TABLE T (A INT)', orderMatters: true },
      ],
    });
    assert.deepEqual(questions.map((x) => [x.kind, x.database, x.orderMatters]), [['select', 'prac_x', false], ['change', null, false]]);
    assert.throws(() => validateWorksheet({ title: 'T', questions: [{ kind: 'drop', prompt: 'a', database: 'prac_x', referenceSql: 'x' }] }), /question type/);
    assert.throws(() => validateWorksheet({ title: 'T', questions: [{ prompt: 'a', database: null, referenceSql: 'SELECT 1' }] }), /database is required/);
    assert.throws(
      () => validateWorksheet({ title: 'T', questions: [{ kind: 'change', prompt: 'a', database: null, referenceSql: 'DROP DATABASE prac_x' }] }),
      /leave out "DROP DATABASE prac_x"/,
    );
  });
});
