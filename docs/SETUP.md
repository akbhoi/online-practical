# Setting up the MySQL practice console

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
$ gcloud compute scp --tunnel-through-iap --zone asia-south1-a --recurse ./gateway ./infra mysql-console:~/mysql-online/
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

The script asks you to choose the **teacher password** (at least 10
characters). It then:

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

```sh
$ cd worker
$ npm ci
$ npx wrangler login
$ openssl rand -base64 48 | npx wrangler secret put SESSION_SECRET
$ npx wrangler secret put GATEWAY_SHARED_SECRET      # paste the value from step 3
$ npx wrangler secret put CF_ACCESS_CLIENT_ID        # from step 4
$ npx wrangler secret put CF_ACCESS_CLIENT_SECRET    # from step 4
$ npx wrangler deploy
```

`wrangler deploy` creates the DNS record for `sql-api.example.com` because the
route is a custom domain. The Worker runs on the free plan: it does no
password hashing (that happens on the VM), so each request uses well under the
free plan's 10 ms CPU limit.

## 6. Deploy the front end on Cloudflare Pages

1. **Workers & Pages → Create → Pages → Connect to Git**, pick this
   repository.
2. Build settings:
   * Production branch: `main`
   * Root directory: `frontend`
   * Build command: `npm run build`
   * Build output directory: `dist`
   * Environment variable: `VITE_API_BASE` = `https://sql-api.example.com`
3. Deploy, then **Custom domains → Set up a custom domain** →
   `sql.example.com`.

The build also writes a strict Content Security Policy (`dist/_headers`) that
only allows the page to talk to `VITE_API_BASE`.

## 7. First use

1. Open `https://sql.example.com/teacher.html` and log in with the teacher
   password.
2. Prepare a CSV, one student per line. The name column is optional and a
   header row is fine. Passwords need at least 6 characters.

   ```csv
   roll,password,name
   1201,kite-4821,Aarav Sharma
   1202,lamp-9374,Diya Patel
   ```

3. **Add or update students → Import**. Each new student gets a MySQL user
   `stu_<roll>` and an empty database `s_<roll>`, where they create their own
   tables. Importing again with the same roll numbers changes passwords and names
   only; it never touches student data.
4. Create the practical databases for the class under **Practical databases**
   on the teacher page: type or paste SQL and press **Run** (Ctrl+Enter).
   Names must start with `prac_`. A ready-made one with the CBSE `STUDENT`,
   `EMP` and `DEPT` tables is in
   [`docs/examples/prac_school.sql`](examples/prac_school.sql).
5. Students open `https://sql.example.com`, log in with roll number and
   password, pick a database from the **Database** list (their own `s_<roll>`
   or a practical one) and type SQL. Practical databases are read-only for
   students; to change data they copy a table into their own database, for
   example `CREATE TABLE emp AS SELECT * FROM prac_school.emp;`.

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

## Costs

Prices change; check the [GCP pricing calculator](https://cloud.google.com/products/calculator)
for current Mumbai rates. As a rough guide for running all month:

* `e2-small` VM in `asia-south1`: about US$15 per month.
* 20 GB balanced disk: about US$2 per month; snapshots of a mostly-empty disk
  add a few cents.
* External IPv4 address on a running VM: about US$3.65 per month.
* Cloudflare Pages, Workers (free plan, 100,000 requests a day), Tunnel and
  Access (free for up to 50 users): US$0.

To cut the VM cost by about two thirds, stop it outside school hours with a
GCP **instance schedule** (Compute Engine → VM instances → Instance schedules),
for example start 08:00 and stop 18:00 IST on weekdays. A stopped VM costs
only its disk. The console shows "The database server is offline right now"
while it is stopped.

## Operations

**Logs.** `vm$ journalctl -u mysql-console-gateway -f` for the gateway,
`npx wrangler tail` for the Worker.

**Updating the gateway.** Copy the new `gateway/` and `infra/` folders to the
VM as in step 1 and run `provision.sh` again. It keeps secrets and student
data, updates the `console_gateway` MySQL privileges and replaces the code.
Always use `provision.sh` rather than copying code by hand: the gateway refuses
to start if its MySQL account lacks a privilege the new code needs, and says
so in `journalctl -u mysql-console-gateway`.

**Changing the teacher password.**

```sh
vm$ cd /opt/mysql-console/gateway && sudo node scripts/hash-password.js
vm$ sudo nano /etc/mysql-console/gateway.env      # replace TEACHER_PASSWORD_HASH='...'
vm$ sudo systemctl restart mysql-console-gateway
```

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
| `MAX_STUDENTS` | 200 | Largest class the import accepts |

Each student MySQL account also has server-side limits: 3 simultaneous
connections, 5,000 statements and 2,000 updates per hour.

**Restoring from a snapshot.** Compute Engine → Snapshots → pick one →
**Create disk**, then attach it to a new VM (or swap the boot disk of the
stopped VM).
