-- Sample practical database with the STUDENT / EMP / DEPT tables used in CBSE
-- Class XI and XII Informatics Practices and Computer Science textbooks.
-- Paste this into "Practical databases" on the teacher page and press Run.
-- Every student can then query it (read-only), for example:
--   SELECT ENAME, SAL FROM prac_school.EMP WHERE DEPTNO = 10;

CREATE DATABASE prac_school;
USE prac_school;

CREATE TABLE DEPT (
  DEPTNO   INT PRIMARY KEY,
  DNAME    VARCHAR(20) NOT NULL,
  LOC      VARCHAR(20)
);

INSERT INTO DEPT (DEPTNO, DNAME, LOC) VALUES
  (10, 'ACCOUNTING', 'MUMBAI'),
  (20, 'RESEARCH',   'DELHI'),
  (30, 'SALES',      'CHENNAI'),
  (40, 'OPERATIONS', 'KOLKATA');

CREATE TABLE EMP (
  EMPNO    INT PRIMARY KEY,
  ENAME    VARCHAR(20) NOT NULL,
  JOB      VARCHAR(15),
  MGR      INT,
  HIREDATE DATE,
  SAL      DECIMAL(9,2),
  COMM     DECIMAL(9,2),
  DEPTNO   INT,
  FOREIGN KEY (DEPTNO) REFERENCES DEPT (DEPTNO)
);

INSERT INTO EMP (EMPNO, ENAME, JOB, MGR, HIREDATE, SAL, COMM, DEPTNO) VALUES
  (7839, 'RAJESH',  'PRESIDENT', NULL, '2011-11-17', 150000.00, NULL,     10),
  (7698, 'MEENA',   'MANAGER',   7839, '2012-05-01',  85000.00, NULL,     30),
  (7782, 'ANIL',    'MANAGER',   7839, '2012-06-09',  80000.00, NULL,     10),
  (7566, 'SUNITA',  'MANAGER',   7839, '2012-04-02',  82000.00, NULL,     20),
  (7788, 'VIKRAM',  'ANALYST',   7566, '2015-12-09',  60000.00, NULL,     20),
  (7902, 'FARHAN',  'ANALYST',   7566, '2013-12-03',  60000.00, NULL,     20),
  (7369, 'PRIYA',   'CLERK',     7902, '2016-12-17',  25000.00, NULL,     20),
  (7499, 'ARJUN',   'SALESMAN',  7698, '2014-02-20',  40000.00, 3000.00,  30),
  (7521, 'KAVYA',   'SALESMAN',  7698, '2014-02-22',  38000.00, 5000.00,  30),
  (7654, 'ROHAN',   'SALESMAN',  7698, '2014-09-28',  38000.00, 14000.00, 30),
  (7844, 'NEHA',    'SALESMAN',  7698, '2014-09-08',  42000.00, 0.00,     30),
  (7876, 'KARAN',   'CLERK',     7788, '2017-01-12',  27000.00, NULL,     20),
  (7900, 'POOJA',   'CLERK',     7698, '2013-12-03',  26000.00, NULL,     30),
  (7934, 'SAMEER',  'CLERK',     7782, '2015-01-23',  30000.00, NULL,     10);

CREATE TABLE STUDENT (
  ROLLNO   INT PRIMARY KEY,
  NAME     VARCHAR(30) NOT NULL,
  CLASS    VARCHAR(5),
  GENDER   CHAR(1),
  DOB      DATE,
  MARKS    DECIMAL(5,2),
  STREAM   VARCHAR(15),
  CITY     VARCHAR(20)
);

INSERT INTO STUDENT (ROLLNO, NAME, CLASS, GENDER, DOB, MARKS, STREAM, CITY) VALUES
  (1,  'Aarav Sharma',   'XII-A', 'M', '2008-04-12', 91.50, 'Science',    'Delhi'),
  (2,  'Diya Patel',     'XII-A', 'F', '2008-07-23', 88.00, 'Science',    'Ahmedabad'),
  (3,  'Ishaan Verma',   'XII-B', 'M', '2008-01-30', 76.25, 'Commerce',   'Lucknow'),
  (4,  'Ananya Iyer',    'XII-B', 'F', '2008-11-05', 94.75, 'Commerce',   'Chennai'),
  (5,  'Kabir Singh',    'XII-C', 'M', '2008-03-18', 67.00, 'Humanities', 'Chandigarh'),
  (6,  'Saanvi Reddy',   'XII-A', 'F', '2008-09-09', 82.50, 'Science',    'Hyderabad'),
  (7,  'Vihaan Gupta',   'XI-A',  'M', '2009-05-14', 73.00, 'Science',    'Delhi'),
  (8,  'Myra Kapoor',    'XI-B',  'F', '2009-02-27', 89.25, 'Commerce',   'Mumbai'),
  (9,  'Reyansh Nair',   'XI-C',  'M', '2009-08-01', NULL,  'Humanities', 'Kochi'),
  (10, 'Aditi Joshi',    'XI-A',  'F', '2009-12-20', 95.00, 'Science',    'Pune'),
  (11, 'Arnav Mehta',    'XI-B',  'M', '2009-06-11', 58.50, 'Commerce',   'Jaipur'),
  (12, 'Kiara Das',      'XI-C',  'F', '2009-10-03', 79.75, 'Humanities', 'Kolkata');
