import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseRange, validatePolicy } from '../src/access-policy.js';
import { parseCsv, parseStudentCsv } from '../src/csv.js';
import {
  normalizeClassName,
  normalizeDatabaseChoice,
  normalizeRoll,
  normalizeStudentName,
  ValidationError,
} from '../src/identity.js';
import { hashPassword, verifyPassword } from '../src/passwords.js';
import { RateLimiter } from '../src/rate-limit.js';
import { sign, SignatureVerifier } from '../src/signing.js';
import { leadingKeyword, splitStatements, SqlSplitError } from '../src/sql-split.js';

describe('splitStatements', () => {
  it('splits on semicolons and drops empty statements', () => {
    assert.deepEqual(splitStatements('SELECT 1; SELECT 2;;\n  ;'), ['SELECT 1', 'SELECT 2']);
  });
  it('keeps semicolons inside strings, identifiers and comments', () => {
    const sql = "INSERT INTO t VALUES ('a;b', \"c;d\"); SELECT `x;y` FROM t -- c;\n; /* ; */ SELECT 'it''s; ok'";
    assert.deepEqual(splitStatements(sql), [
      "INSERT INTO t VALUES ('a;b', \"c;d\")",
      'SELECT `x;y` FROM t -- c;',
      "/* ; */ SELECT 'it''s; ok'",
    ]);
  });
  it('handles backslash escapes in strings', () => {
    assert.deepEqual(splitStatements("SELECT 'a\\'; b'; SELECT 2"), ["SELECT 'a\\'; b'", 'SELECT 2']);
  });
  it('treats --x as not a comment, like MySQL', () => {
    assert.deepEqual(splitStatements('SELECT 5--1; SELECT 2'), ['SELECT 5--1', 'SELECT 2']);
  });
  it('drops comment-only statements', () => {
    assert.deepEqual(splitStatements('-- just a note\n# another\n/* block */'), []);
  });
  it('reports unclosed quotes and comments', () => {
    assert.throws(() => splitStatements("SELECT 'abc"), SqlSplitError);
    assert.throws(() => splitStatements('SELECT 1 /* open'), SqlSplitError);
  });
  it('rejects DELIMITER with a helpful message', () => {
    assert.throws(() => splitStatements('DELIMITER //'), /not needed/);
  });
  it('finds the leading keyword', () => {
    assert.equal(leadingKeyword('  /* c */ (select 1) union (select 2)'), 'SELECT');
    assert.equal(leadingKeyword('-- x\nuse db'), 'USE');
  });
});

describe('student CSV', () => {
  it('parses quoted fields and CRLF', () => {
    assert.deepEqual(parseCsv('a,"b,""c"""\r\nd,e\r\n'), [['a', 'b,"c"'], ['d', 'e']]);
  });
  it('skips a header and normalises usernames', () => {
    const rows = parseStudentCsv('Roll No,Password,Name\n1201,secret1,Asha\nA12,secret2\n', { maxStudents: 10 });
    assert.deepEqual(rows, [
      { line: 2, username: '1201', display: '1201', password: 'secret1', name: 'Asha', className: null },
      { line: 3, username: 'a12', display: 'A12', password: 'secret2', name: null, className: null },
    ]);
  });
  it('reads columns in header order, with class and blank passwords', () => {
    const rows = parseStudentCsv('Class,Name,Username,Password\nXII  A,Asha  Rao,12a01,\n,,12a02,secret2\n', {
      maxStudents: 10,
    });
    assert.deepEqual(rows, [
      { line: 2, username: '12a01', display: '12a01', password: null, name: 'Asha Rao', className: 'XII A' },
      { line: 3, username: '12a02', display: '12a02', password: 'secret2', name: null, className: null },
    ]);
  });
  it('takes the class as the fourth column without a header', () => {
    const [row] = parseStudentCsv('7,secret7,Ravi,XI-B\n', { maxStudents: 10 });
    assert.equal(row.className, 'XI-B');
  });
  it('rejects unknown and missing header columns', () => {
    assert.throws(
      () => parseStudentCsv('username,colour\n1,red\n', { maxStudents: 10 }),
      (error) => {
        assert.match(error.details.join('\n'), /no password column/);
        assert.match(error.details.join('\n'), /unknown column "colour"/);
        return true;
      },
    );
  });
  it('reports every problem with line numbers', () => {
    assert.throws(
      () => parseStudentCsv('1,short\n2,longenough\n2,again123\nbad roll,password1\n3\n', { maxStudents: 10 }),
      (error) => {
        assert.equal(error.details.length, 4);
        assert.match(error.details[0], /^Line 1: password/);
        assert.match(error.details[1], /^Line 3: username 2 already appears on line 2/);
        assert.match(error.details[2], /^Line 4: Username must be/);
        assert.match(error.details[3], /^Line 5: expected/);
        return true;
      },
    );
  });
  it('enforces the maximum class size', () => {
    assert.throws(
      () => parseStudentCsv('1,secret1\n2,secret2\n', { maxStudents: 1 }),
      (error) => /more than 1 students/.test(error.details.join('\n')),
    );
  });
});

describe('student and class names', () => {
  it('tidies spaces and accepts names in any script', () => {
    assert.equal(normalizeStudentName('  Asha   Rao ', { strict: true }), 'Asha Rao');
    assert.equal(normalizeStudentName("R. K. D'Souza-Pai", { strict: true }), "R. K. D'Souza-Pai");
    assert.equal(normalizeStudentName('अनुराग शर्मा', { strict: true }), 'अनुराग शर्मा');
  });
  it('holds names students type to stricter rules', () => {
    for (const bad of ['', ' ', 'A', '1234', 'Asha<script>', '-Asha', 'x'.repeat(101), 42]) {
      assert.throws(() => normalizeStudentName(bad, { strict: true }), ValidationError, String(bad));
    }
    assert.equal(normalizeStudentName('Asha (monitor)'), 'Asha (monitor)');
    assert.throws(() => normalizeStudentName('Asha\u0000'), ValidationError);
  });
  it('validates class names', () => {
    assert.equal(normalizeClassName(' XII   A '), 'XII A');
    for (const bad of ['', '  ', 'x'.repeat(51), null]) assert.throws(() => normalizeClassName(bad), ValidationError);
  });
});

describe('roll numbers', () => {
  it('allows only letters and digits', () => {
    assert.equal(normalizeRoll(' 12AB '), '12ab');
    for (const bad of ['', '12 3', "1'; DROP", 'a_b', 'x'.repeat(21), 42]) {
      assert.throws(() => normalizeRoll(bad));
    }
  });
});

describe('database choice', () => {
  it('accepts plain identifiers, lower-cased, and nothing else', () => {
    assert.equal(normalizeDatabaseChoice(undefined), null);
    assert.equal(normalizeDatabaseChoice(null), null);
    assert.equal(normalizeDatabaseChoice('Prac_School'), 'prac_school');
    for (const bad of ['', 'a b', 'a`b', 'x;drop', 'a'.repeat(65), 5, {}]) {
      assert.throws(() => normalizeDatabaseChoice(bad), /database must be/);
    }
  });
});

describe('network ranges', () => {
  it('normalises addresses and ranges', () => {
    assert.equal(parseRange('203.0.113.7'), '203.0.113.7/32');
    assert.equal(parseRange(' 2001:DB8::/48 '), '2001:db8::/48');
    assert.throws(() => parseRange('203.0.113.0/33'));
    assert.throws(() => parseRange('school'));
  });
  it('refuses to enable the restriction with no ranges', () => {
    assert.throws(() => validatePolicy({ restrictToAllowedNetworks: true, allowedRanges: [' '] }), /at least one/);
    assert.deepEqual(validatePolicy({ restrictToAllowedNetworks: false, allowedRanges: [] }), {
      restrictToAllowedNetworks: false,
      allowedRanges: [],
    });
  });
});

describe('passwords', () => {
  it('verifies scrypt hashes', async () => {
    const hash = await hashPassword('correct horse');
    assert.match(hash, /^scrypt\$32768\$8\$1\$/);
    assert.equal(await verifyPassword('correct horse', hash), true);
    assert.equal(await verifyPassword('wrong horse', hash), false);
  });
});

describe('request signatures', () => {
  const secret = 's'.repeat(40);
  it('accepts a fresh signature once and rejects replays, tampering and old timestamps', () => {
    let now = 1_800_000_000_000;
    const verifier = new SignatureVerifier(secret, () => now);
    const timestamp = String(now);
    const signature = sign(secret, timestamp, 'POST', '/v1/x', '{"a":1}');
    const request = { timestamp, signature, method: 'POST', path: '/v1/x', body: '{"a":1}' };
    assert.equal(verifier.verify(request), null);
    assert.equal(verifier.verify(request), 'replayed request');
    assert.equal(verifier.verify({ ...request, body: '{"a":2}' }), 'signature mismatch');
    now += 120000;
    assert.match(verifier.verify({ ...request, signature: sign(secret, timestamp, 'POST', '/v1/y', '') }), /window/);
    verifier.close();
  });
});

describe('rate limiter', () => {
  it('blocks after the limit until the window passes', () => {
    let now = 0;
    const limiter = new RateLimiter({ limit: 2, windowMs: 1000, now: () => now });
    assert.equal(limiter.hit('k'), 0);
    assert.equal(limiter.hit('k'), 0);
    assert.equal(limiter.blocked('k'), 1);
    assert.equal(limiter.hit('k'), 1);
    now = 1000;
    assert.equal(limiter.hit('k'), 0);
    limiter.close();
  });
});
