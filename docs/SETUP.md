# Setting up Practical

This guide takes you from nothing to a working console. Allow about an hour the
first time. Commands that start with `$` run on your own computer (or GCP Cloud
Shell); commands that start with `vm$` run on the VM over SSH.

Throughout, replace `example.com` with your Cloudflare domain. The guide uses
three hostnames on it:

| Hostname | What it is |
| --- | --- |
| `sql.example.com` | The console page students and the teacher open (Cloudflare Pages) |
| `sql-api.example.com` | The API (Cloudflare Worker) |
| `sql-gw.example.com` | The tunnel to the query gateway on the VM (only the Worker can use it) |

## What you need

* A GCP project with billing enabled, and `gcloud` (Cloud Shell has it).
* Your domain on Cloudflare, and a Cloudflare Zero Trust organisation (the free
  plan is enough; it is created the first time you open Zero Trust in the
  dashboard).
* Node.js 20 or newer and `npx` on your computer, for deploying the Worker.

## 1. Create the VM

```sh
$ git clone https://github.com/akbhoi/mysql-online && cd mysql-online
$ PROJECT_ID=your-gcp-project ./infra/gcp/create-vm.sh
```

This creates an `e2-small` Ubuntu 24.04 VM called `mysql-console` in
`asia-south1-a` (Mumbai) with a 20 GB disk, daily disk snapshots kept for 7
days (02:00 IST), and a firewall rule that allows only SSH through Google's
Identity-Aware Proxy. No database or web port is opened.

Copy the code to the VM (the script prints these commands too):

```sh
$ gcloud compute ssh --tunnel-through-iap --zone asia-south1-a mysql-console --command 'mkdir -p ~/mysql-online'
$ gcloud compute scp --tunnel-through-iap --zone asia-south1-a --recurse ./gateway ./java-runner ./infra mysql-console:~/mysql-online/
```

## 2. Create the Cloudflare Tunnel

1. In the Cloudflare dashboard open **Zero Trust → Networks → Tunnels** and
   choose **Create a tunnel** → **Cloudflared**. Name it `mysql-console`.
2. On the install page, copy the **token** (the long string after
   `cloudflared service install`). You do not need to run the command shown;
   the provisioning script does it.
3. Add a **published application** (called *public hostname* in older
   dashboards): subdomain `sql-gw`, domain `example.com`, service type `HTTP`,
   URL `localhost:8080`. Save.

## 3. Provision the VM

```sh
$ gcloud compute ssh --tunnel-through-iap --zone asia-south1-a mysql-console
vm$ sudo CLOUDFLARE_TUNNEL_TOKEN='paste-the-token' bash ~/mysql-online/infra/vm/provision.sh
```

The script then:

* installs MySQL 8 from Ubuntu, Node.js 22 and `cloudflared`;
* sets up MySQL with [`infra/vm/mysql-console.cnf`](../infra/vm/mysql-console.cnf):
  no TCP listener at all (`skip_networking`), case-insensitive table names
  like MySQL on Windows, a 10 second statement limit, and memory sized for
  2 GB of RAM;
* creates the `console_gateway` MySQL account, the gateway service
  (`mysql-console-gateway`) and its secrets in `/etc/mysql-console/gateway.env`;
* starts the tunnel.

At the end it prints **`GATEWAY_SHARED_SECRET`**. Keep it for step 5.

Check that everything is running:

```sh
vm$ systemctl status mysql mysql-console-gateway cloudflared --no-pager
vm$ curl -s http://127.0.0.1:8080/v1/health        # {"ok":true}
```

In the dashboard the tunnel should now show as **Healthy**.

## 4. Lock the tunnel with Cloudflare Access

Without this step anyone could reach `sql-gw.example.com` (the gateway would
still reject them, because every request must carry an HMAC signature, but
Access stops them at Cloudflare's edge).

1. **Zero Trust → Access → Service credentials → Service tokens** →
   **Create service token**. Name it `mysql-console-worker`, duration
   *Non-expiring* (or a year, and set a reminder to rotate it). Copy the
   **Client ID** and **Client Secret**; the secret is shown only once.
2. **Zero Trust → Access → Applications → Add an application → Self-hosted**.
   * Name `mysql-console-gateway`, domain `sql-gw.example.com`.
   * Add a policy: action **Service Auth**, include rule **Service Token** =
     `mysql-console-worker`. Add no other policies.
   * Save.
3. Check it from your computer. Without the token you should get a 403 or a
   redirect to a login page, not `{"ok":true}`:

   ```sh
   $ curl -s -o /dev/null -w '%{http_code}\n' https://sql-gw.example.com/v1/health
   ```

## 5. Deploy the Worker (the API)

Edit [`worker/wrangler.toml`](../worker/wrangler.toml): set the `routes`
pattern to `sql-api.example.com`, `ALLOWED_ORIGIN` to
`https://sql.example.com` and `GATEWAY_URL` to `https://sql-gw.example.com`.

First create the **Turnstile** widget for the teacher login (the "verify you
are human" box): in the Cloudflare dashboard open **Turnstile → Add widget**,
name it `mysql-console-teacher`, add the hostname `sql.example.com`, keep
widget mode **Managed** and create it. Copy the **site key** (for step 6) and
the **secret key** (below).

```sh
$ cd worker
$ npm ci
$ npx wrangler login
$ openssl rand -base64 48 | npx wrangler secret put SESSION_SECRET
$ npx wrangler secret put GATEWAY_SHARED_SECRET      # paste the value from step 3
$ npx wrangler secret put CF_ACCESS_CLIENT_ID        # from step 4
$ npx wrangler secret put CF_ACCESS_CLIENT_SECRET    # from step 4
$ npx wrangler secret put TEACHER_PASSWORD           # choose it now, 10+ characters
$ npx wrangler secret put TURNSTILE_SECRET_KEY       # Turnstile secret key
$ npx wrangler secret put GCP_SERVICE_ACCOUNT_KEY    # optional, step 8
$ npx wrangler deploy
```

`wrangler deploy` creates the DNS record for `sql-api.example.com` because the
route is a custom domain. It also creates the `LiveHub` Durable Object that
sends live updates to open pages (the `[[migrations]]` block in
`wrangler.toml`); there is nothing to set up for it. It is SQLite-backed, so
it works on the Workers Free plan too. The Worker runs on the free plan: it does no
password hashing (student passwords are checked on the VM), so each request
uses well under the free plan's 10 ms CPU limit.

**The teacher password** is the `TEACHER_PASSWORD` secret. It is checked by
the Worker, so you can log in (and power the VM on, step 8) while the VM is
off. Cloudflare secrets cannot be read back, not even in the dashboard. Wrong
guesses are limited to 5 a minute per IP address by the `LOGIN_LIMITER` rate
limit in `wrangler.toml`, and every attempt needs a fresh Turnstile pass,
checked by the Worker with Cloudflare before the password. If the rate limit
binding or `TURNSTILE_SECRET_KEY` is missing, teacher login is refused rather
than left unprotected. Student login has no Turnstile; restrict it to the
school network instead (see below).

## 6. Deploy the front end on Cloudflare Pages

1. **Workers & Pages → Create → Pages → Connect to Git**, pick this
   repository.
2. Build settings:
   * Production branch: `main`
   * Root directory: `frontend`
   * Build command: `npm run build`
   * Build output directory: `dist`
   * Environment variables: `VITE_API_BASE` = `https://sql-api.example.com`
     and `VITE_TURNSTILE_SITE_KEY` = the Turnstile site key from step 5
3. Deploy, then **Custom domains → Set up a custom domain** →
   `sql.example.com`.

The build also writes a strict Content Security Policy (`dist/_headers`) that
only allows the page to talk to `VITE_API_BASE`.

## 7. First use

1. Open `https://sql.example.com/teacher.html` and log in with the teacher
   password.
2. Prepare a CSV, one student per line: username, password, and optionally
   name and class. With a header row the columns can be in any order
   (`roll` works as the username column, as in older files). Usernames are
   letters and digits, unique across all classes, so give roll numbers a class
   prefix (`12a01`). Passwords need at least 6 characters.

   ```csv
   username,password,name,class
   12a01,kite-4821,Aarav Sharma,XII A
   12a02,lamp-9374,Diya Patel,XII A
   11b01,moon-1185,,XI B
   ```

3. **Students → Add or update students → Import**. Classes named in the file
   are created. Each new student gets a MySQL user `stu_<username>` and an
   empty database `s_<username>`, where they create their own tables.
   Importing again with the same usernames changes password, name and class
   only, and a blank cell keeps what is there; it never touches student data.
   A student without a name is asked for it when they first log in. They can
   set it once; after that only the teacher can change it.

   Students cannot change their username, password or name. Use **Edit** in
   the student list to change any of them, or to move a student to another
   class. A new username or password logs the student out at once; their
   databases and marks stay. **Reset all databases** resets the students the
   **Show** filter lists, so pick a class first.
4. Create the practical databases for the class under **Practical databases**
   on the teacher page: type or paste SQL and press **Run** (Ctrl+Enter).
   Names must start with `prac_`. A ready-made one with the CBSE `STUDENT`,
   `EMP` and `DEPT` tables is in
   [`docs/examples/prac_school.sql`](examples/prac_school.sql).
5. Students open `https://sql.example.com`, log in with username and
   password, pick a database from the **Database** list (their own `s_<id>`
   or a practical one) and type SQL. Practical databases are read-only for
   students; to change data they copy a table into their own database, for
   example `CREATE TABLE emp AS SELECT * FROM prac_school.emp;`.

## 8. Power control: turning the VM on and off from the teacher page

The VM only needs to run during school hours. With this set up, the teacher
page shows the lab server's state at the top (**Lab server on**, **starting**,
**off**) with a **Power on** / **Power off** button, and:

* The VM starts **only when the teacher presses Power on**. Starting takes
  about a minute; the page waits until the gateway answers and then shows
  **Lab server on**. Logging in works while the VM is off, because the
  teacher password is checked by the Worker (step 5).
* **Start practical** refuses while the lab server is not on, and tells you
  to power it on first.
* **Power off** asks for confirmation, and asks again if a practical is still
  running (a stopped practical does not count: its work is saved).
* Students see "The lab server is switched off. Ask your teacher to turn it
  on." instead of an error.
* **Idle power-off:** the VM powers itself off after **60 minutes** with no
  console activity (logins, queries, submits, teacher changes; pages left
  open do not count). A freshly started VM always gets the full 60 minutes.
* **Daily power-off at 4:30 PM IST**, by a GCP instance schedule, in case
  anything kept it on.

A stopped VM costs only its disk (about US$2 a month for 20 GB).

The Worker does the starting and stopping. It calls Google Cloud as a
service account that can do exactly three things (read the VM's status,
start it, stop it) on this one VM and nothing else. Its key is stored as a
Worker secret, so it never reaches a browser.

The commands below are for **PowerShell on Windows** with `gcloud` installed
and logged in (`gcloud auth login`). Each command is one line; paste them one
at a time. Set `$PROJECT` once per PowerShell window.

### 8.1 Create the service account and its role

```powershell
$PROJECT = "your-gcp-project"
gcloud config set project "$PROJECT"

gcloud iam service-accounts create mysql-console-power --display-name="MySQL console power control"

gcloud iam roles create mysqlConsolePower --project="$PROJECT" --title="MySQL console power" --description="Read, start and stop the MySQL console VM" --permissions="compute.instances.get,compute.instances.start,compute.instances.stop" --stage=GA
```

Grant the role **on the VM only**, not on the project, so the account cannot
touch any other VM:

```powershell
gcloud compute instances add-iam-policy-binding mysql-console --zone=asia-south1-a --member="serviceAccount:mysql-console-power@$PROJECT.iam.gserviceaccount.com" --role="projects/$PROJECT/roles/mysqlConsolePower"
```

### 8.2 Create a key and store it in the Worker

Run these in the repository's `worker` folder:

```powershell
cd worker
gcloud iam service-accounts keys create power-key.json --iam-account="mysql-console-power@$PROJECT.iam.gserviceaccount.com"
Get-Content power-key.json -Raw | npx wrangler secret put GCP_SERVICE_ACCOUNT_KEY
Remove-Item power-key.json
```

Delete the file straight away as shown: the key is now only in Cloudflare.
If `keys create` fails with *"Key creation is not allowed on this service
account"*, your Google Cloud organisation enforces the policy
`iam.disableServiceAccountKeyCreation`; an organisation admin has to allow
keys for this project.

`worker/wrangler.toml` already names the VM (`GCP_ZONE = "asia-south1-a"`,
`GCP_INSTANCE = "mysql-console"`); the project is read from the key. Deploy:

```powershell
npx wrangler deploy
```

Open the teacher page: the top bar should show **Lab server on**.

### 8.3 Daily power-off at 4:30 PM IST

```powershell
gcloud compute resource-policies create instance-schedule mysql-console-daily-stop --region=asia-south1 --vm-stop-schedule="30 16 * * *" --timezone=Asia/Kolkata --description="Power off the MySQL console VM at 4:30 PM IST"
```

The schedule is run by Google's *Compute Engine Service Agent*, which needs
permission to stop VMs. Find the project number, then grant it the role
(replace `123456789012` with the number printed):

```powershell
gcloud projects describe "$PROJECT" --format="value(projectNumber)"
gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:service-123456789012@compute-system.iam.gserviceaccount.com" --role="roles/compute.instanceAdmin.v1"
```

Attach the schedule to the VM:

```powershell
gcloud compute instances add-resource-policies mysql-console --zone=asia-south1-a --resource-policies=mysql-console-daily-stop
```

Check it: `gcloud compute resource-policies describe mysql-console-daily-stop --region=asia-south1`.
Google may run a scheduled stop a few minutes late. To change the time later,
detach the policy (`gcloud compute instances remove-resource-policies ...`
with the same arguments), delete it, and create it again.

### 8.4 Idle power-off on the VM

The idle check is installed by `provision.sh`. On an existing VM, copy the
updated `gateway` and `infra` folders and run it again. In PowerShell, do not
use `~` in the destination (Windows tools do not expand it); a path without
it is relative to your home folder on the VM:

```powershell
gcloud compute scp --tunnel-through-iap --zone asia-south1-a --recurse ./gateway ./java-runner ./infra mysql-console:mysql-online/
gcloud compute ssh --tunnel-through-iap --zone asia-south1-a mysql-console --command "sudo bash mysql-online/infra/vm/provision.sh"
```

Check that the timer runs and what it decided last:

```sh
vm$ systemctl list-timers mysql-console-idle-stop.timer --no-pager
vm$ journalctl -u mysql-console-idle-stop -n 5 --no-pager
```

To use another idle time, create `/etc/mysql-console/idle-stop.env` with a
line such as `IDLE_STOP_MINUTES=90` (`0` turns idle power-off off). It is read
at every check, so no restart is needed.

### If power control does not work

* **The power chip never appears.** `GCP_SERVICE_ACCOUNT_KEY` is not set, or
  the Worker was not deployed after setting it.
* **"Google Cloud refused the request"** in the top bar. The role binding in
  8.1 is missing or on the wrong VM. `npx wrangler tail` shows Google's exact
  message.
* **Google's message mentions `iam.serviceAccounts.actAs`** when starting.
  The VM runs as the default compute service account, and your project
  requires permission to use it. Allow the power account to use it:
  `gcloud iam service-accounts add-iam-policy-binding NUMBER-compute@developer.gserviceaccount.com --member="serviceAccount:mysql-console-power@$PROJECT.iam.gserviceaccount.com" --role="roles/iam.serviceAccountUser"`
  (`NUMBER` is the project number from 8.3).
* **Power on works but the page stays on "starting" for more than 3 minutes.**
  The VM booted but the gateway or the tunnel did not start; check
  `systemctl status mysql-console-gateway cloudflared` on the VM.

## Running a practical and tracking progress

1. **Before class: make a worksheet.** Under **Worksheets → New worksheet**,
   add each question as students should read it, the practical database it
   uses, and your own answer query. Tick **Row order matters** only when the
   question asks for a particular order (ORDER BY). Saving runs every answer
   query (read-only) and refuses the worksheet if one fails, listing which.
2. **Start of class.** Under **Practical session**, pick the class, type a
   title (for example *Practical 4*), pick the worksheet and press **Start
   practical**. Within a minute every student of that class sees numbered question tiles on the left and
   the chosen question in large type above their SQL box. They write a query
   and press **Run**: a SELECT in the question's database shows its result
   with **✓ Correct** or **✗ Not right yet** and the reason (for example
   "2 column(s) instead of 1" or "Right rows in the wrong order"). Runs are
   not saved as answers. Once a run is correct, a **Submit** button appears
   next to Run; it saves the answer, turns the tile green and opens the next
   question. A finished question shows the student's own answer for
   reference. They never see your answer query. They can submit again; the
   latest answer counts and submits are counted as attempts. Questions open **in order**: question 2 stays locked
   (its text hidden) until question 1 is correct, and so on. The gateway
   enforces this, not just the page.
3. **During class.** The table under the session updates live as students work
   (every 15 seconds if live updates cannot connect): queries run, errors, the last query, and a status (*Not started*,
   *Working*, *Idle n min* after 10 quiet minutes, *Stuck* after 3 errors in a
   row). Each question column shows ✓ correct, ✗ wrong result, ! error or ·
   not submitted. Click a student to see each answer with the reason it was
   marked wrong (for example "2 column(s) instead of 1" or "Right rows in the
   wrong order") and every query they ran, newest first.
   An answer is correct when it returns the same rows as yours; column names
   are ignored, and order only matters if you ticked it. If you change a
   practical database's data or edit the worksheet during class, press
   **Re-check answers** (editing the running worksheet re-checks on its own).
4. **End of class.** Press **Stop practical** (no more answers are accepted),
   then **Download CSV**: one row per student of the class with queries run, errors,
   first and last query time, 1/0 per question (blank if not submitted) and
   the total. Past practicals stay in the **Show** list.
5. **Not finished?** Next time, the next day or later, pick the practical
   under **Show** and press **Resume practical**. Students carry on with
   their answers, their place in the worksheet and their workspace tables;
   the VM can be powered off in between. A student who closed the tab finds
   their last query for the open SELECT question back in the SQL box. If
   another practical is running for the class, stop that one first.
   Workspace tables are kept for a year after the stop; later than that,
   students get their tables as they were at the start of the question they
   are on.
6. **Tidying up.** **Delete practical** removes a stopped practical with
   every student's answers and marks. It cannot be undone, so download the
   CSV first. The students' query history is kept.

Each class can have one practical running, and several classes can run
theirs at the same time; the class view lists only that class. A practical
for **All classes** (every student, including those with no class) runs on
its own. Queries run with no practical running for the student's class are
still recorded in their history (useful for practice at home) but do not
appear in any practical.

**Storage.** History lives in the `query_log` table of the admin database on
the VM's MySQL, so it costs nothing extra. Each query is stored once, cut to
2,000 characters; a 90-minute practical with 40 students is about 6,000 rows,
2 to 3 MB. History older than the period under **Query history storage** (90
days by default) is deleted automatically every 6 hours, and **Delete all
history now** empties it. Worksheet answers and marks are kept when history
is deleted. Deleting a student deletes their history and answers.

**New season.** When new students take over last year's logins, open
**Settings → New season**, choose a class (or all students), type `DELETE` and
press **Delete student data**. It deletes their tables and databases, answers,
marks, query history and names, and logs them out. Usernames, passwords and
classes stay, and each new student is asked for their name at first login.
Worksheets, practical databases and the list of practicals are kept (old
practicals are then empty: resume them for the new students or delete them).
Download any CSV you still need first. Last year's students still know the
passwords; to change them, import a CSV with the same usernames and new
passwords.

## Restricting the console to the school network

The teacher page has a switch **Only allow the school network**. Add the
school's public IP (open the teacher page from a lab computer and press **Add
this computer's IP**), turn the switch on and save. Students outside that
network then cannot log in or run queries; turn it off for practice from home.
The teacher page itself is never blocked, so you can always switch it back.

If the school's IP changes (common with broadband connections), students in
the lab will see "open only on the school network". Add the new IP from a lab
computer the same way.

### Optional: a Cloudflare WAF rule

For a fixed school IP you can also block other networks at Cloudflare's edge,
before requests reach the Worker. **Security → WAF → Custom rules → Create
rule**, expression:

```
(http.host eq "sql.example.com" or http.host eq "sql-api.example.com")
and not ip.src in {203.0.113.10}
and not starts_with(http.request.uri.path, "/teacher")
and not starts_with(http.request.uri.path, "/api/teacher/")
and not starts_with(http.request.uri.path, "/assets/")
```

Action: **Block**. The `/teacher` and `/assets` exceptions keep the teacher
page usable from home. This rule is all-or-nothing and has to be edited in the
dashboard whenever the IP changes, which is why the switch on the teacher page
is the main control; use the WAF rule only if you want both.

## Java and Python practice

`provision.sh` also installs the **Java runner** (`java-runner/`), which
compiles and runs students' Java programs for the Java page, and runs their
Python programs for the Python page. It installs JDK 21, `python3` and
bubblewrap, creates a `javarunner` user, runs the runner as the
`java-runner` service, and sets `JAVA_RUNNER_SOCKET` in the gateway's
configuration. Before it finishes, it compiles and runs a test program
through the runner as the gateway's user. If that fails, the script stops
and shows the runner's log.

**Adding Java or Python to a VM that is already set up.** Copy the code with
`java-runner/` included and run `provision.sh` again. Student data and
secrets are kept:

```powershell
gcloud compute scp --tunnel-through-iap --zone asia-south1-a --recurse ./gateway ./java-runner ./infra mysql-console:mysql-online/
gcloud compute ssh --tunnel-through-iap --zone asia-south1-a mysql-console --command "sudo bash mysql-online/infra/vm/provision.sh"
```

Look for these two lines near the end of its output:

```
bubblewrap sandbox works.
Java runner works: compiled and ran a test program.
Python works: ran a test program.
```

**Ubuntu 24.04 and AppArmor.** Ubuntu 24.04 stops ordinary programs from
creating the user namespaces that bubblewrap's sandboxes are made of, unless
an AppArmor profile allows it. When that restriction is on, the script
installs `/etc/apparmor.d/mysql-console-bwrap`, which allows it for
`/usr/bin/bwrap` only. Every other program on the VM stays restricted.
If the script says `bubblewrap cannot make a sandbox`, check
`sudo dmesg | grep -i apparmor` for a denial that names `bwrap`.

**Load test.** With the VM on, check how long a class waits when everyone
presses Run at the same moment:

```sh
vm$ sudo -u mysqlconsole node /opt/mysql-console/java-runner/scripts/load-test.mjs 40
```

On 2 CPU cores, 40 students all got the right answer, with the slowest
waiting about 3 seconds. That was measured on a cloud machine, not an
e2-small. If the slowest wait on your VM is much longer than about 10
seconds, move to `e2-medium` (stop the VM, then **Edit → Machine type**
in the GCP console). The runner uses about 300 MB of memory at its peak
and is capped at 700 MB.

**Limits and logs.** Each program gets 5 s of CPU, 10 s of wall time, a
64 MB heap and 64 KB of output; a Python run gets the same CPU, wall-time and
output limits and 512 MB of address space. While a practical is running,
free-practice Java and Python runs are refused, so students stay on the
practical. The limits can be changed in
`/etc/mysql-console/java-runner.env` (the variables are listed in
`java-runner/README.md`), followed by `sudo systemctl restart java-runner`.
Logs: `vm$ journalctl -u java-runner -f`. To turn Java and Python off, remove
`JAVA_RUNNER_SOCKET` from `/etc/mysql-console/gateway.env` and restart the
gateway.

## Costs

Prices change; check the [GCP pricing calculator](https://cloud.google.com/products/calculator)
for current Mumbai rates. As a rough guide for running all month:

* `e2-small` VM in `asia-south1`: about US$15 per month.
* 20 GB balanced disk: about US$2 per month; snapshots of a mostly-empty disk
  add a few cents.
* External IPv4 address on a running VM: about US$3.65 per month.
* Cloudflare Pages, Workers (free plan, 100,000 requests a day), Tunnel and
  Access (free for up to 50 users): US$0.
* Live updates: each open page makes one Durable Object request when it
  connects, and one per change it is told about; idle sockets cost nothing
  (WebSocket Hibernation). Each student query, check and submit also sends
  one hint to the teacher page. A class of 40 stays far inside the free
  plan's 100,000 Durable Object requests a day, and on the paid plan within
  the 1 million a month it includes
  ([pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)).

With power control (step 8) the VM runs only between the teacher pressing
**Power on** and the next power-off (button, 60 idle minutes, or 4:30 PM
IST), so you pay for those hours plus the disk. A stopped VM also releases its
external IPv4 address, so that charge stops too.

## Operations

**Logs.** `vm$ journalctl -u mysql-console-gateway -f` for the gateway,
`journalctl -u java-runner -f` for the Java runner,
`npx wrangler tail` for the Worker.

**Updating the gateway.** Copy the new `gateway/`, `java-runner/` and `infra/` folders to the
VM as in step 1 and run `provision.sh` again. It keeps secrets and student
data, updates the `console_gateway` MySQL privileges and replaces the code.
Always use `provision.sh` rather than copying code by hand: the gateway refuses
to start if its MySQL account lacks a privilege the new code needs, and says
so in `journalctl -u mysql-console-gateway`.

**Upgrading to classes.** The first gateway start with the classes update
changes the admin database by itself (`journalctl` shows "Migrating
students" and "Migrating practicals"): every student keeps their login, with
their roll number as username, and starts with no class; past practicals
count as "All classes". Update the gateway first, then the Worker
(`npx wrangler deploy`), then the front end. Students logged in at the time
stay logged in. Then create the classes on the **Students** tab and assign
students with **Edit**, or import a CSV with `username,password,class` and
blank passwords to keep everyone's current password.

**Upgrading from pause to stop.** On its first start the gateway turns every
paused practical into a stopped one, which can be resumed. Update the
gateway first, then the Worker, then the front end.

**Changing the teacher password.** In the `worker` folder:

```sh
$ npx wrangler secret put TEACHER_PASSWORD
```

It takes effect within seconds; no deploy is needed. Teacher sessions already
logged in stay valid until they expire (4 hours); to end them at once, also
put a new `SESSION_SECRET` (this logs students out too).

**Rotating the shared secret.** Change `GATEWAY_SHARED_SECRET` in
`/etc/mysql-console/gateway.env`, restart the gateway, then run
`npx wrangler secret put GATEWAY_SHARED_SECRET` with the same value. Student
work is not affected. Do not change `STUDENT_DB_PASSWORD_KEY` casually: if you
do, run `provision.sh` and then re-import the class CSV so every student's
MySQL password is updated.

**Limits.** Edit the limit lines in `/etc/mysql-console/gateway.env` and
restart the gateway:

| Setting | Default | Meaning |
| --- | --- | --- |
| `QUERY_TIMEOUT_MS` | 10000 | Longest a statement may run before it is stopped |
| `MAX_ROWS` | 500 | Rows shown per result (the real row count is still reported) |
| `DB_QUOTA_MB` | 20 | Storage per student; above it only reads and deletes are allowed |
| `QUERIES_PER_MINUTE` | 60 | Requests per student per minute |
| `MAX_STUDENTS` | 200 | Most students the console holds, across all classes |

Each student MySQL account also has server-side limits: 3 simultaneous
connections, 5,000 statements and 2,000 updates per hour.

**Restoring from a snapshot.** Compute Engine → Snapshots → pick one →
**Create disk**, then attach it to a new VM (or swap the boot disk of the
stopped VM).
