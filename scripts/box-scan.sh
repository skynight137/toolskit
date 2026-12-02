#!/usr/bin/env bash
# box-scan.sh — read-only box limitation scanner (toolskit).
# Canonical home: toolskit scripts/box-scan.sh. The box-limits skill
# (skills repo, skills/box-limits) routes here — it does not own a copy.
#
# Phases, in order (the skill's probe order):
#   1 SPECS       — what this box IS (OS, CPU/mem/disk, shape, identity, systemd)
#   2 CAPABILITY  — what this box CAN do (egress, DNS, packages, ports, devices)
#   3 LIMITATION  — what is blocked/denied (read-only mounts, missing devices,
#                   unreachable mirrors, keyring, cgroup, FakeDNS)
#
# Usage:
#   box-scan.sh [--json] [--out DIR] [--host NAME] [--timeout SEC]
#     --json        print machine-readable JSON to stdout (default: human summary)
#     --out DIR     write box-scan-<host>-<date>.txt + .json into DIR
#     --host NAME   override the hostname used in the report
#     --timeout SEC per-probe network timeout in seconds (default 8)
#
# Output: human-readable summary (default) AND/OR JSON (--json, or the .json
# sidecar with --out). The JSON is the machine-readable record: every check
# carries id, phase, status, evidence and a detail object, so later
# observation/analysis can filter by phase or status instead of re-probing.
#
# Safety:
#   - Read-only. No installs, no package changes, no writes outside --out,
#     no destructive probes. Network probes are HEAD/GET fetches of public
#     endpoints and DNS lookups only.
#   - No secrets are printed. Proxy URLs are redacted (userinfo stripped)
#     before any output; environment values are never dumped.
#   - The keyring probe creates a transient session keyring via the keyctl
#     syscall (python3 ctypes). It vanishes when the probe process exits;
#     it is a kernel object, not a filesystem write. Skipped if python3 is
#     absent.
#   - Every probe is guarded: a missing tool or a failed probe records
#     status "unknown" (or "missing") instead of aborting the scan.
#
# Exit code: 0 if the scan completed (even with limitations found),
# 2 on usage error, 1 on an internal failure (e.g. --out not writable).

set -u
PROG="box-scan.sh"
VERSION="1.0.0"
TIMEOUT=8
WANT_JSON=0
OUT_DIR=""
HOST_OVERRIDE=""

while [ $# -gt 0 ]; do
    case "$1" in
        --json) WANT_JSON=1; shift ;;
        --out) [ $# -ge 2 ] || { echo "$PROG: --out needs a directory" >&2; exit 2; }; OUT_DIR="$2"; shift 2 ;;
        --host) [ $# -ge 2 ] || { echo "$PROG: --host needs a name" >&2; exit 2; }; HOST_OVERRIDE="$2"; shift 2 ;;
        --timeout) [ $# -ge 2 ] || { echo "$PROG: --timeout needs seconds" >&2; exit 2; }; TIMEOUT="$2"; shift 2 ;;
        -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
        *) echo "$PROG: unknown option: $1" >&2; exit 2 ;;
    esac
done

# ---------------------------------------------------------------- helpers

# json_escape: escape a string for JSON (no trailing newline).
jesc() {
    local s="$1"
    s="${s//\\/\\\\}"
    s="${s//\"/\\\"}"
    s="${s//$'\n'/\\n}"
    s="${s//$'\r'/\\r}"
    s="${s//$'\t'/\\t}"
    printf '%s' "$s"
}

# redact_url: strip userinfo (user:pass@) from a URL. Never print credentials.
redact_url() {
    printf '%s' "$1" | sed -E 's#://[^/@]*@#://#'
}

# proxy_hostport: extract host:port from a (possibly credentialed) proxy URL.
proxy_hostport() {
    local u
    u="$(redact_url "$1")"
    u="${u#*://}"
    u="${u%%/*}"
    printf '%s' "$u"
}

HOSTNAME_VAL="$(hostname 2>/dev/null || echo unknown)"
[ -n "$HOST_OVERRIDE" ] && HOSTNAME_VAL="$HOST_OVERRIDE"
DATE_VAL="$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date +%Y-%m-%d)"
DATE_SHORT="$(date +%Y-%m-%d 2>/dev/null || echo unknown)"

# Checks accumulate as JSON objects (one per check) and human lines.
declare -a CHECKS_JSON=()
declare -a HUMAN_LINES=()

# add_check <id> <phase> <status> <name> <evidence> [detail_json]
# detail_json is a pre-built JSON object ({} if omitted); pass "" for none.
# JSON is built with printf (single-quoted format + %s args) so no
# double-quote escaping can corrupt the structure.
add_check() {
    # NOTE: do NOT use ${6:-{}} for the default — bash misparses a default
    # value containing } and appends a stray } to $6. Use $# explicitly.
    local id="$1" phase="$2" status="$3" name="$4" evidence="$5" detail=""
    [ $# -ge 6 ] && detail="$6"
    [ -z "$detail" ] && detail="{}"
    local obj
    printf -v obj '{"id":"%s","phase":"%s","status":"%s","name":"%s","evidence":"%s","detail":%s}' \
        "$(jesc "$id")" "$(jesc "$phase")" "$(jesc "$status")" "$(jesc "$name")" "$(jesc "$evidence")" "$detail"
    CHECKS_JSON+=("$obj")
    HUMAN_LINES+=("[$phase] [$status] $name — $evidence")
}

# curl_head_code <url> [extra curl args...] — HTTP status code, or 000.
# (curl -w prints 000 itself when no response arrives; do not append another.)
curl_head_code() {
    local url="$1"; shift
    local code
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time "$TIMEOUT" "$@" "$url" 2>/dev/null)"
    [ -z "$code" ] && code="000"
    printf '%s' "$code"
}

# resolve_local <name> — first A record from the local resolver, or empty.
resolve_local() {
    local name="$1" ip=""
    if command -v getent >/dev/null 2>&1; then
        ip="$(getent hosts "$name" 2>/dev/null | awk '{print $1}' | head -1)"
    fi
    if [ -z "$ip" ] && command -v dig >/dev/null 2>&1; then
        ip="$(dig +short "$name" A 2>/dev/null | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' | head -1)"
    fi
    printf '%s' "$ip"
}

# doh_status <name> — DNS-over-HTTPS Status field (0=NOERROR, 3=NXDOMAIN), or empty.
doh_status() {
    local name="$1" out=""
    if ! command -v curl >/dev/null 2>&1; then printf ''; return; fi
    out="$(curl -s --max-time "$TIMEOUT" "https://cloudflare-dns.com/dns-query?name=$name&type=A" -H 'accept: application/dns-json' 2>/dev/null)"
    if command -v python3 >/dev/null 2>&1 && [ -n "$out" ]; then
        printf '%s' "$out" | python3 -c "import json,sys
try:
    d=json.load(sys.stdin); print(d.get('Status',''))
except Exception:
    print('')" 2>/dev/null
    elif command -v jq >/dev/null 2>&1 && [ -n "$out" ]; then
        printf '%s' "$out" | jq -r '.Status // empty' 2>/dev/null
    fi
}

# doh_ips <name> — space-separated A records from DoH, or empty.
doh_ips() {
    local name="$1" out=""
    if ! command -v curl >/dev/null 2>&1; then printf ''; return; fi
    out="$(curl -s --max-time "$TIMEOUT" "https://cloudflare-dns.com/dns-query?name=$name&type=A" -H 'accept: application/dns-json' 2>/dev/null)"
    if command -v python3 >/dev/null 2>&1 && [ -n "$out" ]; then
        printf '%s' "$out" | python3 -c "import json,sys
try:
    d=json.load(sys.stdin)
    print(' '.join(a.get('data','') for a in d.get('Answer',[]) if a.get('type')==1))
except Exception:
    print('')" 2>/dev/null
    elif command -v jq >/dev/null 2>&1 && [ -n "$out" ]; then
        printf '%s' "$out" | jq -r '[.Answer[]? | select(.type==1) | .data] | join(" ")' 2>/dev/null
    fi
}

# ---------------------------------------------------------------- phase 1: SPECS

# specs.os
OS_PRETTY="unknown"
if [ -r /etc/os-release ]; then
    OS_PRETTY="$(grep -E '^PRETTY_NAME=' /etc/os-release 2>/dev/null | cut -d= -f2- | tr -d '"' || echo unknown)"
    [ -z "$OS_PRETTY" ] && OS_PRETTY="$(grep -E '^NAME=' /etc/os-release 2>/dev/null | cut -d= -f2- | tr -d '"') $(grep -E '^VERSION_ID=' /etc/os-release 2>/dev/null | cut -d= -f2- | tr -d '"')"
fi
KERNEL="$(uname -r 2>/dev/null || echo unknown)"
ARCH="$(uname -m 2>/dev/null || echo unknown)"
add_check "specs.os" "specs" "ok" "OS / kernel / arch" "$OS_PRETTY · kernel $KERNEL · $ARCH" "{\"os\":\"$(jesc "$OS_PRETTY")\",\"kernel\":\"$(jesc "$KERNEL")\",\"arch\":\"$(jesc "$ARCH")\"}"

# specs.cpu
NPROC="$(nproc 2>/dev/null || echo unknown)"
CPU_MODEL="$(grep -m1 -E '^model name' /proc/cpuinfo 2>/dev/null | cut -d: -f2- | sed 's/^ *//' || echo unknown)"
LOAD="$(awk '{print $1","$2","$3}' /proc/loadavg 2>/dev/null || echo unknown)"
add_check "specs.cpu" "specs" "ok" "CPU" "$NPROC cpu(s) · $CPU_MODEL · load $LOAD" "{\"nproc\":\"$(jesc "$NPROC")\",\"model\":\"$(jesc "$CPU_MODEL")\",\"loadavg\":\"$(jesc "$LOAD")\"}"

# specs.mem (TRAP note: /proc/meminfo may be host-scoped on shared hosts)
MEM_TOTAL="$(awk '/^MemTotal:/{print $2" "$3}' /proc/meminfo 2>/dev/null || echo unknown)"
CGROUP_MEM_MAX="$(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo "")"
if [ -n "$CGROUP_MEM_MAX" ] && [ "$CGROUP_MEM_MAX" != "max" ]; then
    MEM_STATUS="ok"
    MEM_NOTE="cgroup memory.max=$CGROUP_MEM_MAX"
else
    MEM_STATUS="ok"
    MEM_NOTE="no cgroup memory.max (unbounded or not present); /proc/meminfo may be host-scoped — sum own RSS, do not trust free"
fi
add_check "specs.mem" "specs" "$MEM_STATUS" "Memory" "MemTotal $MEM_TOTAL · $MEM_NOTE" "{\"memtotal\":\"$(jesc "$MEM_TOTAL")\",\"cgroup_memory_max\":\"$(jesc "${CGROUP_MEM_MAX:-none}")\"}"

# specs.disk
DISK_HOME="$(df -h "$HOME" 2>/dev/null | awk 'NR==2{printf "%s total, %s avail, %s used", $2, $4, $5}' || echo unknown)"
DISK_ROOT="$(df -h / 2>/dev/null | awk 'NR==2{printf "%s total, %s avail, %s used", $2, $4, $5}' || echo unknown)"
DISK_TMP="$(df -h /tmp 2>/dev/null | awk 'NR==2{printf "%s total, %s avail, %s used", $2, $4, $5}' || echo unknown)"
add_check "specs.disk" "specs" "ok" "Disk" "~ $DISK_HOME · / $DISK_ROOT · /tmp $DISK_TMP" "{\"home\":\"$(jesc "$DISK_HOME")\",\"root\":\"$(jesc "$DISK_ROOT")\",\"tmp\":\"$(jesc "$DISK_TMP")\"}"

# specs.shape — container / VM / bare
SHAPE="unknown"
SHAPE_EV=""
if [ -f /.dockerenv ]; then SHAPE="docker"; SHAPE_EV="/.dockerenv present"; fi
if [ -f /run/.containerenv ]; then SHAPE="container"; SHAPE_EV="/run/.containerenv present"; fi
if command -v systemd-detect-virt >/dev/null 2>&1; then
    VIRT="$(systemd-detect-virt 2>/dev/null || echo none)"
    if [ "$VIRT" != "none" ]; then SHAPE="$VIRT"; SHAPE_EV="systemd-detect-virt=$VIRT"; fi
fi
PID1="$(cat /proc/1/comm 2>/dev/null || echo unknown)"
CGROUP_SELF="$(head -1 /proc/self/cgroup 2>/dev/null || echo unknown)"
add_check "specs.shape" "specs" "ok" "Box shape" "$SHAPE · PID 1=$PID1 · cgroup=$CGROUP_SELF" "{\"shape\":\"$(jesc "$SHAPE")\",\"pid1\":\"$(jesc "$PID1")\",\"cgroup_self\":\"$(jesc "$CGROUP_SELF")\",\"evidence\":\"$(jesc "$SHAPE_EV")\"}"

# specs.systemd
SYSCTL_VER="$(systemctl --version 2>/dev/null | head -1 || echo "systemctl missing")"
if [ -d /run/systemd/system ]; then SYS_PRESENT="systemd running (PID 1 is systemd)"; SYS_STATUS="ok";
elif command -v systemctl >/dev/null 2>&1; then SYS_PRESENT="systemctl present but PID 1 is $PID1"; SYS_STATUS="limited";
else SYS_PRESENT="no systemd"; SYS_STATUS="limited"; fi
USER_MGR="unknown"
if systemctl --user --version >/dev/null 2>&1; then
    # systemctl --user needs XDG_RUNTIME_DIR; try the per-uid runtime dir if unset.
    # is-system-running exits non-zero for "degraded" too — that still means
    # the manager IS running, so read the state string, not just the exit code.
    _rt="${XDG_RUNTIME_DIR:-/run/user/$(id -u 2>/dev/null || echo 0)}"
    _state=""
    if [ -d "$_rt" ]; then _state="$(XDG_RUNTIME_DIR="$_rt" systemctl --user is-system-running 2>&1 || true)"; fi
    [ -z "$_state" ] && _state="$(systemctl --user is-system-running 2>&1 || true)"
    case "$_state" in
        running) USER_MGR="user manager running" ;;
        degraded) USER_MGR="user manager running (degraded — some units failed)" ;;
        *) USER_MGR="user manager not running (or unreachable from this shell: ${_state:-no output})" ;;
    esac
    unset _rt _state
fi
add_check "specs.systemd" "specs" "$SYS_STATUS" "systemd" "$SYS_PRESENT · $SYSCTL_VER · user: $USER_MGR" "{\"system\":\"$(jesc "$SYS_PRESENT")\",\"version\":\"$(jesc "$SYSCTL_VER")\",\"user_manager\":\"$(jesc "$USER_MGR")\"}"

# specs.identity
UID_N="$(id -u 2>/dev/null || echo unknown)"
USER_N="$(id -un 2>/dev/null || echo unknown)"
if sudo -n true 2>/dev/null; then SUDO="passwordless sudo: yes"; else SUDO="passwordless sudo: no"; fi
add_check "specs.identity" "specs" "ok" "Identity" "uid=$UID_N ($USER_N) · HOME=$HOME · $SUDO" "{\"uid\":\"$(jesc "$UID_N")\",\"user\":\"$(jesc "$USER_N")\",\"home\":\"$(jesc "$HOME")\",\"passwordless_sudo\":\"$(jesc "$SUDO")\"}"

# specs.home_persist — mount types for $HOME and /tmp (tmpfs = wiped on reboot)
HOME_FS="$(findmnt -no FSTYPE -T "$HOME" 2>/dev/null | head -1 || echo unknown)"
TMP_FS="$(findmnt -no FSTYPE -T /tmp 2>/dev/null | head -1 || echo unknown)"
if [ "$HOME_FS" = "tmpfs" ]; then HOME_PERSIST="HOME on tmpfs — wiped on reboot"; HOME_STATUS="limited";
else HOME_PERSIST="HOME on $HOME_FS — persists across reboot (verify with a marker if unsure)"; HOME_STATUS="ok"; fi
add_check "specs.home_persist" "specs" "$HOME_STATUS" "HOME persistence" "$HOME_PERSIST · /tmp on $TMP_FS" "{\"home_fs\":\"$(jesc "$HOME_FS")\",\"tmp_fs\":\"$(jesc "$TMP_FS")\"}"

# specs.shell
SHELL_N="${SHELL:-unknown}"
PATH_N="$(printf '%s' "${PATH:-}" | tr ':' '\n' | grep -c . || echo 0)"
add_check "specs.shell" "specs" "ok" "Shell / PATH" "shell=$SHELL_N · PATH has $PATH_N entries" "{\"shell\":\"$(jesc "$SHELL_N")\",\"path_entries\":\"$(jesc "$PATH_N")\"}"

# ---------------------------------------------------------------- phase 2: CAPABILITY

# Proxy detection (names + redacted host:port only — never credentials).
PROXY_URL=""
for v in http_proxy https_proxy HTTP_PROXY HTTPS_PROXY; do
    val="${!v:-}"
    if [ -n "$val" ]; then PROXY_URL="$val"; break; fi
done
if [ -n "$PROXY_URL" ]; then
    PROXY_HP="$(proxy_hostport "$PROXY_URL")"
    PROXY_NOTE="proxy set: $PROXY_HP"
else
    PROXY_HP=""
    PROXY_NOTE="no proxy env vars set"
fi
add_check "cap.proxy" "capability" "ok" "Proxy env" "$PROXY_NOTE" "{\"proxy_hostport\":\"$(jesc "$PROXY_HP")\",\"proxy_set\":$([ -n "$PROXY_URL" ] && echo true || echo false)}"

# cap.egress_direct — fetch with NO proxy.
DIRECT_CODE="000"
if command -v curl >/dev/null 2>&1; then
    DIRECT_CODE="$(curl_head_code "https://example.com" --noproxy '*')"
fi
if [ "$DIRECT_CODE" = "200" ]; then DIRECT_STATUS="ok"; DIRECT_NOTE="direct fetch https://example.com -> 200";
elif [ "$DIRECT_CODE" = "000" ]; then DIRECT_STATUS="blocked"; DIRECT_NOTE="direct fetch failed (000/timeout) — direct egress blocked or no route";
else DIRECT_STATUS="limited"; DIRECT_NOTE="direct fetch https://example.com -> HTTP $DIRECT_CODE"; fi
add_check "cap.egress_direct" "capability" "$DIRECT_STATUS" "Egress (direct, no proxy)" "$DIRECT_NOTE" "{\"http_code\":\"$(jesc "$DIRECT_CODE")\"}"

# cap.egress_proxy — fetch via the configured proxy (if any).
if [ -n "$PROXY_URL" ]; then
    PROXY_CODE="$(curl_head_code "https://example.com")"
    if [ "$PROXY_CODE" = "200" ]; then PROXY_STATUS="ok"; PROXY_EVIDENCE="proxy fetch https://example.com -> 200 via $PROXY_HP";
    elif [ "$PROXY_CODE" = "000" ]; then PROXY_STATUS="blocked"; PROXY_EVIDENCE="proxy fetch failed (000/timeout) via $PROXY_HP";
    else PROXY_STATUS="limited"; PROXY_EVIDENCE="proxy fetch https://example.com -> HTTP $PROXY_CODE via $PROXY_HP"; fi
    add_check "cap.egress_proxy" "capability" "$PROXY_STATUS" "Egress (via proxy)" "$PROXY_EVIDENCE" "{\"http_code\":\"$(jesc "$PROXY_CODE")\",\"proxy_hostport\":\"$(jesc "$PROXY_HP")\"}"
else
    add_check "cap.egress_proxy" "capability" "unknown" "Egress (via proxy)" "no proxy configured — nothing to test" "{\"proxy_hostport\":\"\"}"
fi

# cap.egress_hosts — which public hosts are reachable via the working path.
EGRESS_HOSTS="example.com github.com pypi.org registry-1.docker.io api.github.com"
HOSTS_OK=""; HOSTS_FAIL=""
if command -v curl >/dev/null 2>&1; then
    for h in $EGRESS_HOSTS; do
        code="$(curl_head_code "https://$h")"
        # Any HTTP response (even 404) means the host is reachable; 000 means no route/timeout.
        if [ "$code" != "000" ]; then
            HOSTS_OK="$HOSTS_OK $h:$code"
        else
            HOSTS_FAIL="$HOSTS_FAIL $h:$code"
        fi
    done
fi
HOSTS_OK="$(echo "$HOSTS_OK" | sed 's/^ //')"
HOSTS_FAIL="$(echo "$HOSTS_FAIL" | sed 's/^ //')"
if [ -z "$HOSTS_FAIL" ] && [ -n "$HOSTS_OK" ]; then HOSTS_STATUS="ok"; HOSTS_NOTE="all reachable: $HOSTS_OK";
elif [ -n "$HOSTS_OK" ]; then HOSTS_STATUS="limited"; HOSTS_NOTE="reachable: $HOSTS_OK · failed: $HOSTS_FAIL";
else HOSTS_STATUS="blocked"; HOSTS_NOTE="none reachable: $HOSTS_FAIL"; fi
add_check "cap.egress_hosts" "capability" "$HOSTS_STATUS" "Egress (host reachability)" "$HOSTS_NOTE" "{\"reachable\":\"$(jesc "$HOSTS_OK")\",\"failed\":\"$(jesc "$HOSTS_FAIL")\"}"

# cap.dns_resolver — nameservers in force.
NS="$(grep -E '^nameserver' /etc/resolv.conf 2>/dev/null | awk '{print $2}' | tr '\n' ' ' | sed 's/ $//' || echo unknown)"
add_check "cap.dns_resolver" "capability" "ok" "DNS resolver" "nameservers: $NS" "{\"nameservers\":\"$(jesc "$NS")\"}"

# cap.dns_real — resolve a real domain via the local resolver.
REAL_IP="$(resolve_local "example.com")"
if [ -n "$REAL_IP" ]; then REAL_NOTE="example.com -> $REAL_IP (local resolver)"; else REAL_NOTE="example.com: local resolver returned nothing"; fi
add_check "cap.dns_real" "capability" "ok" "DNS (real domain)" "$REAL_NOTE" "{\"example_com_ip\":\"$(jesc "$REAL_IP")\"}"

# cap.dns_fakedns — THE FakeDNS check.
# A .invalid name can never resolve (RFC 2606). If the local resolver
# returns an A record for it, the resolver fabricates answers. Cross-check
# with DNS-over-HTTPS: DoH Status 3 = NXDOMAIN (the name truly does not exist).
FAKE_NAME="fakedns-probe-$(head -c4 /dev/urandom 2>/dev/null | od -An -tx1 2>/dev/null | tr -d ' \n' || echo deadbeef).invalid"
FAKE_LOCAL="$(resolve_local "$FAKE_NAME")"
FAKE_DOH="$(doh_status "$FAKE_NAME")"
DOH_REAL_IPS="$(doh_ips "example.com")"
FAKE_DETAIL="{\"probe_name\":\"$(jesc "$FAKE_NAME")\",\"local_answer\":\"$(jesc "$FAKE_LOCAL")\",\"doh_status\":\"$(jesc "$FAKE_DOH")\",\"doh_example_com\":\"$(jesc "$DOH_REAL_IPS")\",\"local_example_com\":\"$(jesc "$REAL_IP")\"}"
if [ -n "$FAKE_LOCAL" ]; then
    # Local resolver answered a name that cannot exist.
    if [ "$FAKE_DOH" = "3" ]; then
        FAKE_STATUS="blocked"
        FAKE_NOTE="FakeDNS CONFIRMED: local resolver returns $FAKE_LOCAL for nonexistent $FAKE_NAME, but DoH says NXDOMAIN (Status 3). Local DNS answers are fabricated — do not trust getent/dig IPs on this box."
    elif [ -n "$FAKE_DOH" ]; then
        FAKE_STATUS="limited"
        FAKE_NOTE="FakeDNS LIKELY: local resolver returns $FAKE_LOCAL for nonexistent $FAKE_NAME (DoH Status $FAKE_DOH, inconclusive)."
    else
        FAKE_STATUS="limited"
        FAKE_NOTE="FakeDNS LIKELY: local resolver returns $FAKE_LOCAL for nonexistent $FAKE_NAME (DoH cross-check unavailable)."
    fi
    # Extra signal: real domain also gets a fake-range IP.
    case "$REAL_IP" in
        198.18.*|198.19.*) FAKE_NOTE="$FAKE_NOTE Real domain example.com also resolves to $REAL_IP (fake range) while DoH gives $DOH_REAL_IPS." ;;
    esac
else
    if [ "$FAKE_DOH" = "3" ]; then
        FAKE_STATUS="ok"
        FAKE_NOTE="No FakeDNS: local resolver returns nothing for nonexistent $FAKE_NAME, DoH agrees (NXDOMAIN)."
    elif [ -n "$FAKE_DOH" ]; then
        FAKE_STATUS="ok"
        FAKE_NOTE="No FakeDNS detected: local resolver returns nothing for $FAKE_NAME (DoH Status $FAKE_DOH)."
    else
        FAKE_STATUS="unknown"
        FAKE_NOTE="FakeDNS check inconclusive: local resolver returns nothing for $FAKE_NAME, DoH unreachable."
    fi
fi
add_check "cap.dns_fakedns" "capability" "$FAKE_STATUS" "DNS (FakeDNS?)" "$FAKE_NOTE" "$FAKE_DETAIL"

# cap.pkg — package managers present.
PKG_LIST=""
for p in apt apt-get dnf yum apk pip pip3 npm cargo nix-env gem go rustc gcc make; do
    if command -v "$p" >/dev/null 2>&1; then
        ver="$("$p" --version 2>/dev/null | head -1 | cut -c1-60 || echo present)"
        PKG_LIST="$PKG_LIST $p($ver)"
    fi
done
PKG_LIST="$(echo "$PKG_LIST" | sed 's/^ //')"
if [ -n "$PKG_LIST" ]; then PKG_NOTE="available: $PKG_LIST"; else PKG_NOTE="no common package manager found"; fi
# PEP 668 (externally-managed Python) check.
if [ -f /usr/lib/python3.11/EXTERNALLY-MANAGED ] || [ -f /usr/lib/python3.12/EXTERNALLY-MANAGED ] || ls /usr/lib/python3*/EXTERNALLY-MANAGED >/dev/null 2>&1; then
    PKG_NOTE="$PKG_NOTE · PEP 668 externally-managed Python (pip --user needs --break-system-packages)"
fi
add_check "cap.pkg" "capability" "ok" "Package managers" "$PKG_NOTE" "{\"managers\":\"$(jesc "$PKG_LIST")\"}"

# cap.ports — listening TCP ports.
PORTS=""
if command -v ss >/dev/null 2>&1; then
    PORTS="$(ss -tln 2>/dev/null | awk 'NR>1{print $4}' | sort -u | tr '\n' ' ' | sed 's/ $//')"
elif command -v netstat >/dev/null 2>&1; then
    PORTS="$(netstat -tln 2>/dev/null | awk 'NR>2{print $4}' | sort -u | tr '\n' ' ' | sed 's/ $//')"
fi
if [ -n "$PORTS" ]; then PORTS_NOTE="listening TCP: $PORTS"; else PORTS_NOTE="no listening TCP ports found (or ss/netstat unavailable)"; fi
add_check "cap.ports" "capability" "ok" "Listening ports" "$PORTS_NOTE" "{\"listening_tcp\":\"$(jesc "$PORTS")\"}"

# cap.binaries — key tools present.
BIN_LIST=""
for b in docker podman node python3 git curl jq tailscale kubectl helm terraform ansible; do
    if command -v "$b" >/dev/null 2>&1; then
        BIN_LIST="$BIN_LIST $b"
    fi
done
BIN_LIST="$(echo "$BIN_LIST" | sed 's/^ //')"
if [ -n "$BIN_LIST" ]; then BIN_NOTE="present: $BIN_LIST"; else BIN_NOTE="none of the key binaries found"; fi
add_check "cap.binaries" "capability" "ok" "Key binaries" "$BIN_NOTE" "{\"present\":\"$(jesc "$BIN_LIST")\"}"

# cap.devices — /dev/net/tun and /dev/fuse.
if [ -e /dev/net/tun ]; then TUN_NOTE="/dev/net/tun present"; TUN_STATUS="ok"; else TUN_NOTE="/dev/net/tun MISSING — no TUN device (VPN must be userspace)"; TUN_STATUS="missing"; fi
if [ -e /dev/fuse ]; then FUSE_NOTE="/dev/fuse present"; FUSE_STATUS="ok"; else FUSE_NOTE="/dev/fuse MISSING — fuse-overlayfs / overlay mounts unavailable"; FUSE_STATUS="missing"; fi
add_check "cap.dev_tun" "capability" "$TUN_STATUS" "Device /dev/net/tun" "$TUN_NOTE" "{\"present\":$([ -e /dev/net/tun ] && echo true || echo false)}"
add_check "cap.dev_fuse" "capability" "$FUSE_STATUS" "Device /dev/fuse" "$FUSE_NOTE" "{\"present\":$([ -e /dev/fuse ] && echo true || echo false)}"

# cap.cgroup — hierarchy and writability (read-only probe: presence + limits).
CGROUP_FS="$(stat -f -c %T /sys/fs/cgroup 2>/dev/null || echo unknown)"
CGROUP_NOTE="fs=$CGROUP_FS · self=$(head -1 /proc/self/cgroup 2>/dev/null || echo ?)"
if [ -r /sys/fs/cgroup/cgroup.controllers ]; then CGROUP_NOTE="$CGROUP_NOTE · controllers=$(cat /sys/fs/cgroup/cgroup.controllers 2>/dev/null | tr ' ' ',')"; fi
add_check "cap.cgroup" "capability" "ok" "cgroup" "$CGROUP_NOTE" "{\"fs\":\"$(jesc "$CGROUP_FS")\"}"

# cap.keyring — can this shell context create a session keyring?
# Transient kernel object (vanishes with the probe process), not a write.
KEYRING_STATUS="unknown"; KEYRING_NOTE="keyring probe skipped (python3 missing)"
if command -v python3 >/dev/null 2>&1; then
    KEYRING_OUT="$(python3 - <<'PYEOF' 2>&1
import ctypes, os
try:
    libc = ctypes.CDLL("libc.so.6", use_errno=True)
    res = libc.syscall(250, 1, 0, 0, 0, 0)  # SYS_keyctl, JOIN_SESSION_KEYRING
    err = ctypes.get_errno()
    if res >= 0:
        print("OK id=%d" % res)
    else:
        print("FAIL errno=%d %s" % (err, os.strerror(err)))
except Exception as e:
    print("ERROR %s" % e)
PYEOF
)"
    case "$KEYRING_OUT" in
        OK*) KEYRING_STATUS="ok"; KEYRING_NOTE="session keyring creation works from this shell ($KEYRING_OUT). Note: keyring behaviour can differ per context (systemd services have failed here before) — verify in that context if you run container runtimes under systemd." ;;
        FAIL*) KEYRING_STATUS="blocked"; KEYRING_NOTE="session keyring creation DENIED from this shell: $KEYRING_OUT (container runtimes that create a keyring, e.g. crun, will fail)" ;;
        *) KEYRING_STATUS="unknown"; KEYRING_NOTE="keyring probe inconclusive: $KEYRING_OUT" ;;
    esac
fi
add_check "cap.keyring" "capability" "$KEYRING_STATUS" "Kernel keyring" "$KEYRING_NOTE" "{}"

# ---------------------------------------------------------------- phase 3: LIMITATION

# lim.mount_ro — read-only mounts on key paths.
RO_MOUNTS=""
for p in / /usr /etc /opt "$HOME" /tmp /var; do
    if findmnt -no OPTIONS -T "$p" 2>/dev/null | grep -q -w ro; then
        RO_MOUNTS="$RO_MOUNTS $p"
    fi
done
RO_MOUNTS="$(echo "$RO_MOUNTS" | sed 's/^ //')"
if [ -n "$RO_MOUNTS" ]; then
    add_check "lim.mount_ro" "limitation" "limited" "Read-only mounts" "read-only: $RO_MOUNTS" "{\"read_only_paths\":\"$(jesc "$RO_MOUNTS")\"}"
else
    add_check "lim.mount_ro" "limitation" "ok" "Read-only mounts" "no read-only mounts on / /usr /etc /opt \$HOME /tmp /var" "{\"read_only_paths\":\"\"}"
fi

# lim.fuse_missing — already probed as cap.dev_fuse; restate as a limitation.
if [ ! -e /dev/fuse ]; then
    add_check "lim.fuse_missing" "limitation" "blocked" "No /dev/fuse" "overlay storage driver unusable; containers need VFS (disk-heavy) or fuse-overlayfs via a different path" "{}"
fi

# lim.tun_missing
if [ ! -e /dev/net/tun ]; then
    add_check "lim.tun_missing" "limitation" "blocked" "No /dev/net/tun" "no kernel TUN — VPN/Tailscale must run userspace (SOCKS only, no direct overlay dial)" "{}"
fi

# lim.keyring — restate a blocked keyring probe as a limitation.
if [ "$KEYRING_STATUS" = "blocked" ]; then
    add_check "lim.keyring" "limitation" "blocked" "Keyring creation denied" "crun / container runtimes that create a session keyring will fail in this context" "{}"
fi

# lim.cgroup_restricted — no memory limit file, or cgroup v1 vs v2 notes.
if [ -z "$CGROUP_MEM_MAX" ]; then
    add_check "lim.cgroup" "limitation" "limited" "cgroup limits" "no memory.max visible — the box may be unbounded or the limit may be enforced elsewhere (do not assume the host's RAM is yours)" "{}"
fi

# lim.apt_mirror — reachability of each apt source host (via working egress).
if command -v apt-get >/dev/null 2>&1 || command -v apt >/dev/null 2>&1; then
    APT_HOSTS="$(grep -rhoP "https?://[a-z0-9.-]+" /etc/apt/sources.list /etc/apt/sources.list.d/ 2>/dev/null | sed -E 's#https?://##' | sort -u | tr '\n' ' ')"
    APT_HOSTS="$(echo "$APT_HOSTS" | sed 's/ $//')"
    if [ -n "$APT_HOSTS" ]; then
        MIRROR_OK=""; MIRROR_FAIL=""
        for h in $APT_HOSTS; do
            # Test the host root over the working egress path (short timeout).
            code="$(curl_head_code "https://$h" 2>/dev/null)"
            if [ "$code" = "000" ]; then code="$(curl_head_code "http://$h" 2>/dev/null)"; fi
            # Any HTTP response means the host answers; 000 means no route/timeout.
            if [ "$code" != "000" ]; then
                MIRROR_OK="$MIRROR_OK $h:$code"
            else
                MIRROR_FAIL="$MIRROR_FAIL $h:$code"
            fi
        done
        MIRROR_OK="$(echo "$MIRROR_OK" | sed 's/^ //')"
        MIRROR_FAIL="$(echo "$MIRROR_FAIL" | sed 's/^ //')"
        if [ -n "$MIRROR_FAIL" ]; then
            add_check "lim.apt_mirror" "limitation" "blocked" "apt mirror reachability" "unreachable/slow mirror(s): $MIRROR_FAIL · reachable: ${MIRROR_OK:-none} — apt-get update will stall or fail (exit 100) on the bad mirror; drop it from sources" "{\"unreachable\":\"$(jesc "$MIRROR_FAIL")\",\"reachable\":\"$(jesc "$MIRROR_OK")\"}"
        else
            add_check "lim.apt_mirror" "limitation" "ok" "apt mirror reachability" "all apt hosts reachable: $MIRROR_OK" "{\"reachable\":\"$(jesc "$MIRROR_OK")\"}"
        fi
    else
        add_check "lim.apt_mirror" "limitation" "unknown" "apt mirror reachability" "apt present but no source hosts parsed" "{}"
    fi
fi

# lim.disk_pressure — any key mount over 90% used.
for p in / "$HOME" /tmp; do
    use="$(df -P "$p" 2>/dev/null | awk 'NR==2{print $5}' | tr -d '%')"
    if [ -n "$use" ] && [ "$use" -ge 90 ] 2>/dev/null; then
        add_check "lim.disk_pressure" "limitation" "limited" "Disk pressure" "$p is ${use}% full" "{\"path\":\"$(jesc "$p")\",\"used_pct\":\"$(jesc "$use")\"}"
    fi
done

# lim.mem_trap — /proc/meminfo vs cgroup: if cgroup max is far below MemTotal,
# free(1) is lying (host-scoped). If no cgroup max, the trap is unverifiable.
if [ -n "$CGROUP_MEM_MAX" ] && [ "$CGROUP_MEM_MAX" != "max" ]; then
    MEM_KB="$(awk '/^MemTotal:/{print $2}' /proc/meminfo 2>/dev/null || echo 0)"
    if [ "$MEM_KB" -gt 0 ] && [ "$CGROUP_MEM_MAX" -lt "$((MEM_KB * 1024 / 2))" ] 2>/dev/null; then
        add_check "lim.mem_trap" "limitation" "trap" "Memory accounting trap" "cgroup memory.max ($CGROUP_MEM_MAX B) is far below /proc MemTotal ($MEM_KB kB) — free(1) reports the host, not this box" "{\"cgroup_memory_max\":\"$(jesc "$CGROUP_MEM_MAX")\",\"memtotal_kb\":\"$(jesc "$MEM_KB")\"}"
    fi
fi

# lim.fakedns — restate a confirmed FakeDNS as a limitation (it breaks tools
# that trust local DNS answers: getent, dig, and anything resolving directly).
if [ "$FAKE_STATUS" = "blocked" ] || [ "$FAKE_STATUS" = "limited" ]; then
    add_check "lim.fakedns" "limitation" "blocked" "FakeDNS in force" "local resolver fabricates A records (see cap.dns_fakedns) — any tool that resolves directly gets fake IPs; use DNS-over-HTTPS to verify real addresses" "{}"
fi

# lim.egress_blocked — restate blocked egress paths as limitations.
if [ "$DIRECT_STATUS" = "blocked" ] && [ "${PROXY_STATUS:-}" = "blocked" ]; then
    add_check "lim.egress" "limitation" "blocked" "No working egress" "neither direct nor proxy fetch reaches the internet" "{}"
elif [ "$DIRECT_STATUS" = "blocked" ]; then
    add_check "lim.egress" "limitation" "limited" "Direct egress blocked" "direct fetch fails; proxy egress is the only path out" "{}"
fi

# ---------------------------------------------------------------- output

# Summary counts (grep the recorded check JSON — each check is one line).
count_status() {
    local want="$1"
    printf '%s\n' "${CHECKS_JSON[@]}" | grep -c "\"status\":\"$want\"" 2>/dev/null || true
}
N_TOTAL="${#CHECKS_JSON[@]}"
N_OK="$(count_status ok)"
N_LIMITED="$(count_status limited)"
N_BLOCKED="$(count_status blocked)"
N_MISSING="$(count_status missing)"
N_UNKNOWN="$(count_status unknown)"
N_TRAP="$(count_status trap)"

# Human-readable report.
HUMAN_TXT="box-scan $VERSION — $HOSTNAME_VAL ($DATE_VAL)
Phases: SPECS -> CAPABILITY -> LIMITATION
Checks: $N_TOTAL total · $N_OK ok · $N_LIMITED limited · $N_BLOCKED blocked · $N_MISSING missing · $N_UNKNOWN unknown · $N_TRAP trap

"
for line in "${HUMAN_LINES[@]}"; do
    HUMAN_TXT+="$line
"
done
HUMAN_TXT+="
Limitations (blocked/limited/trap):
"
for c in "${CHECKS_JSON[@]}"; do
    if printf '%s' "$c" | grep -q '"status":"blocked"\|"status":"limited"\|"status":"trap"'; then
        id="$(printf '%s' "$c" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)"
        name="$(printf '%s' "$c" | grep -o '"name":"[^"]*"' | head -1 | cut -d'"' -f4)"
        ev="$(printf '%s' "$c" | grep -o '"evidence":"[^"]*"' | head -1 | cut -d'"' -f4)"
        HUMAN_TXT+=" - [$id] $name: $ev
"
    fi
done

# JSON document (printf-built, same reason as add_check).
printf -v JSON_DOC '{"schema":"box-scan/1","version":"%s","generated_at":"%s","host":"%s","summary":{"total":%s,"ok":%s,"limited":%s,"blocked":%s,"missing":%s,"unknown":%s,"trap":%s},"checks":[' \
    "$VERSION" "$(jesc "$DATE_VAL")" "$(jesc "$HOSTNAME_VAL")" "$N_TOTAL" "$N_OK" "$N_LIMITED" "$N_BLOCKED" "$N_MISSING" "$N_UNKNOWN" "$N_TRAP"
first=1
for c in "${CHECKS_JSON[@]}"; do
    if [ "$first" = "1" ]; then JSON_DOC+="$c"; first=0; else JSON_DOC+=",$c"; fi
done
JSON_DOC+="]}"

if [ -n "$OUT_DIR" ]; then
    mkdir -p "$OUT_DIR" 2>/dev/null || { echo "$PROG: cannot create $OUT_DIR" >&2; exit 1; }
    TXT_PATH="$OUT_DIR/box-scan-$HOSTNAME_VAL-$DATE_SHORT.txt"
    JSON_PATH="$OUT_DIR/box-scan-$HOSTNAME_VAL-$DATE_SHORT.json"
    printf '%s' "$HUMAN_TXT" > "$TXT_PATH" || { echo "$PROG: cannot write $TXT_PATH" >&2; exit 1; }
    printf '%s' "$JSON_DOC" > "$JSON_PATH" || { echo "$PROG: cannot write $JSON_PATH" >&2; exit 1; }
    # Validate the JSON we just wrote (jq if present, else python3).
    if command -v jq >/dev/null 2>&1; then
        jq -e . "$JSON_PATH" >/dev/null 2>&1 || { echo "$PROG: generated JSON is invalid" >&2; exit 1; }
    elif command -v python3 >/dev/null 2>&1; then
        python3 -c "import json,sys; json.load(open('$JSON_PATH'))" 2>/dev/null || { echo "$PROG: generated JSON is invalid" >&2; exit 1; }
    fi
    echo "wrote $TXT_PATH"
    echo "wrote $JSON_PATH"
fi

if [ "$WANT_JSON" = "1" ]; then
    printf '%s\n' "$JSON_DOC"
else
    printf '%s' "$HUMAN_TXT"
fi
exit 0
