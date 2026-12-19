#!/usr/bin/env bash
# Provisions the Practical console VM (Ubuntu 24.04 LTS): MySQL 8 and Java.
# Run as root from the copied repository:  sudo bash ~/mysql-online/infra/vm/provision.sh
#
# Safe to run again: it updates the gateway code and configuration, keeps the
# generated secrets and all student data. The only destructive step (setting
# up the MySQL data directory with lower_case_table_names=1) runs only on a
# brand-new MySQL install that holds no user databases.
#
# Optional environment variables:
#   CLOUDFLARE_TUNNEL_TOKEN  token of a tunnel created in the Cloudflare
#                            dashboard; installs cloudflared as a service.
#   NODE_MAJOR               Node.js major version (default 22).
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run this script with sudo." >&2
  exit 1
fi

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
NODE_MAJOR="${NODE_MAJOR:-22}"
APP_USER="mysqlconsole"
APP_DIR="/opt/mysql-console"
CONFIG_DIR="/etc/mysql-console"
ENV_FILE="${CONFIG_DIR}/gateway.env"
STATE_DIR="/var/lib/mysql-console"
MYSQL_CNF_TARGET="/etc/mysql/mysql.conf.d/zz-mysql-console.cnf"

log() { printf '\n==> %s\n' "$*"; }

for required in "${REPO_DIR}/gateway/package.json" "${REPO_DIR}/infra/vm/mysql-console.cnf" \
  "${REPO_DIR}/infra/vm/idle-stop.sh" "${REPO_DIR}/infra/vm/mysql-console-idle-stop.service" \
  "${REPO_DIR}/infra/vm/mysql-console-idle-stop.timer" "${REPO_DIR}/infra/vm/provision-java.sh" \
  "${REPO_DIR}/java-runner/package.json"; do
  if [[ ! -f "${required}" ]]; then
    echo "Missing ${required}. Copy gateway/, java-runner/ and infra/ to the VM first." >&2
    exit 1
  fi
done

log "Installing packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q ca-certificates curl gnupg openssl mysql-server unattended-upgrades \
  openjdk-21-jdk-headless bubblewrap python3

if ! swapon --show | grep -q '/swapfile'; then
  log "Adding a 1 GB swap file (the e2-small has only 2 GB of RAM)"
  fallocate -l 1G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

log "Installing Node.js ${NODE_MAJOR}"
if ! command -v node >/dev/null || [[ "$(node -p 'process.versions.node.split(".")[0]')" != "${NODE_MAJOR}" ]]; then
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
    | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
    > /etc/apt/sources.list.d/nodesource.list
  apt-get update -q
  apt-get install -y -q nodejs
fi
node --version

log "Installing cloudflared"
if ! command -v cloudflared >/dev/null; then
  install -d -m 0755 /usr/share/keyrings
  curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
  echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" \
    > /etc/apt/sources.list.d/cloudflared.list
  apt-get update -q
  apt-get install -y -q cloudflared
fi
cloudflared --version

log "Configuring MySQL"
install -d -m 0755 "${STATE_DIR}"
install -m 0644 "${REPO_DIR}/infra/vm/mysql-console.cnf" "${MYSQL_CNF_TARGET}"

if [[ ! -f "${STATE_DIR}/mysql-initialized" ]]; then
  # MySQL 8 only accepts lower_case_table_names when the data directory is
  # created, so the data directory Ubuntu made during install is replaced.
  # Refuse if it already holds anything besides the system schemas.
  systemctl stop mysql || true
  user_dbs="$(find /var/lib/mysql -mindepth 1 -maxdepth 1 -type d \
    ! -name mysql ! -name performance_schema ! -name sys ! -name '#innodb_*' ! -name '#mysql*' \
    -printf '%f\n' 2>/dev/null || true)"
  if [[ -n "${user_dbs}" ]]; then
    echo "MySQL already holds databases (${user_dbs//$'\n'/, }). Not re-initialising it." >&2
    echo "Move them away or use a fresh VM." >&2
    exit 1
  fi
  log "Initialising the MySQL data directory with lower_case_table_names=1"
  rm -rf /var/lib/mysql
  install -d -o mysql -g mysql -m 0750 /var/lib/mysql
  mysqld --defaults-file=/etc/mysql/my.cnf --initialize-insecure --user=mysql
  systemctl start mysql
  # Root logs in only through the Unix socket as the Linux root user
  # (sudo mysql); it has no password that could be guessed.
  mysql -uroot <<'SQL'
INSTALL PLUGIN auth_socket SONAME 'auth_socket.so';
ALTER USER 'root'@'localhost' IDENTIFIED WITH auth_socket;
SQL
  # Ubuntu's maintenance scripts (logrotate, upgrades) log in as
  # debian-sys-maint with the password in /etc/mysql/debian.cnf.
  maint_password="$(awk -F' *= *' '/^password/ {print $2; exit}' /etc/mysql/debian.cnf)"
  if [[ -z "${maint_password}" ]]; then
    echo "Could not read the maintenance password from /etc/mysql/debian.cnf" >&2
    exit 1
  fi
  mysql -uroot --init-command="SET @p='${maint_password//\'/\'\'}'" <<'SQL'
SET @create_user = CONCAT('CREATE USER IF NOT EXISTS ''debian-sys-maint''@''localhost'' IDENTIFIED BY ', QUOTE(@p));
PREPARE stmt FROM @create_user;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
GRANT ALL PRIVILEGES ON *.* TO 'debian-sys-maint'@'localhost' WITH GRANT OPTION;
SQL
  touch "${STATE_DIR}/mysql-initialized"
else
  systemctl restart mysql
fi
mysql -uroot -N -e "SELECT CONCAT('MySQL ', VERSION(), ', lower_case_table_names=', @@lower_case_table_names, ', skip_networking=', @@skip_networking)"

log "Creating the gateway user and configuration"
id -u "${APP_USER}" >/dev/null 2>&1 || useradd --system --home-dir "${APP_DIR}" --shell /usr/sbin/nologin "${APP_USER}"
install -d -m 0750 -o root -g "${APP_USER}" "${CONFIG_DIR}"

random_secret() { openssl rand -base64 48 | tr -d '\n/+=' | cut -c1-48; }

if [[ ! -f "${ENV_FILE}" ]]; then
  umask 077
  cat > "${ENV_FILE}" <<EOF
# Query gateway configuration. Keep this file private (mode 0640, group ${APP_USER}).
GATEWAY_LISTEN_HOST=127.0.0.1
GATEWAY_PORT=8080
GATEWAY_SHARED_SECRET=$(random_secret)
STUDENT_DB_PASSWORD_KEY=$(random_secret)
MYSQL_SOCKET=/var/run/mysqld/mysqld.sock
MYSQL_ADMIN_USER=console_gateway
MYSQL_ADMIN_PASSWORD=$(random_secret)
MYSQL_ADMIN_DATABASE=console_admin
# Limits (defaults shown):
QUERY_TIMEOUT_MS=10000
MAX_ROWS=500
DB_QUOTA_MB=20
QUERIES_PER_MINUTE=60
MAX_STUDENTS=200
EOF
  umask 022
fi
# The teacher password moved to the Worker secret TEACHER_PASSWORD; drop the
# old hash so nobody mistakes it for the live password.
sed -i '/^TEACHER_PASSWORD_HASH=/d' "${ENV_FILE}"
chown root:"${APP_USER}" "${ENV_FILE}"
chmod 0640 "${ENV_FILE}"

gateway_password="$(awk -F= '/^MYSQL_ADMIN_PASSWORD=/ {print substr($0, index($0, "=") + 1); exit}' "${ENV_FILE}")"
mysql -uroot --init-command="SET @gateway_password='${gateway_password}'" < "${REPO_DIR}/infra/vm/create-gateway-user.sql"

export REPO_DIR APP_USER APP_DIR ENV_FILE
# A Java problem must not stop the SQL console from being updated: the
# rest still runs and the problem is repeated at the end.
java_ok=true
if ! bash "${REPO_DIR}/infra/vm/provision-java.sh"; then
  java_ok=false
  echo "The Java runner is not working; continuing with the SQL console." >&2
fi

log "Installing the gateway"
install -d -m 0755 "${APP_DIR}"
rm -rf "${APP_DIR}/gateway.new"
cp -r "${REPO_DIR}/gateway" "${APP_DIR}/gateway.new"
rm -rf "${APP_DIR}/gateway.new/node_modules" "${APP_DIR}/gateway.new/test"
(cd "${APP_DIR}/gateway.new" && npm ci --omit=dev --no-audit --no-fund)
chown -R root:root "${APP_DIR}/gateway.new"
rm -rf "${APP_DIR}/gateway.old"
if [[ -d "${APP_DIR}/gateway" ]]; then mv "${APP_DIR}/gateway" "${APP_DIR}/gateway.old"; fi
mv "${APP_DIR}/gateway.new" "${APP_DIR}/gateway"

install -m 0644 "${REPO_DIR}/infra/vm/mysql-console-gateway.service" /etc/systemd/system/mysql-console-gateway.service
systemctl daemon-reload
systemctl enable mysql-console-gateway
systemctl restart mysql-console-gateway

for attempt in $(seq 1 20); do
  if curl -fsS http://127.0.0.1:8080/v1/health >/dev/null 2>&1; then break; fi
  if [[ "${attempt}" -eq 20 ]]; then
    echo "The gateway did not become healthy. Logs:" >&2
    journalctl -u mysql-console-gateway -n 50 --no-pager >&2
    exit 1
  fi
  sleep 1
done
echo "Gateway is healthy on 127.0.0.1:8080"
rm -rf "${APP_DIR}/gateway.old"

log "Installing the idle power-off timer"
# tr strips Windows line endings in case the files were copied from a PC
# without the repository's .gitattributes.
install_lf() { tr -d '\r' < "$1" > "$2" && chmod "$3" "$2"; }
install_lf "${REPO_DIR}/infra/vm/idle-stop.sh" /usr/local/sbin/mysql-console-idle-stop 0755
install_lf "${REPO_DIR}/infra/vm/mysql-console-idle-stop.service" /etc/systemd/system/mysql-console-idle-stop.service 0644
install_lf "${REPO_DIR}/infra/vm/mysql-console-idle-stop.timer" /etc/systemd/system/mysql-console-idle-stop.timer 0644
systemctl daemon-reload
systemctl enable --now mysql-console-idle-stop.timer
echo "The VM powers itself off after 60 minutes without console activity."
echo "Change that with IDLE_STOP_MINUTES in /etc/mysql-console/idle-stop.env (0 turns it off)."

if [[ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" ]]; then
  log "Installing the Cloudflare Tunnel service"
  if systemctl list-unit-files cloudflared.service >/dev/null 2>&1 && systemctl is-enabled cloudflared >/dev/null 2>&1; then
    cloudflared service uninstall
  fi
  cloudflared service install "${CLOUDFLARE_TUNNEL_TOKEN}"
  systemctl enable --now cloudflared
fi

shared_secret="$(awk -F= '/^GATEWAY_SHARED_SECRET=/ {print substr($0, index($0, "=") + 1); exit}' "${ENV_FILE}")"
cat <<EOF

Done.

Set this as the Worker secret GATEWAY_SHARED_SECRET (docs/SETUP.md, step 5):

  ${shared_secret}

It is also in ${ENV_FILE}; read it again with:
  sudo grep GATEWAY_SHARED_SECRET ${ENV_FILE}
EOF
if [[ "${java_ok}" != true ]]; then
  echo
  echo "WARNING: Java is not working yet. Students see \"Java is not available\" on the Java page."
  echo "Scroll up to \"Installing the Java runner\" for the reason (docs/SETUP.md, Java practice)."
fi
if [[ -z "${CLOUDFLARE_TUNNEL_TOKEN:-}" ]] && ! systemctl is-active --quiet cloudflared; then
  echo
  echo "cloudflared is not running yet. Re-run with CLOUDFLARE_TUNNEL_TOKEN=... (docs/SETUP.md, step 3)."
fi
