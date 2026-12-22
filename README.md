# Practical

A web-based practical console for CBSE Class XI/XII Computer Science and
Informatics Practices students, covering **SQL (MySQL)**, **Java** and
**Python**.

* **SQL** replaces the MySQL terminal in practical sessions with a page that
  has a syntax-coloured SQL box, results shown as tables, errors in red, and
  the same wording as the `mysql` client ("Query OK, 1 row affected", "3 rows
  in set"). Every student works in their own real MySQL 8 database, so the
  syntax and behaviour match the syllabus exactly.
* **Java** gives each student a Java box with an Input box for `Scanner`:
  programs are compiled and run on the lab server in a sandbox, with javac's
  own errors.
* **Python** works like Java: a Python box with an Input box for `input()`,
  run on the lab server in the same sandbox, with Python's own error
  messages.

SQL and Java code is tidied automatically every time it runs: SQL with
[sql-formatter](https://github.com/sql-formatter-org/sql-formatter) (a
statement that fits on one line stays on one line), Java with
[Prettier](https://prettier.io) and
[prettier-plugin-java](https://github.com/jhipster/prettier-java) (4-space
indent). Only spacing and line breaks change, never keyword or name case, and
code with a syntax error runs exactly as typed so MySQL or javac can report
it. Ctrl+Z undoes the formatting.

![Student console](docs/screenshots/console.png)

Setup instructions are in **[docs/SETUP.md](docs/SETUP.md)**.

## How it works

```
 Browser ──HTTPS──▶ Cloudflare Pages      static page (sql.example.com)
    │
    └──HTTPS──▶ Cloudflare Worker          sessions, CSRF/origin checks (sql-api.example.com)
                     │  Access service token + HMAC-signed request
                     ▼
              Cloudflare Tunnel ──outbound only──▶ GCP e2-small VM, asia-south1
                                                   ├─ query gateway (Node.js, 127.0.0.1:8080)
                                                   ├─ Java runner (Java and Python, Unix socket only)
                                                   └─ MySQL 8 (Unix socket only, no TCP port)
```

* **Students** log in with the username and password the teacher gave them;
  only the teacher can change either. The gateway checks the
  password (scrypt hash) and the Worker issues a signed, HttpOnly session
  cookie. The **teacher password** is a Worker secret checked by the Worker,
  so the teacher can log in and power the VM on while it is off. The teacher
  login is protected by a Cloudflare Turnstile check and limited to 5 tries a
  minute per IP address.
* **Each student has their own MySQL user (`stu_<id>`) and database
  (`s_<id>`)**, where `<id>` is their username when the account was made; it
  stays the same if the teacher later renames them. The gateway runs a
  student's SQL while connected as that student's MySQL user, so MySQL itself
  enforces that nobody can read or change another student's data. Students
  can also create extra databases named `s_<id>_<anything>`, so
  `CREATE DATABASE` lessons work.
* **Classes.** Each student belongs to a class (or none), and a practical is
  started for one class, so several classes can run practicals at once. The
  class comes from the student CSV (a `class` column) or from **Edit** in the
  student list, and the teacher page can show one class at a time.
* **Practical databases** (`prac_<name>`) are created by the teacher from an
  SQL box on the teacher page. Every student can read them but not change
  them (one wildcard `GRANT SELECT` per student, so databases the teacher adds
  later are covered too), and picks the database to work in from a list in
  the console. The teacher's SQL runs as its own MySQL account,
  `console_teacher`, which can only touch `prac_*` databases.
* **Limits:** a 10 s statement limit (MySQL `max_execution_time` plus a
  gateway watchdog that kills anything else that runs too long), per-account
  MySQL resource limits, a 20 MB storage quota per student, rate limits, and
  at most 500 rows returned per result.
* **The teacher page** (`/teacher.html`) has five tabs:
  * **Practical session**: start, stop, resume and delete a practical for
    a class, and follow it live.
  * **Worksheets**: write SQL and Java worksheets, or import their questions
    from a file.
  * **Students**: add classes, import students from a CSV (username,
    password, name, class), edit or delete them, and reset a student's database (or a whole
    class's) to empty.
  * **Practical databases**: create the `prac_*` databases from an SQL box.
  * **Settings**: "school network only", how long history is kept, and **New
    season**, which deletes the data of a class or every student but keeps
    their logins for new students.

  The open tab is kept in the address (`#students`, `#worksheets`, ...), so a
  reload returns to it.
* **Progress tracking.** The teacher starts a practical session with a
  worksheet; students pick a question from numbered tiles (green when done),
  see it in large type above their SQL box, and press Run: a SELECT for the
  question is checked straight away, and when it is right a Submit button
  saves it and moves on to the next question. An answer counts as correct when it returns the same
  rows as the teacher's answer query, so any correct SQL scores. Students see
  ✓ or ✗ (with the reason, e.g. "2 column(s) instead of 1") straight away and
  can try again; they never see the teacher's query. Questions open one at a
  time: the next unlocks only when the previous answer is correct. The teacher gets a live
  class view (who is working, stuck or idle, plus a students × questions
  grid), each student's answers and full
  query history, and a CSV download at the end of class. History is kept in a
  small table on the VM's MySQL and purged after a retention period the
  teacher sets (90 days by default).

  ![Live class view](docs/screenshots/progress.png)
* **Stop and resume.** The teacher presses **Stop practical** when the period
  ends, whether or not the class has finished. Students go back to free
  practice, and nobody can check or submit until the teacher picks the
  practical under **Show** and presses **Resume practical**, the next day or
  later. Students then carry on with their answers, their place in the
  worksheet and their workspace tables. A stopped practical leaves its class
  free for another one (only one runs per class at a time), and queries run
  while it is stopped are not counted in it. Workspaces are removed a year
  after the stop, because they count towards the storage quota; a practical
  resumed after that gives each student their tables as they were at the
  start of the question they are on. **Delete practical** removes a stopped
  practical with its answers and marks for good.

  ![Stopped practical on the teacher page](docs/screenshots/stopped-teacher.png)
* **Questions where students change tables (DDL and DML).** A worksheet
  question can be of type *change tables* instead of *SELECT*: the teacher
  writes the statements that make the change (`CREATE TABLE`, `ALTER TABLE`,
  `INSERT`, `UPDATE`, `DELETE`, `DROP TABLE`) and picks the practical
  database students start from, or an empty one. Each student works in their
  own workspace database, `s_<id>_p<practical>_q<question>`, a full copy of
  the starting database (rows, keys and foreign keys) made when the question
  opens, so nobody can change the practical database or another student's
  work. Every run in the workspace is checked straight away by comparing the
  student's tables with the tables the teacher's statements produce: table
  names, column names and types, NOT NULL, DEFAULT, AUTO_INCREMENT, primary,
  unique and foreign keys, and the rows in any order (column order, plain
  indexes, CHECK constraints, views and triggers are not compared). The
  student sees the first difference, e.g. "Table item: column qty should not
  allow NULL". Questions that start from the same database carry on in the
  same workspace in order, so question 2 can insert into the table question 1
  created, and **Reset** puts the workspace back to how it was at the start of
  the current question. The teacher's statements run on hidden copies
  (`s__ref_…`) as a MySQL account, `console_reference`, that can only change
  those copies and read practicals; the gateway creates it at startup.
  Workspaces are kept for a year after the practical is stopped, or until
  it is deleted; a student's saved answer is
  the statements they ran since their last reset.
* **Bulk question import.** Instead of typing questions one by one, the
  teacher can write them in Excel (or have an AI tool generate them) and add
  them to a worksheet from an `.xlsx`, `.csv`, tab-separated `.tsv`/`.txt` or
  `.json` file. The worksheet editor offers an Excel and a CSV template with
  the columns `question`, `database`, `answer_sql`, `order_matters` and `type`
  (`select`, or `change` for a question that changes tables, whose `database`
  may be `empty`); header
  names are matched loosely (`Question Text`, `DB`, `Answer SQL` all work) and
  extra columns are skipped. Every row is checked in the browser and shown in
  a preview with the problems in each row; the good rows are added to the
  worksheet, and saving it runs every answer query as usual. A JSON file is a
  list of objects with the same keys, or `{ "title": ..., "questions": [...] }`.
* **Live updates.** Pages change by themselves, without a reload: students
  see a practical start, stop or resume within a second or two, new
  practical databases appear in their Database list, and a name or class the
  teacher changes shows in their header. The teacher's class view updates as
  students submit, and the Students list shows new logins. Every open page
  holds one WebSocket to a Cloudflare Durable Object (`LiveHub`,
  [`worker/src/live.ts`](worker/src/live.ts)). After a change the Worker sends
  the pages that care a hint such as `{"topics":["worksheet"]}`; the page then
  reloads that part through the normal API, so the socket carries no data and
  every permission is still checked by the gateway. The hub runs at the edge,
  so it works while the VM is off. Without the socket (a network that blocks
  WebSockets), pages poll instead: the student page every 10 s, the open
  teacher list every 30 s, the class view every 15 s. A student who sees "the
  lab server is switched off" is let in by themselves once the teacher powers
  it on. Reloads that pages make by themselves do not count as activity for
  the idle power-off.
* **Java practice.** SQL and Java are separate pages (`/` and `/java.html`);
  an **SQL | Java** switch in the middle of the top bar moves between them,
  and SQL is where students land. Login, the name question and "the lab
  server is off" stay on the SQL page, which sends students back to the Java
  page when they came from it. On the Java page
  students write a program with any class name, type what it reads with
  `Scanner` in the Input box and press Run; they see what it printed, javac's
  own compile errors or the exception, like a terminal. Programs are compiled
  and run on the VM by the [Java runner](java-runner/README.md), each run in a
  fresh JVM inside a sandbox with no network and strict time, memory and
  output limits. Java runs go into the same history as queries, marked
  *Java* on the teacher page, and count against the same per-minute limit.
  The gateway finds the runner through `JAVA_RUNNER_SOCKET`; without it the
  Java tab answers that Java is not available.

  ![Java mode](docs/screenshots/java-console.png)
* **Python practice.** A third page, `/python.html`, reached from the same
  switch (now **SQL | Java | Python**). Students write a Python program, type
  what it reads with `input()` in the Input box and press Run; they see what
  it printed or Python's own error message. The [Java runner](java-runner/README.md)
  runs it too (`POST /python/run`): a fresh `python3` per run in the same
  sandbox, with the same limits and queue as Java. Python is run exactly as
  typed (no auto-format, since indentation is part of the program). Runs go
  into the history marked *Python*. There are no Python practicals yet, so
  the page is closed while a practical runs and opens again when it is stopped.

  ![Python mode](docs/screenshots/python-console.png)
* **Java worksheets.** A worksheet question can be *Students write a Java
  program*. The teacher writes a program that answers it, exactly 4 test
  inputs, optional starter code (what the student's Java box starts with),
  and whether students must print **exactly the same output** or only **the
  same last line** (prompts such as `Enter n:` at the start of it do not
  count). Saving runs the teacher's program on every input and shows what it
  printed; that is what students must match. Spaces at the end of a line and
  blank lines at the end never count, and numbers may differ by up to 0.01
  (12.5 matches 12.50). Java questions can be imported from Excel, CSV or JSON
  like SQL ones, with the Java template (columns `question`, `type`,
  `answer_program`, `starter_code`, `match`, `test1` to `test4`). A worksheet is all Java or all SQL. During a Java practical
  students are taken to the Java page, where the question and its test inputs
  (read-only) sit above the Java box. The Input box is hidden: **Run tests**
  (or Ctrl+Enter) runs the program on every test input and marks each one ✓
  or ✗ with what their program printed (never the teacher's output), and
  **Submit** saves a program that passes every test. Once the practical is
  stopped the page is free practice again. Questions open in order, as in SQL
  practicals, and the teacher sees the programs and runs in the same overview.
  After the teacher edits a Java question during a practical, students who
  already submitted it submit again: Java answers are not re-run for the
  whole class.

  ![Java practical](docs/screenshots/java-practical.png)
* **Lab server power control.** The VM only needs to run during school
  hours. The teacher page shows the lab server's state (**on**, **starting**,
  **off**) with a **Power on** / **Power off** button; the Worker starts and
  stops the VM through the Compute Engine API as a service account that can
  only read, start and stop that one VM ([`worker/src/power.ts`](worker/src/power.ts)).
  The VM also powers itself off after 60 minutes with no real activity
  ([`infra/vm/idle-stop.sh`](infra/vm/idle-stop.sh)), and an optional GCP
  schedule powers it off every day at 4:30 PM IST. Students see "the lab
  server is switched off" instead of an error. Without the service account
  key, the power buttons are hidden. Setup is in
  [docs/SETUP.md, step 8](docs/SETUP.md#8-power-control-turning-the-vm-on-and-off-from-the-teacher-page).
* **Light and dark mode.** Every page, the code boxes included (GitHub-style
  colours), follows the device's light or dark setting.
* **The browser never talks to MySQL**, and MySQL does not listen on any
  network port. The VM has no inbound ports except SSH through Google IAP.

### Why a Cloudflare Tunnel and not Hyperdrive

Hyperdrive would let the Worker speak the MySQL protocol directly, but a
Hyperdrive configuration holds one fixed set of database credentials. Per-
student MySQL users are the isolation boundary of this design, and with
Hyperdrive every query would run as one shared account, leaving isolation to
string checks in the Worker. Hyperdrive also pools connections between
requests, which loses per-student session state (`USE`, variables,
temporary tables) that students expect from a terminal.

A small gateway on the VM reached through a Cloudflare Tunnel keeps both: it
holds one MySQL connection per student, as that student, over the local Unix
socket. The tunnel is outbound from the VM, so nothing on the VM is exposed,
and the gateway's hostname is locked with Cloudflare Access plus a signature
on every request. It also costs nothing extra: Tunnel and Access are free.

### Why student passwords are checked on the VM

The Workers free plan allows 10 ms of CPU per request. A properly slow
password hash (scrypt, PBKDF2) does not fit in that, and 40 students logging
in at the start of a practical would fail. The VM has no such limit, so it
hashes and verifies student passwords; the Worker only signs and checks
session cookies, which costs one HMAC. The single teacher password is the
exception: it is a write-only Worker secret, compared in constant time and
rate limited, so it needs no slow hash and works while the VM is off.

## Repository layout

| Path | What it is |
| --- | --- |
| [`frontend/`](frontend) | Student SQL page (`index.html`), Java page (`java.html`), Python page (`python.html`) and teacher page (`teacher.html`); Vite + CodeMirror 6 |
| [`worker/`](worker) | Cloudflare Worker: sessions, origin checks, signs requests to the gateway, live updates (`LiveHub` Durable Object), VM power control |
| [`gateway/`](gateway) | Node.js query gateway that runs on the VM; tests against a real MySQL |
| [`java-runner/`](java-runner) | Compiles and runs students' Java programs, and runs their Python programs, in a sandbox |
| [`docs/examples/prac_school.sql`](docs/examples/prac_school.sql) | Sample practical database (`STUDENT`, `EMP`, `DEPT`) to paste into the teacher page |
| [`infra/gcp/create-vm.sh`](infra/gcp/create-vm.sh) | Creates the GCP VM, firewall rule and snapshot schedule |
| [`infra/vm/provision.sh`](infra/vm/provision.sh) | Installs and configures MySQL, the gateway, the Java runner (with [`provision-java.sh`](infra/vm/provision-java.sh)), the idle power-off timer and `cloudflared` on the VM |
| [`infra/vm/mysql-console.cnf`](infra/vm/mysql-console.cnf) | MySQL server settings |
| [`docs/SETUP.md`](docs/SETUP.md) | Step-by-step setup, costs and operations |

The names of deployed resources still start with `mysql-console` (the
Worker `mysql-console-api`, the VM, the systemd units, `/etc/mysql-console`,
the Cloudflare Access apps and the API hostnames), so an existing install
keeps working after an update.

## Development

You need Node.js 20+ and a local MySQL 8 configured with
[`infra/vm/mysql-console.cnf`](infra/vm/mysql-console.cnf) (in particular
`lower_case_table_names = 1`, which must be set when the data directory is
initialised).

```sh
# One-time: create the gateway's MySQL account
sudo mysql --init-command="SET @gateway_password='local-dev-password'" < infra/vm/create-gateway-user.sql
sudo mysql -e "GRANT ALL PRIVILEGES ON \`console\_admin\_test\`.* TO 'console_gateway'@'localhost'"

# Gateway tests (unit tests plus integration tests against MySQL)
cd gateway && npm ci
TEST_MYSQL_ADMIN_PASSWORD=local-dev-password npm test

# Other tests and checks
cd java-runner && npm ci && npm test   # needs a JDK, python3 and bubblewrap
cd frontend && npm ci && npm test
cd worker && npm ci && npm run typecheck

# Run everything locally
#   gateway on :8080, Worker on :8788, front end on :5173
cd gateway && GATEWAY_SHARED_SECRET=... STUDENT_DB_PASSWORD_KEY=... \
  MYSQL_ADMIN_USER=console_gateway MYSQL_ADMIN_PASSWORD=local-dev-password npm start
cd worker && cp .dev.vars.example .dev.vars   # fill in the same shared secret
npm ci && npx wrangler dev --port 8788
cd frontend && npm ci && VITE_API_BASE=http://localhost:8788 \
  VITE_TURNSTILE_SITE_KEY=1x00000000000000000000AA npm run dev   # Turnstile test key: always passes
```

## Author

Built and maintained by [akbhoi.com](https://www.akbhoi.com/).
