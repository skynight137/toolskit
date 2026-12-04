# scripts/muse/hooks/

Versioned source of truth for the muse-hop stack watchdog hooks.

## Mirror relationship

The hook runner executes **only** the live copies under `~/hooks/`:

- live scripts: `~/hooks/scripts/toolkit-*-watch.sh`
- live definitions: `~/hooks/definitions/toolkit-*-watch.json`

The runner rejects scripts outside `~/hooks/scripts/`, so the copies in
this directory are **not** executed from here. They are the versioned
source; sync is one-way, repo -> live, via `scripts/muse/hooks/install.sh`:

```sh
bash scripts/muse/hooks/install.sh [tailscale|podman|all]
```

No argument installs all hooks. A single target installs only that
hook. The installer is idempotent and safe to re-run. A live copy that
differs from the repo version is overwritten with the repo version and
the overwrite is logged by filename. Never edit the live copies by
hand — change the repo copy, then run the installer.

## The hooks

### toolkit-tailscale-watch

Runs its six inlined health probes every 90 seconds (script timeout
600s) and stays silent while the stack is healthy. When any probe
prints a `FAIL` line it wakes an agent (at most once per 15-minute
cooldown while continuously down) whose job is to restore the stack.
The probes are inlined in the hook itself (they used to call
`~/workspace/tests/stack-health.sh`, which lives only on muse-hop) so
the hook is self-contained on any muse VM.

The stack it guards is the muse-hop connect stack built by this repo:

```sh
bash scripts/setup.sh --machine muse --user runner --tailscale --connect
```

The restore itself runs that same `setup.sh` — it lives in this repo,
and the hook's wake prompt (in the definition) tells the woken agent to
run it, then re-run `stack-health.sh` to confirm the heal.

`setup --tailscale` distributes this watcher itself (a step in
`install_tailscale()` in scripts/setup/tailscale.sh) — the same way
`setup --podman` distributes the podman watcher. Running
`scripts/muse/hooks/install.sh tailscale` by hand does the same sync
for a single hook.

### toolkit-podman-watch

Polls every 60 seconds (script timeout 600s): is the Podman keeper
installed (the systemd timer in `/etc`), and is the static Podman
binary present? Stays silent while both are in place. When the keeper
is missing (a redeploy wiped `/etc`) or Podman is missing, it wakes an
agent whose job is to re-run the Podman installer from this repo:

```sh
bash scripts/setup.sh --machine muse --podman
```

That installer (scripts/setup/podman.sh) installs static Podman,
writes containers.conf, installs the keeper to `$XDG_BIN_HOME`
(persistent), registers the timer, **and installs this hook itself**
(step 5 of `install_podman()`) — so `setup --podman` distributes the
watcher, the same way `setup --tailscale` distributes the tailscale
watcher. Static-only design: Podman is NOT on PATH and apt Podman is
intentionally not reinstalled, so the hook checks the static binary
directly, never `command -v podman`.
