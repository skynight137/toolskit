# shellcheck shell=bash
# Android toolchain (SDK) installer. Sourced by install.sh.
# Java itself lives in java.sh (sourced before this file): what used
# to be one lane is two now — install_java below is java.sh's, called
# as this lane's prerequisite.
# ── Egress proxy for sdkmanager (muse-hop only) ─────────────────────────────
# sdkmanager is a Java program, and Java does not read the proxy env vars
# (https_proxy) that curl/wget use — so on muse-hop, where direct egress
# is blocked and all traffic goes through http://hatch-egress-proxy:3128,
# sdkmanager dies "IO exception while downloading manifest". Two more
# Java-specific quirks stack on top:
#   1. Java prefers IPv6 and the proxy's IPv6 path resets the connection
#      ("Connection reset" even for plain HTTP) — force IPv4.
#   2. The proxy MITMs TLS with the "Hatch Sandbox Egress CA"; Java's
#      cacerts does not trust it (curl does, via the system CA bundle),
#      so HTTPS fails with PKIX path building failed — point Java at a
#      truststore built from the platform CA bundle.
# On ibox there is no proxy (direct egress works), so this is a no-op
# there: the helper returns empty when no https_proxy is set.
# The truststore holds only public CA certs (no secrets); its password
# is the Java default "changeit", as is standard for a truststore.
android_jvm_proxy_opts() {
  local proxy="${https_proxy:-${HTTPS_PROXY:-}}"
  [[ -n "$proxy" ]] || return 0
  # Strip scheme and userinfo, split host:port.
  local hostport="${proxy#*://}"
  hostport="${hostport#*@}"
  hostport="${hostport%%/*}"
  local host="${hostport%%:*}"
  local port="${hostport##*:}"
  [[ -n "$host" && -n "$port" && "$port" != "$hostport" ]] \
    || { warn "cannot parse proxy URL for sdkmanager (using no proxy opts)"; return 0; }

  local bundle="${SSL_CERT_FILE:-/etc/ssl/certs/ca-certificates.crt}"
  local ts="$XDG_DATA_HOME/java/egress-truststore.p12"
  local ts_sha="$ts.sha256"
  local bundle_sha=""
  bundle_sha="$(sha256sum "$bundle" 2>/dev/null | cut -d' ' -f1 || true)"
  if [[ ! -f "$ts" ]] || [[ ! -f "$ts_sha" ]] \
     || [[ "$(cat "$ts_sha" 2>/dev/null)" != "$bundle_sha" ]]; then
    echo "  Building Java truststore from the platform CA bundle (egress proxy CA)..." >&2
    mkdir -p "$(dirname "$ts")"
    rm -f "$ts"
    # The bundle is the system CAs + the platform egress CA appended.
    # Import only the platform-added CA(s) (self-signed, subject naming
    # the egress CA) — importing all 121 certs one-by-one takes minutes.
    # Fall back to all certs when no platform CA matches by name.
    local tmpdir
    tmpdir="$(mktemp -d)"
    ( cd "$tmpdir" && awk '/BEGIN CERTIFICATE/{n++} {print > ("cert" n ".pem")}' "$bundle" )
    local found=0 f subj
    for f in "$tmpdir"/cert*.pem; do
      subj="$(openssl x509 -noout -subject -in "$f" 2>/dev/null || true)"
      case "$subj" in
        *Egress*|*Hatch*)
          "$JAVA_HOME/bin/keytool" -importcert -noprompt -trustcacerts \
            -alias "egress-ca-$found" -file "$f" -keystore "$ts" \
            -storetype PKCS12 -storepass changeit >/dev/null 2>&1 && found=$((found + 1))
          ;;
      esac
    done
    if (( found == 0 )); then
      warn "no platform egress CA matched by name — importing all bundle certs (slow)"
      local i=0
      for f in "$tmpdir"/cert*.pem; do
        i=$((i + 1))
        "$JAVA_HOME/bin/keytool" -importcert -noprompt -trustcacerts \
          -alias "cert-$i" -file "$f" -keystore "$ts" \
          -storetype PKCS12 -storepass changeit >/dev/null 2>&1 || true
      done
    fi
    rm -rf "$tmpdir"
    [[ -f "$ts" ]] || die "failed to build Java truststore $ts"
    printf '%s' "$bundle_sha" > "$ts_sha"
    ok "Java truststore built: $ts" >&2
  fi

  # NOTE: this function is used inside $(...) to build JAVA_TOOL_OPTIONS,
  # so ONLY the final printf below may write to stdout — every diagnostic
  # above goes to stderr (warn/die already do; echo/ok are redirected).

  printf '%s' "-Djava.net.preferIPv4Stack=true -Dhttp.proxyHost=$host -Dhttp.proxyPort=$port -Dhttps.proxyHost=$host -Dhttps.proxyPort=$port -Djavax.net.ssl.trustStore=$ts -Djavax.net.ssl.trustStorePassword=changeit -Djavax.net.ssl.trustStoreType=PKCS12"
}

# ── Android toolchain ─────────────────────────────────────────────────────────
accept_licenses() {
  mkdir -p "$SDK/licenses"
  printf "\n8933bad161af4178b1185d1a37fbf41ea5269c55\n"   > "$SDK/licenses/android-sdk-license"
  printf "\n84831b9409646a918e30573bab4c9c91346d8abd\n"  >> "$SDK/licenses/android-sdk-license"
  printf "\nd56f5187479451eabf01fb78af6dfcb131a6481e\n"  >> "$SDK/licenses/android-sdk-license"
  printf "\n33b6a2b64607f11b759f320ef9dff4ae5c47d97a\n"   > "$SDK/licenses/google-gdk-license"
  printf "\nd56f5187479451eabf01fb78af6dfcb131a6481e\n"   > "$SDK/licenses/android-googletv-license"
  printf "\n601085b94cd77f0b54ff86406957099ebe79c4d7\n"   > "$SDK/licenses/android-sdk-preview-license"
  ok "SDK license files written"

  echo "  Running sdkmanager --licenses (auto-accepting all)..."
  local log_file
  local pipeline_status
  log_file="$(mktemp)"
  set +e
  yes | ANDROID_HOME="$SDK" \
        JAVA_HOME="$JAVA_HOME" \
        JAVA_TOOL_OPTIONS="$JAVA_TOOL_OPTS_VALUE $(android_jvm_proxy_opts)" \
        "$SDK/cmdline-tools/latest/bin/sdkmanager" \
          --sdk_root="$SDK" --licenses >"$log_file" 2>&1
  pipeline_status=("${PIPESTATUS[@]}")
  set -e
  if (( pipeline_status[1] != 0 )); then
    cat "$log_file" >&2
    rm -f "$log_file"
    die "sdkmanager license acceptance failed"
  fi
  grep -v "^$" "$log_file" | grep -v "^-" | grep -v "^Terms" | tail -5 || true
  rm -f "$log_file"
  ok "Licenses accepted"
}

install_cmdline_tools() {
  need_cmd wget
  need_cmd unzip
  local TMP_ZIP="${XDG_DATA_HOME:-$HOME/.local/share}/_cmdline-tools.zip"
  local TMP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/_cmdline-tools-extract"
  echo "  Downloading cmdline-tools..."
  wget -q --show-progress -O "$TMP_ZIP" "$CMDLINE_TOOLS_URL" \
    || die "cmdline-tools download failed"
  verify_pinned_asset "$TMP_ZIP" "$CMDLINE_TOOLS_SIZE" "$CMDLINE_TOOLS_SHA256" "cmdline-tools"
  echo "  Extracting cmdline-tools..."
  mkdir -p "$TMP_DIR"
  unzip -q -o "$TMP_ZIP" -d "$TMP_DIR"
  # Canonical layout is $SDK/cmdline-tools/latest/ — a bare `sdkmanager`
  # (no --sdk_root) determines the SDK root from its own location and
  # fails "Could not determine SDK root" when the tools sit directly
  # under $SDK/cmdline-tools/ (e2e ibox 2026-12-08). The kit always
  # passes --sdk_root itself, so install worked; a user running plain
  # sdkmanager hit this. Install into latest/ so both paths work.
  rm -rf "$SDK/cmdline-tools"
  mkdir -p "$SDK/cmdline-tools"
  mv "$TMP_DIR/cmdline-tools" "$SDK/cmdline-tools/latest"
  rm -rf "$TMP_DIR" "$TMP_ZIP"
  chmod +x "$SDK/cmdline-tools/latest/bin/sdkmanager"
  ok "cmdline-tools installed: $SDK/cmdline-tools/latest"
}

install_sdk_pkg() {
  local pkg="$1"
  local label="$2"

  echo "  Installing $label..."
  local log_file
  log_file="$(mktemp)"
  # Retry: sdkmanager fetches a manifest over the egress proxy and the
  # fetch is flaky ("IO exception while downloading manifest" -> "Failed
  # to find package 'platform-tools'", --all run 2026-12-08; the solo run
  # right after succeeded). 3 attempts, 15s apart; a deterministic failure
  # (bad package name) fails 3x and dies the same way as before.
  local _attempt=1 _rc=0
  while (( _attempt <= 3 )); do
    if ANDROID_HOME="$SDK" \
         JAVA_HOME="$JAVA_HOME" \
         JAVA_TOOL_OPTIONS="$JAVA_TOOL_OPTS_VALUE $(android_jvm_proxy_opts)" \
         "$SDK/cmdline-tools/latest/bin/sdkmanager" \
           --sdk_root="$SDK" "$pkg" >"$log_file" 2>&1; then
      _rc=0; break
    fi
    _rc=$?
    if (( _attempt < 3 )); then
      echo "  sdkmanager $pkg failed (attempt $_attempt/3) — retrying in 15s..."
      sleep 15
    fi
    _attempt=$(( _attempt + 1 ))
  done
  if (( _rc != 0 )); then
    cat "$log_file" >&2
    rm -f "$log_file"
    die "Android SDK package installation failed: $pkg"
  fi
  grep -Ev "^$|^\[=|Preparing|Unzipping|Warning: File|^Done" "$log_file" |
    tail -5 || true
  rm -f "$log_file"
  ok "$label installed"
}

install_android_tools() {
  step "Android toolchain preflight"
  need_cmd wget
  need_cmd unzip
  need_cmd tar
  need_cmd curl
  local AVAIL_GB
  AVAIL_GB=$(df --output=avail -BG "$WORKSPACE" | tail -1 | tr -d 'G' | xargs)
  echo "  Workspace disk: ${AVAIL_GB} GB available (need ~5 GB)"
  [[ "$AVAIL_GB" -ge 5 ]] || die "Need at least 5 GB free in $WORKSPACE. Currently ${AVAIL_GB} GB."

  step "Creating persistent toolchain directories"
  mkdir -p "$SDK" "$JAVA_HOME" "$XDG_BIN_HOME" "${XDG_DATA_HOME:-$HOME/.local/share}"
  ok "Created: ${XDG_DATA_HOME:-$HOME/.local/share}/{android-sdk, java}"

  step "Android cmdline-tools and Java prerequisites"
  install_cmdline_tools &
  local cmdline_tools_pid=$!
  install_java &
  local java_pid=$!
  wait_for_jobs "Android prerequisite installation" "$cmdline_tools_pid" "$java_pid"

  step "SDK licenses"
  accept_licenses

  step "Android SDK packages"
  install_sdk_pkg "platform-tools" "platform-tools"
  install_sdk_pkg "platforms;$ANDROID_PLATFORM" "Android platform $ANDROID_PLATFORM"
  install_sdk_pkg "build-tools;$ANDROID_BUILD_TOOLS" "Android build tools $ANDROID_BUILD_TOOLS"

  symlink_bins "$SDK/cmdline-tools/latest/bin" sdkmanager avdmanager
  # platform-tools ships adb + fastboot; both belong on PATH (a solo
  # install used to link adb only, leaving fastboot 37.0.3 callable only
  # by its full SDK path — fresh-VM test, 2026-12-08).
  symlink_bins "$SDK/platform-tools" adb fastboot
  ok "Android bin dirs registered"

  step "Writing local.properties"
  cat > "$WORKSPACE/local.properties" <<EOF
sdk.dir=$SDK
EOF
  ok "local.properties written: $WORKSPACE/local.properties"

  step "Verification"
  if command -v java &>/dev/null; then
    ok "Java $JAVA_MAJOR: $(java --version 2>&1 | grep -v '^Picked up' | head -1)"
  else
    warn "Java $JAVA_MAJOR verification failed"
  fi
  if [[ -x "$SDK/platform-tools/adb" ]]; then
    ok "adb: $("$SDK/platform-tools/adb" --version 2>&1 | head -1)"
  else
    warn "Android SDK adb not found"
  fi

  record_tool_env_vars JAVA_HOME ANDROID_HOME JAVA_TOOL_OPTIONS
  record_tool_path_dirs "$JAVA_HOME/bin" "$SDK/cmdline-tools/latest/bin" "$SDK/platform-tools" "$XDG_BIN_HOME"
  wire_tool android JAVA_HOME ANDROID_HOME JAVA_TOOL_OPTIONS -- "$JAVA_HOME/bin" "$SDK/cmdline-tools/latest/bin" "$SDK/platform-tools" "$XDG_BIN_HOME"
}
