import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactSql, formatCode } from '../src/format.js';

test('a short SQL statement stays on one line, with keyword case kept', async () => {
  assert.equal(await formatCode('sql', 'select  *   from student where marks>50;'), 'select * from student where marks > 50;');
  assert.equal(await formatCode('sql', 'SELECT name FROM Student'), 'SELECT name FROM Student');
});

test('each SQL statement goes on its own line', async () => {
  assert.equal(
    await formatCode('sql', "insert into t values(1,'a');insert into t values(2,'b');"),
    "insert into t values (1, 'a');\ninsert into t values (2, 'b');",
  );
});

test('CREATE TABLE that fits on one line has no spaces inside its brackets', async () => {
  assert.equal(
    await formatCode('sql', 'create table t(id int primary key,name varchar(20))'),
    'create table t (id int primary key, name varchar(20))',
  );
});

test('a long SQL statement is laid out clause by clause', async () => {
  const text = "select name, marks, city from student where marks > 50 and city = 'Delhi' order by marks desc;";
  assert.equal(
    await formatCode('sql', text),
    "select\n  name,\n  marks,\n  city\nfrom\n  student\nwhere\n  marks > 50\n  and city = 'Delhi'\norder by\n  marks desc;",
  );
});

test('compactSql keeps strings, semicolons in strings and commented statements as they are', () => {
  assert.equal(compactSql("select\n  'a;  b'\nfrom\n  t;\n\nselect\n  1;"), "select 'a;  b' from t;\nselect 1;");
  assert.equal(compactSql("select\n  'it\\'s;'\nfrom\n  t;"), "select 'it\\'s;' from t;");
  assert.equal(compactSql('-- all rows\nselect\n  *\nfrom\n  t;'), '-- all rows\nselect\n  *\nfrom\n  t;');
});

test('a Java program is indented with 4 spaces', async () => {
  const source = 'public class Main{public static void main(String[] a){int n=5;\nif(n>2){System.out.println(n);}}}';
  assert.equal(
    await formatCode('java', source),
    'public class Main {\n\n    public static void main(String[] a) {\n        int n = 5;\n        if (n > 2) {\n            System.out.println(n);\n        }\n    }\n}',
  );
});

test('code that does not parse is left as typed', async () => {
  assert.equal(await formatCode('java', 'public class Main { void x( {'), null);
  assert.equal(await formatCode('sql', '   '), null);
});

test('Python runs exactly as typed', async () => {
  assert.equal(await formatCode('python', 'x=5\nif x>3:\n  print( x )'), null);
});
