#!/usr/bin/env bash
# Installs the Java runner (java-runner/) on the VM. Run by provision.sh as
# root; safe to run again. Needs APP_USER (the gateway's user), APP_DIR and
# ENV_FILE from provision.sh.
set -euo pipefail

: "${REPO_DIR:?}" "${APP_USER:?}" "${APP_DIR:?}" "${ENV_FILE:?}"
JAVA_USER="javarunner"
SOCKET="/run/java-runner/runner.sock"

log() { printf '\n==> %s\n' "$*"; }
install_lf() { tr -d '\r' < "$1" > "$2" && chmod "$3" "$2"; }

log "Installing the Java runner"
if ! command -v javac >/dev/null || ! javac -version 2>&1 | grep -q 'javac 21'; then
  echo "JDK 21 is missing (openjdk-21-jdk-headless)." >&2
  exit 1
fi
id -u "${JAVA_USER}" >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "${JAVA_USER}"

# Ubuntu 24.04 and later stop unprivileged programs from creating user
# namespaces unless an AppArmor profile allows it; bubblewrap needs them.
if [[ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" == "1" ]]; then
  install_lf "${REPO_DIR}/infra/vm/apparmor-bwrap" /etc/apparmor.d/mysql-console-bwrap 0644
  apparmor_parser -r /etc/apparmor.d/mysql-console-bwrap
  echo "Installed the AppArmor profile that lets bubblewrap make sandboxes."
fi

# The same kind of sandbox the runner makes, as the runner's user.
if ! runuser -u "${JAVA_USER}" -- /usr/bin/bwrap --unshare-all --die-with-parent --new-session --cap-drop ALL \
  --ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/lib64 /lib64 --proc /proc --dev /dev --tmpfs /tmp \
  --remount-ro / /usr/bin/true; then
  echo "bubblewrap cannot make a sandbox on this VM, so the Java runner cannot run." >&2
  echo "Check 'sudo dmesg | grep -i apparmor' and docs/SETUP.md (Java)." >&2
  exit 1
fi
echo "bubblewrap sandbox works."

install -d -m 0755 "${APP_DIR}"
rm -rf "${APP_DIR}/java-runner.new"
cp -r "${REPO_DIR}/java-runner" "${APP_DIR}/java-runner.new"
rm -rf "${APP_DIR}/java-runner.new/node_modules" "${APP_DIR}/java-runner.new/test"
chown -R root:root "${APP_DIR}/java-runner.new"
chmod -R a+rX "${APP_DIR}/java-runner.new"
rm -rf "${APP_DIR}/java-runner.old"
if [[ -d "${APP_DIR}/java-runner" ]]; then mv "${APP_DIR}/java-runner" "${APP_DIR}/java-runner.old"; fi
mv "${APP_DIR}/java-runner.new" "${APP_DIR}/java-runner"

# The gateway finds the runner here; without it the Java page says Java is
# not available.
if ! grep -q '^JAVA_RUNNER_SOCKET=' "${ENV_FILE}"; then
  printf '# Java runner socket (java-runner/); remove to turn Java off.\nJAVA_RUNNER_SOCKET=%s\n' "${SOCKET}" >> "${ENV_FILE}"
fi

install_lf "${REPO_DIR}/infra/vm/java-runner.tmpfiles" /etc/tmpfiles.d/java-runner.conf 0644
systemd-tmpfiles --create /etc/tmpfiles.d/java-runner.conf
install_lf "${REPO_DIR}/infra/vm/java-runner.service" /etc/systemd/system/java-runner.service 0644
systemctl daemon-reload
systemctl enable java-runner
systemctl restart java-runner

# Compile and run a program through the socket, as the gateway's user.
hello='{"source":"public class Hello { public static void main(String[] a) { System.out.println(\"Hello from Java \" + (6 * 7)); } }"}'
for attempt in $(seq 1 30); do
  result="$(runuser -u "${APP_USER}" -- curl -sS --max-time 30 --unix-socket "${SOCKET}" \
    -H 'content-type: application/json' -d "${hello}" http://java-runner/run 2>&1 || true)"
  if grep -q 'Hello from Java 42' <<<"${result}"; then break; fi
  if [[ "${attempt}" -eq 30 ]]; then
    echo "The Java runner did not run a test program. Last answer: ${result}" >&2
    journalctl -u java-runner -n 50 --no-pager >&2
    exit 1
  fi
  sleep 1
done
echo "Java runner works: compiled and ran a test program."

hello_py='{"source":"print(\"Hello from Python\", 6 * 7)"}'
result="$(runuser -u "${APP_USER}" -- curl -sS --max-time 30 --unix-socket "${SOCKET}" \
  -H 'content-type: application/json' -d "${hello_py}" http://java-runner/python/run 2>&1 || true)"
if ! grep -q 'Hello from Python 42' <<<"${result}"; then
  echo "The Java runner did not run a Python test program. Answer: ${result}" >&2
  exit 1
fi
echo "Python works: ran a test program."
rm -rf "${APP_DIR}/java-runner.old"
