import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  checkRows,
  decodeText,
  detectDelimiter,
  parseDelimited,
  parseJsonQuestions,
  QuestionFileError,
  readQuestionFile,
  javaTemplateCsv,
  templateCsv,
} from '../src/question-file.js';

const names = ['prac_school', 'prac_shop'];
const opts = { practicalNames: names, defaultDatabase: 'prac_school' };
const rows = (text, d = ',') => parseDelimited(text, d);

test('parses quoted fields with delimiters, quotes and line breaks', () => {
  const parsed = rows('question,answer_sql\r\n"Say ""hi"", then\r\nstop","SELECT 1;"\r\nnext,SELECT 2\r\n');
  assert.deepEqual(parsed.map((r) => r.cells), [
    ['question', 'answer_sql'],
    ['Say "hi", then\nstop', 'SELECT 1;'],
    ['next', 'SELECT 2'],
  ]);
  assert.deepEqual(parsed.map((r) => r.line), [1, 2, 4]);
});

test('reports an unclosed quote with its line', () => {
  assert.throws(() => rows('a,b\n"oops,1\n'), /Line 2 has a quote/);
});

test('detects tab, semicolon and comma delimiters', () => {
  assert.equal(detectDelimiter('question\tdatabase\tanswer_sql\n'), '\t');
  assert.equal(detectDelimiter('question;database;answer_sql\na,b;c'), ';');
  assert.equal(detectDelimiter('"a;b",database,answer_sql'), ',');
});

test('decodes UTF-8 with BOM, UTF-16 and Windows-1252', () => {
  assert.equal(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 0x61])), 'a');
  assert.equal(decodeText(new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x62, 0x00])), 'ab');
  assert.equal(decodeText(new Uint8Array([0x63, 0x61, 0x66, 0xe9])), 'café');
});

test('maps headers by alias, in any order, and checks every row', () => {
  const text = [
    'No.,SQL,Question Text,DB,Order,Marks',
    '1,SELECT * FROM STUDENT;,Show students,prac_school,,2',
    '2,SELECT 1,Sorted,PRAC_SHOP,Yes,1',
    '3,,No answer,prac_school,no,1',
    '4,SELECT 1,Bad db,school,no,1',
    '5,SELECT 1,Missing db,prac_gone,no,1',
    '6,SELECT 1,Odd order,,maybe,1',
    '7,SELECT 2,show STUDENTS,,,1',
    ',,,,,',
  ].join('\n');
  const { questions, warnings } = checkRows(rows(text), opts);
  assert.equal(questions.length, 7);
  assert.deepEqual(warnings, ['These columns are not used and were skipped: "Marks"']);
  const [a, b, c, d, e, f, g] = questions;
  assert.deepEqual(a, {
    line: 2, kind: 'select', prompt: 'Show students', database: 'prac_school', usedDefault: false,
    referenceSql: 'SELECT * FROM STUDENT;', orderMatters: false, errors: [], duplicateOf: undefined,
  });
  assert.equal(b.database, 'prac_shop');
  assert.equal(b.orderMatters, true);
  assert.deepEqual(c.errors, ['the answer query is empty']);
  assert.match(d.errors[0], /not a practical database name/);
  assert.deepEqual(e.errors, ['the practical database prac_gone does not exist']);
  assert.equal(f.database, 'prac_school');
  assert.equal(f.usedDefault, true);
  assert.deepEqual(f.errors, ['order_matters must be yes or no, not "maybe"']);
  assert.equal(g.errors.length, 0);
  assert.equal(g.duplicateOf, 2);
});

test('requires the question and answer columns', () => {
  assert.throws(() => checkRows(rows('question,database\nq,prac_school'), opts), /Could not find answer_sql/);
  assert.throws(() => checkRows(rows('Show students,SELECT 1'), opts), /Could not find question and answer_sql/);
  assert.throws(() => checkRows(rows('question,answer_sql\n'), opts), /no questions/);
  assert.throws(() => checkRows(rows(''), opts), QuestionFileError);
});

test('enforces length limits', () => {
  const long = 'x'.repeat(1001);
  const { questions } = checkRows(rows(`question,answer_sql\n${long},SELECT 1`), opts);
  assert.match(questions[0].errors[0], /1001 characters; at most 1000/);
});

test('without a database column every row uses the default', () => {
  const { questions, warnings } = checkRows(rows('question,answer_sql\nq,SELECT 1'), opts);
  assert.equal(questions[0].database, 'prac_school');
  assert.match(warnings[0], /no database column; every question uses prac_school/);
  const none = checkRows(rows('question,answer_sql\nq,SELECT 1'), { practicalNames: [], defaultDatabase: '' });
  assert.deepEqual(none.questions[0].errors, ['no database: create a practical database first']);
});

test('reads JSON lists and { title, questions }', () => {
  const list = parseJsonQuestions(JSON.stringify([
    { question: 'A', answer_sql: 'SELECT 1', order_matters: true },
    { prompt: 'B', referenceSql: 'SELECT 2', database: 'prac_shop' },
    'oops',
  ]));
  const { questions } = checkRows(list.rows, opts);
  assert.equal(questions.length, 3);
  assert.equal(questions[0].orderMatters, true);
  assert.equal(questions[0].database, 'prac_school');
  assert.equal(questions[1].database, 'prac_shop');
  assert.equal(questions[1].prompt, 'B');
  assert.match(questions[2].errors[0], /not an object/);
  const wrapped = parseJsonQuestions(JSON.stringify({ title: 'Practical 4', questions: [{ question: 'A', answer: 'SELECT 1' }] }));
  assert.equal(wrapped.title, 'Practical 4');
  assert.throws(() => parseJsonQuestions('{"questions": 3}'), /must be a list/);
  assert.throws(() => parseJsonQuestions('[{'), /not valid/);
});

test('the CSV template reads back cleanly', () => {
  const { questions } = checkRows(rows(templateCsv(names).replace(/^﻿/, '')), opts);
  assert.equal(questions.length, 5);
  assert.ok(questions.every((q) => q.errors.length === 0));
  assert.deepEqual(questions.map((q) => q.kind), ['select', 'select', 'select', 'change', 'change']);
  assert.deepEqual([questions[3].database, questions[4].database], [names[0], null]);
});

test('reads the question type, and "empty" as the starting database of a change question', () => {
  const text = [
    'question,database,answer_sql,order_matters,type',
    'Add a column,prac_school,ALTER TABLE T ADD C INT,yes,DDL',
    'Make a table,empty,CREATE TABLE T (A INT),,change',
    'Look,empty,SELECT 1,,select',
    'Odd,prac_school,SELECT 1,,drop',
  ].join('\n');
  const [change, fromEmpty, selectEmpty, odd] = checkRows(rows(text), opts).questions;
  assert.deepEqual([change.kind, change.database, change.orderMatters, change.errors], ['change', 'prac_school', false, []]);
  assert.deepEqual([fromEmpty.kind, fromEmpty.database, fromEmpty.errors], ['change', null, []]);
  assert.deepEqual(selectEmpty.errors, ['a select question needs a practical database to run in']);
  assert.deepEqual(odd.errors, ['type must be select, change or java, not "drop"']);
});

function fakeFile(name, content) {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  return { name, size: bytes.length, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
}

test('readQuestionFile picks the reader by extension', async () => {
  const csv = await readQuestionFile(fakeFile('Practical_4.csv', 'question;answer_sql\nq;SELECT 1'));
  assert.equal(csv.title, 'Practical 4');
  assert.equal(csv.lineLabel, 'Line');
  assert.deepEqual(csv.rows[1].cells, ['q', 'SELECT 1']);
  const tsv = await readQuestionFile(fakeFile('q.tsv', 'question\tanswer_sql\nq, with comma\tSELECT 1'));
  assert.deepEqual(tsv.rows[1].cells, ['q, with comma', 'SELECT 1']);
  const json = await readQuestionFile(fakeFile('q.json', '{"title":"T","questions":[]}'));
  assert.equal(json.title, 'T');
  await assert.rejects(readQuestionFile(fakeFile('old.xls', 'x')), /Save the file as "Excel Workbook/);
  await assert.rejects(readQuestionFile(fakeFile('a.pdf', 'x')), /Choose an .xlsx/);
  await assert.rejects(readQuestionFile(fakeFile('a.csv', '')), /empty/);
});

test('reads Java questions with four tests, match and starter code', () => {
  const text = [
    'question,type,answer_program,starter_code,match,test1,test2,test3,test4',
    'Factorial,java,class F {},"class F {\r\n}",last line,5,"1\r\n2",,10',
    'Even,Java,class E {},,,4,7,0,-3',
    'Bad,java,,,sometimes,1,2,3,4',
    'Mixed,select,SELECT 1,,,,,,',
  ].join('\n');
  const { questions, warnings } = checkRows(rows(text), opts);
  assert.deepEqual(warnings, []);
  const [fact, even, bad, mixed] = questions;
  assert.deepEqual(fact, {
    line: 2, kind: 'java', prompt: 'Factorial', database: null, usedDefault: false, referenceSql: 'class F {}',
    orderMatters: false, errors: [], duplicateOf: undefined,
    tests: ['5', '1\n2', '', '10'], match: 'last-line', starter: 'class F {\n}',
  });
  assert.deepEqual([even.match, even.starter, even.errors], ['exact', null, []]);
  assert.deepEqual(bad.errors, ['the answer program is empty', 'match must be exact or last line, not "sometimes"']);
  assert.deepEqual(mixed.errors, ['a worksheet has either Java or SQL questions; this file starts with Java ones']);
});

test('a Java question needs all four test columns', () => {
  const { questions } = checkRows(rows('question,type,program,test1,test2\nQ,java,class A {},1,2'), opts);
  assert.deepEqual(questions[0].errors, ['a Java question needs the columns test1 to test4 (missing: test3, test4)']);
});

test('reads Java questions from JSON with a list of tests', () => {
  const list = parseJsonQuestions(JSON.stringify([{ question: 'A', type: 'java', program: 'class A {}', tests: ['1', '2', '3', '4'] }]));
  const [q] = checkRows(list.rows, opts).questions;
  assert.deepEqual([q.kind, q.tests, q.errors], ['java', ['1', '2', '3', '4'], []]);
});

test('the Java CSV template reads back cleanly', () => {
  const { questions, warnings } = checkRows(rows(javaTemplateCsv().replace(/^\uFEFF/, '')), opts);
  assert.deepEqual(warnings, []);
  assert.equal(questions.length, 3);
  assert.ok(questions.every((q) => q.kind === 'java' && q.errors.length === 0 && q.tests.length === 4), JSON.stringify(questions));
  assert.equal(questions[0].match, 'last-line');
  assert.match(questions[0].starter, /Read n/);
});
