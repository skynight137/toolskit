# platform/muse/hooks/

Versioned source of truth for the muse-hop stack watchdog hooks.

## Mirror relationship

The hook runner executes **only** the live copies under `~/hooks/`:

- live scripts: `~/hooks/scripts/toolkit-*-watch.sh`
- live definitions: `~/hooks/definitions/toolkit-*-watch.json`

The runner rejects scripts outside `~/hooks/scripts/`, so the copies in
this directory are **not** executed from here. They are the versioned
source; sync is one-way, repo -> live, via `platform/muse/hooks/install.sh`:

```sh
bash platform/muse/hooks/install.sh [tailscale|podman|all]
```

No argument installs all hooks. A single target installs only that
hook. The installer is idempotent and safe to re-run. A live copy that
differs from the repo version is overwritten with the repo version and
the overwrite is logged by filename. Never edit the live copies by
hand — change the repo copy, then run the installer.

## The hooks

### toolkit-tailscale-watch — REMOVED 2026-12-08

Deleted by user decision: the tailscaled systemd unit supervises
the daemon now, and the relogin timer covers Logged-out — the hook
is gone (definition + script archived via manage.sh, removed from
this repo and from hooks/install.sh). Do not re-add it.

### toolkit-podman-watch

Polls every 60 seconds (script timeout 600s): is the Podman keeper
installed (the systemd timer in `/etc`), and is the static Podman
binary present? Stays silent while both are in place. When the keeper
is missing (a redeploy wiped `/etc`) or Podman is missing, it wakes an
agent whose job is to re-run the Podman installer from this repo:

```sh
bash install.sh --machine muse --podman
```

That installer (tools/podman.sh) installs static Podman,
writes containers.conf, installs the keeper to `$XDG_BIN_HOME`
(persistent), registers the timer, **and installs this hook itself**
(step 5 of `install_podman()`) — so `setup --podman` distributes the
watcher. Static-only design: Podman is NOT on PATH and apt Podman is
intentionally not reinstalled, so the hook checks the static binary
directly, never `command -v podman`.
