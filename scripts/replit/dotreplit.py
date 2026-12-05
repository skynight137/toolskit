#!/usr/bin/env python3
"""dotreplit.py — guarded reader/editor for .replit files.

Why this exists: on a live box, .replit is owned by pid2's schema-validated
CRDT room and pid1's protobuf DotReplit service (see
skills/replit/references/dotreplit-handler.md). A file the schema rejects
flips the workspace shell into recovery mode, and hand-rolled text surgery
has already eaten a fleet [userenv.shared] section once (2026-11-11). So
programmatic edits go through this helper, never through regex/segment
edits:

  check  FILE [--role leader|commander|member]   validate + fleet rules
  envlen FILE KEY                                presence + length, no value
  set-env FILE KEY VALUE | del-env FILE KEY      [userenv.shared] ops
  move-userenv-last FILE                         move [userenv.shared] to the end
  set-waitforport FILE WORKFLOW PORT             one workflow task's port
  add-port FILE PORT | del-port FILE PORT        identity [[ports]] pair
  add-workflow FILE SNIPPET.toml                 append one workflow block
  add-task FILE WORKFLOW TASK ARGS               append one task to a workflow
  del-task FILE WORKFLOW TASK [ARGS]             remove one task from a workflow
  set-task-args FILE WORKFLOW TASK NEWARGS       replace one task's args in place
  del-workflow FILE WORKFLOW                     remove one whole workflow block

Every mutating op: parses first, edits only the target section's span,
re-parses, re-validates, and proves the dotted key set is unchanged
outside the intended op — otherwise it restores the backup and fails.
Backups land beside the file as FILE.bak-dtr-<epoch>.

Fleet rule (2026-11-11, escalated from WARN): NOTHING may come after
[userenv.shared] — a violating file can be rejected by pid2 into
Recovery Mode. `check` fails it as a fleet-rule violation, and every
mutating op refuses to write such a file at all (no edit, no backup);
fix it with `move-userenv-last FILE` first (it relocates the section
verbatim and verifies the key set is unchanged).

Exit codes: 0 ok · 2 schema violation · 3 fleet-rule violation ·
4 parse failure · 5 edit/verify failure.
Stdlib only.
"""
import re
import shutil
import sys
import time

try:
    import tomllib
except ModuleNotFoundError:  # python < 3.11 fallback if tomli is around
    import tomli as tomllib

SECRET_HINTS = ("KEY", "PAT", "TOKEN", "SECRET", "PASSWORD")


# ---------- model ----------

def load(path):
    with open(path, "rb") as fh:
        return tomllib.load(fh)


def _norm_idx(key):
    # Normalize list indices so a deletion that shifts later items does
    # not read as key loss (e.g. workflow[2].tasks[0].waitForPort moving
    # to workflow[1] after an earlier workflow is deleted). A key is
    # only lost if no equivalent exists at ANY index.
    return re.sub(r"\[\d+\]", "[#]", key)


def keyset(doc, prefix=""):
    out = set()
    if isinstance(doc, dict):
        for k, v in doc.items():
            p = f"{prefix}.{k}" if prefix else k
            out.add(p)
            out |= keyset(v, p)
    elif isinstance(doc, list):
        for i, v in enumerate(doc):
            out |= keyset(v, f"{prefix}[{i}]")
    return out


def schema_errors(doc):
    """The pid2-shaped checks: types the DotReplit schema enforces on the
    fields the fleet touches. Unknown fields are not judged here."""
    errs = []
    for i, p in enumerate(doc.get("ports", [])):
        for f in ("localPort", "externalPort"):
            v = p.get(f)
            if not isinstance(v, int) or not (1 <= v <= 65535):
                errs.append(f"ports[{i}].{f} must be int 1..65535, got {v!r}")
    ue = doc.get("userenv", {}).get("shared", {})
    if not isinstance(ue, dict):
        errs.append("userenv.shared must be a table")
    else:
        for k, v in ue.items():
            if not isinstance(v, str):
                errs.append(f"userenv.shared.{k} must be a string, got {type(v).__name__}")
    wf_root = doc.get("workflows", {})
    for w in wf_root.get("workflow", []):
        if not isinstance(w.get("name"), str):
            errs.append("workflows.workflow entry missing string 'name'")
        for t in w.get("tasks", []):
            wp = t.get("waitForPort")
            if wp is not None and (not isinstance(wp, int) or not (1 <= wp <= 65535)):
                errs.append(
                    f"workflow {w.get('name')!r} task {t.get('task')!r}: "
                    f"waitForPort must be int 1..65535, got {wp!r}")
            args = t.get("args")
            ok_args = isinstance(args, str) or (
                isinstance(args, list) and all(isinstance(a, str) for a in args))
            if args is not None and not ok_args:
                errs.append(f"workflow {w.get('name')!r}: task args must be a string "
                            "or a list of strings")
    return errs


def sections_after_userenv(text):
    """Section headers listed after [userenv.shared] in file order, or [].

    Fleet rule (2026-11-11): NOTHING may come after [userenv.shared] — a
    violating file can be rejected by pid2 into Recovery Mode (repl-30
    died this way). Detection is shared by fleet_errors() and the
    guarded_edit() write gate so both judge the same thing."""
    heads = [ln.strip() for ln in text.splitlines() if ln.strip().startswith("[")]
    if "[userenv.shared]" in heads:
        return heads[heads.index("[userenv.shared]") + 1:]
    return []


def fleet_errors(doc, text, role, template=False):
    errs, warns = [], []
    for i, p in enumerate(doc.get("ports", [])):
        if p.get("localPort") != p.get("externalPort"):
            errs.append(
                f"ports[{i}]: localPort {p.get('localPort')} != externalPort "
                f"{p.get('externalPort')} (identity rule)")
    if role in ("leader", "commander"):
        ue = doc.get("userenv", {}).get("shared", {})
        for k in ("TS_AUTHKEY",):
            if k not in ue:
                errs.append(f"[userenv.shared] missing {k} (fleet-vars rule)")
            elif not ue[k] and not template:
                errs.append(f"[userenv.shared] {k} is empty on a configured box")
    after = sections_after_userenv(text)
    if after:
        errs.append(f"sections after [userenv.shared]: {after} "
                    "(fleet rule: NOTHING may come after [userenv.shared]; "
                    "a violating file can be rejected by pid2 into Recovery "
                    "Mode — fix with 'dotreplit.py move-userenv-last FILE')")
    for w in doc.get("workflows", {}).get("workflow", []):
        if w.get("name") == "launch-camofox":
            for t in w.get("tasks", []):
                if t.get("waitForPort") not in (None, 9377):
                    warns.append(
                        f"launch-camofox waitForPort is {t.get('waitForPort')}, "
                        "fleet camofox binds 9377")
    return errs, warns


# ---------- text spans ----------

HEADER_RE = re.compile(r"^\s*\[.*\]\s*$")


def spans(lines):
    """Yield (header_line_or_None, start_idx, end_idx) per section."""
    idx = [i for i, ln in enumerate(lines) if HEADER_RE.match(ln)]
    if not idx or idx[0] != 0:
        yield (None, 0, idx[0] if idx else len(lines))
    for n, i in enumerate(idx):
        end = idx[n + 1] if n + 1 < len(idx) else len(lines)
        yield (lines[i].strip(), i, end)


def find_span(lines, header):
    for h, s, e in spans(lines):
        if h == header:
            return s, e
    return None


def toml_str(v):
    return '"' + v.replace("\\", "\\\\").replace('"', '\\"') + '"'


# ---------- guarded edit ----------

def guarded_edit(path, mutate, intended_removed_prefixes=()):
    text = open(path).read()
    # Fleet-rule gate: a file with sections after [userenv.shared] is
    # refused outright — no edit, no backup, no write. Writing to it
    # risks pid2 rejecting the file into Recovery Mode. The fix is the
    # move-userenv-last op (which repairs the order and verifies the key
    # set); this gate deliberately does not auto-fix, so a caller that
    # only wants to set a key never silently rewrites section order.
    after = sections_after_userenv(text)
    if after:
        print(f"ERROR: refusing to edit {path}: sections after "
              f"[userenv.shared]: {after} (fleet rule: NOTHING may come "
              f"after [userenv.shared]; run 'dotreplit.py move-userenv-last "
              f"{path}' first)", file=sys.stderr)
        return 3
    before = load(path)
    before_keys = keyset(before)
    lines = text.splitlines(keepends=True)
    new_lines = mutate(lines)
    if new_lines is None:
        print("edit aborted by op (target not found)", file=sys.stderr)
        return 5
    backup = f"{path}.bak-dtr-{int(time.time())}"
    shutil.copy2(path, backup)
    with open(path, "w") as fh:
        fh.writelines(new_lines)
    try:
        after = load(path)
        errs = schema_errors(after)
        if errs:
            raise ValueError("schema: " + "; ".join(errs))
        after_keys = keyset(after)
        after_norm = {_norm_idx(k) for k in after_keys}
        lost = {k for k in before_keys - after_keys
                if _norm_idx(k) not in after_norm
                and not any(k == p or k.startswith(p + ".") or k.startswith(p + "[")
                           for p in intended_removed_prefixes)}
        if lost:
            raise ValueError(f"key loss outside intended op: {sorted(lost)}")
    except Exception as exc:
        shutil.copy2(backup, path)
        print(f"VERIFY FAILED, restored {backup}: {exc}", file=sys.stderr)
        return 5
    print(f"ok (backup {backup})")
    return 0


# ---------- ops ----------

def op_check(path, role, template=False):
    try:
        doc = load(path)
    except Exception as exc:
        print(f"PARSE FAILURE: {exc}")
        return 4
    errs = schema_errors(doc)
    if errs:
        for e in errs:
            print(f"SCHEMA: {e}")
        return 2
    ferrs, warns = fleet_errors(doc, open(path).read(), role, template)
    for w in warns:
        print(f"WARN: {w}")
    if ferrs:
        for e in ferrs:
            print(f"FLEET: {e}")
        return 3
    print("ok: schema + fleet rules pass")
    return 0


def op_envlen(path, key):
    doc = load(path)
    ue = doc.get("userenv", {}).get("shared", {})
    if key not in ue:
        print(f"{key}: ABSENT")
        return 3
    print(f"{key}: present, len {len(ue[key])}")
    return 0


def _env_span(lines):
    # Silent when absent: set-env creates the section, del-env aborts via
    # guarded_edit's "edit aborted" message. (Was printing "header not
    # found" here, which read as a failure even when set-env succeeds.)
    return find_span(lines, "[userenv.shared]")


def op_set_env(path, key, value):
    def mutate(lines):
        span = _env_span(lines)
        if span is None:
            # No [userenv.shared] yet: append it LAST (fleet rule: nothing
            # may come after it) with the key, instead of aborting.
            if lines:
                if not lines[-1].endswith("\n"):
                    lines[-1] += "\n"
                lines.append("\n[userenv.shared]\n")
            else:
                lines.append("[userenv.shared]\n")
            lines.append(f"{key} = {toml_str(value)}\n")
            return lines
        s, e = span
        kv = re.compile(rf"^\s*{re.escape(key)}\s*=")
        for i in range(s + 1, e):
            if kv.match(lines[i]):
                lines[i] = f"{key} = {toml_str(value)}\n"
                return lines
        lines.insert(e, f"{key} = {toml_str(value)}\n")
        return lines
    return guarded_edit(path, mutate)


def op_move_userenv_last(path):
    """Move the [userenv.shared] section to the end of the file.

    Fleet rule: NOTHING may come after [userenv.shared]. Files that
    violate it (usually [[ports]] blocks written after it, e.g. by an
    earlier add-port or by hand) are refused by every other mutating op
    (guarded_edit returns 3). This op is the fix: it relocates the whole
    [userenv.shared] span — header + keys, verbatim — to the end of the
    file, so the file becomes compliant and later edits can proceed.
    A pure reorder: the dotted key set must be identical afterwards.
    No-op (exit 0) when the section is missing or already last.
    Deliberately NOT routed through guarded_edit: that gate refuses
    exactly the files this op repairs, so the op does its own
    backup + re-parse + key-set verification instead.
    """
    text = open(path).read()
    after = sections_after_userenv(text)
    if not after:
        print("ok ([userenv.shared] already last or absent, nothing to move)")
        return 0
    before = load(path)
    before_keys = keyset(before)
    lines = text.splitlines(keepends=True)
    span = find_span(lines, "[userenv.shared]")
    if span is None:
        print("ERROR: [userenv.shared] header found by scan but span not located",
              file=sys.stderr)
        return 5
    s, e = span
    block = lines[s:e]
    rest = lines[:s] + lines[e:]
    if block and not block[-1].endswith("\n"):
        block[-1] += "\n"
    # Drop trailing blank lines from the remainder so the move does not
    # accumulate them, then re-add a single blank separator.
    while rest and rest[-1].strip() == "":
        rest.pop()
    if rest and not rest[-1].endswith("\n"):
        rest[-1] += "\n"
    new_lines = rest + ["\n"] + block
    backup = f"{path}.bak-dtr-{int(time.time())}"
    shutil.copy2(path, backup)
    with open(path, "w") as fh:
        fh.writelines(new_lines)
    try:
        after_doc = load(path)
        errs = schema_errors(after_doc)
        if errs:
            raise ValueError("schema: " + "; ".join(errs))
        after_keys = keyset(after_doc)
        if {_norm_idx(k) for k in after_keys} != {_norm_idx(k) for k in before_keys}:
            raise ValueError(
                f"key set changed by reorder: lost {sorted(before_keys - after_keys)}, "
                f"gained {sorted(after_keys - before_keys)}")
        if sections_after_userenv(open(path).read()):
            raise ValueError("move did not clear the sections-after violation")
    except Exception as exc:
        shutil.copy2(backup, path)
        print(f"VERIFY FAILED, restored {backup}: {exc}", file=sys.stderr)
        return 5
    print(f"ok (moved [userenv.shared] last, backup {backup})")
    return 0


def _drop_empty_table(lines, header):
    """Drop a section header whose span holds no key lines. No-op when the
    header is absent or the section still carries keys (a dotted key
    counts as a key)."""
    span = find_span(lines, header)
    if span is None:
        return
    s, e = span
    key_re = re.compile(r"^\s*[A-Za-z_][A-Za-z0-9_.]*\s*=")
    if not any(key_re.match(lines[i]) for i in range(s + 1, e)):
        del lines[s]


def op_del_env(path, key):
    def mutate(lines):
        span = _env_span(lines)
        if span is None:
            return None
        s, e = span
        kv = re.compile(rf"^\s*{re.escape(key)}\s*=")
        for i in range(s + 1, e):
            if kv.match(lines[i]):
                del lines[i]
                break
        else:
            return None
        # An emptied [userenv.shared] is dropped, not left as a bare
        # header (the old tomlkit writer's behaviour, preserved here so
        # a full clean leaves no empty table behind). Same for [userenv]
        # when it has no subsection left. The header is only dropped when
        # the span holds no key lines, so the only key the guard forgives
        # under these prefixes is the one this op deleted.
        _drop_empty_table(lines, "[userenv.shared]")
        _drop_empty_table(lines, "[userenv]")
        return lines
    return guarded_edit(path, mutate, intended_removed_prefixes=(
        f"userenv.shared.{key}", "userenv.shared", "userenv"))


def op_set_waitforport(path, workflow, port):
    port = int(port)

    def mutate(lines):
        # a workflow's extent runs from its [[workflows.workflow]] header to
        # the next [[workflows.workflow]] header (its [[...tasks]] and
        # [metadata] subsections live inside that extent)
        name_re = re.compile(rf'^\s*name\s*=\s*"{re.escape(workflow)}"')
        all_spans = list(spans(lines))
        blocks = [(s, e) for h, s, e in all_spans
                  if h and h.startswith("[[workflows.workflow]]")]
        for n, (s, e) in enumerate(blocks):
            head_end = blocks[n + 1][0] if n + 1 < len(blocks) else len(lines)
            for h2, s2, _e2 in all_spans:
                if s2 > s and not h2.strip("[]").startswith("workflows.workflow"):
                    head_end = min(head_end, s2)
                    break
            # the workflow's own name sits before its first subsection header
            sub = next((i for i in range(s + 1, head_end)
                        if HEADER_RE.match(lines[i])), head_end)
            if not any(name_re.match(lines[i]) for i in range(s + 1, sub)):
                continue
            for i in range(s + 1, head_end):
                if re.match(r"^\s*waitForPort\s*=", lines[i]):
                    lines[i] = f"waitForPort = {port}\n"
                    return lines
            return None  # workflow found, no waitForPort: refuse to invent one
        return None
    return guarded_edit(path, mutate)


def _port_blocks(lines):
    return [(s, e) for h, s, e in spans(lines) if h == "[[ports]]"]


def op_add_port(path, port):
    port = int(port)
    doc = load(path)
    if any(p.get("localPort") == port for p in doc.get("ports", [])):
        print(f"port {port} already declared")
        return 0
    block = f"[[ports]]\nlocalPort = {port}\nexternalPort = {port}\n\n"

    def mutate(lines):
        blocks = _port_blocks(lines)
        if blocks:
            lines.insert(blocks[-1][1], block)
            return lines
        span = find_span(lines, "[userenv]")
        if span is None:
            return None
        lines.insert(span[0], block)
        return lines
    return guarded_edit(path, mutate)


def op_del_port(path, port):
    port = int(port)

    def mutate(lines):
        for s, e in _port_blocks(lines):
            body = "".join(lines[s:e])
            if re.search(rf"localPort\s*=\s*{port}\b", body):
                del lines[s:e]
                return lines
        return None
    return guarded_edit(path, mutate, intended_removed_prefixes=("ports",))


def op_add_workflow(path, snippet_path):
    snippet = open(snippet_path).read()
    try:
        frag = tomllib.loads(snippet)
    except Exception as exc:
        print(f"snippet parse failure: {exc}", file=sys.stderr)
        return 4
    wfs = frag.get("workflows", {}).get("workflow", [])
    if len(wfs) != 1 or not isinstance(wfs[0].get("name"), str):
        print("snippet must contain exactly one [[workflows.workflow]] with a name",
              file=sys.stderr)
        return 4
    name = wfs[0]["name"]
    doc = load(path)
    if any(w.get("name") == name
           for w in doc.get("workflows", {}).get("workflow", [])):
        print(f"workflow {name!r} already exists", file=sys.stderr)
        return 3
    errs = schema_errors(frag)
    if errs:
        for e in errs:
            print(f"SCHEMA: {e}")
        return 2
    block = snippet.strip("\n") + "\n\n"

    def mutate(lines):
        span = find_span(lines, "[userenv]")
        if span is None:
            return None
        lines.insert(span[0], block)
        return lines
    return guarded_edit(path, mutate)


def op_add_task(path, workflow, task, args):
    """Append one [[workflows.workflow.tasks]] block to a named workflow.

    Inserted after that workflow's last task block (before its
    [workflows.workflow.metadata] subsection when present), so the new
    task runs as part of the workflow. Idempotent: a task with the same
    task + args already present is a no-op. Used to wire a standalone
    workflow (e.g. vless) into Project so it auto-starts on boot."""
    doc = load(path)
    target = None
    for w in doc.get("workflows", {}).get("workflow", []):
        if w.get("name") == workflow:
            target = w
            break
    if target is None:
        print(f"workflow {workflow!r} not found", file=sys.stderr)
        return 5
    for t in target.get("tasks", []):
        if t.get("task") == task and t.get("args") == args:
            print(f"task {task!r} args {args!r} already in workflow {workflow!r}")
            return 0
    block = (f"[[workflows.workflow.tasks]]\n"
             f"task = {toml_str(task)}\n"
             f"args = {toml_str(args)}\n\n")

    def mutate(lines):
        name_re = re.compile(rf'^\s*name\s*=\s*"{re.escape(workflow)}"')
        all_spans = list(spans(lines))
        blocks = [(s, e) for h, s, e in all_spans
                  if h and h.startswith("[[workflows.workflow]]")]
        for n, (s, e) in enumerate(blocks):
            extent_end = blocks[n + 1][0] if n + 1 < len(blocks) else len(lines)
            sub = next((i for i in range(s + 1, extent_end)
                        if HEADER_RE.match(lines[i])), extent_end)
            if not any(name_re.match(lines[i]) for i in range(s + 1, sub)):
                continue
            task_spans = [(s2, e2) for h2, s2, e2 in all_spans
                          if h2 == "[[workflows.workflow.tasks]]"
                          and s2 > s and s2 < extent_end]
            insert_at = task_spans[-1][1] if task_spans else sub
            lines[insert_at:insert_at] = [block]
            return lines
        return None
    return guarded_edit(path, mutate)


def op_del_task(path, workflow, task, args=None):
    """Remove one [[workflows.workflow.tasks]] block from a named workflow.

    Matches by task name (and args when given, compared as TOML strings).
    Idempotent: a task that is not present is a no-op. Used to unwire a
    standalone workflow (e.g. vless) from Project so it no longer
    auto-starts on boot."""
    doc = load(path)
    wi = None
    target = None
    for i, w in enumerate(doc.get("workflows", {}).get("workflow", [])):
        if w.get("name") == workflow:
            wi, target = i, w
            break
    if target is None:
        print(f"workflow {workflow!r} not found", file=sys.stderr)
        return 5
    tasks = target.get("tasks", [])
    found = any(t.get("task") == task
                and (args is None or t.get("args") == args)
                for t in tasks)
    if not found:
        print(f"task {task!r} not in workflow {workflow!r} (no-op)")
        return 0
    last = len(tasks) - 1
    args_line = ("args = " + toml_str(args)) if args is not None else None

    def mutate(lines):
        name_re = re.compile(rf'^\s*name\s*=\s*"{re.escape(workflow)}"')
        task_re = re.compile(rf'^\s*task\s*=\s*"{re.escape(task)}"',
                             re.MULTILINE)
        all_spans = list(spans(lines))
        blocks = [(s, e) for h, s, e in all_spans
                  if h and h.startswith("[[workflows.workflow]]")]
        for n, (s, e) in enumerate(blocks):
            extent_end = blocks[n + 1][0] if n + 1 < len(blocks) else len(lines)
            sub = next((i for i in range(s + 1, extent_end)
                        if HEADER_RE.match(lines[i])), extent_end)
            if not any(name_re.match(lines[i]) for i in range(s + 1, sub)):
                continue
            task_spans = [(s2, e2) for h2, s2, e2 in all_spans
                          if h2 == "[[workflows.workflow.tasks]]"
                          and s2 > s and s2 < extent_end]
            for (s2, e2) in task_spans:
                body = "".join(lines[s2:e2])
                if task_re.search(body) and (
                        args_line is None or args_line in body):
                    del lines[s2:e2]
                    return lines
            return None
        return None
    return guarded_edit(
        path, mutate,
        intended_removed_prefixes=(f"workflows.workflow[{wi}].tasks[{last}]",))


def op_set_task_args(path, workflow, task, args):
    """Replace the args of one task in a named workflow, in place.

    Matches by workflow name + task name; refuses when 0 or >1 tasks
    match (ambiguous). Only the args line is rewritten, so waitForPort
    and every other key in the task block survive — unlike del-task +
    add-task, which would drop waitForPort. Idempotent: the same args
    already present is a no-op. Used for the ignition → toolskit rename
    (task args carry the checkout dir path)."""
    doc = load(path)
    target = None
    for w in doc.get("workflows", {}).get("workflow", []):
        if w.get("name") == workflow:
            target = w
            break
    if target is None:
        print(f"workflow {workflow!r} not found", file=sys.stderr)
        return 5
    matches = [t for t in target.get("tasks", []) if t.get("task") == task]
    if not matches:
        print(f"task {task!r} not in workflow {workflow!r} (no-op)")
        return 0
    if len(matches) > 1:
        print(f"workflow {workflow!r} has {len(matches)} tasks {task!r} "
              "— ambiguous, refusing", file=sys.stderr)
        return 5
    if matches[0].get("args") == args:
        print(f"task {task!r} args already set in workflow {workflow!r}")
        return 0

    def mutate(lines):
        name_re = re.compile(rf'^\s*name\s*=\s*"{re.escape(workflow)}"')
        task_re = re.compile(rf'^\s*task\s*=\s*"{re.escape(task)}"',
                             re.MULTILINE)
        all_spans = list(spans(lines))
        blocks = [(s, e) for h, s, e in all_spans
                  if h and h.startswith("[[workflows.workflow]]")]
        for n, (s, e) in enumerate(blocks):
            extent_end = blocks[n + 1][0] if n + 1 < len(blocks) else len(lines)
            sub = next((i for i in range(s + 1, extent_end)
                        if HEADER_RE.match(lines[i])), extent_end)
            if not any(name_re.match(lines[i]) for i in range(s + 1, sub)):
                continue
            task_spans = [(s2, e2) for h2, s2, e2 in all_spans
                          if h2 == "[[workflows.workflow.tasks]]"
                          and s2 > s and s2 < extent_end]
            for (s2, e2) in task_spans:
                body = "".join(lines[s2:e2])
                if task_re.search(body):
                    for i in range(s2, e2):
                        if re.match(r"^\s*args\s*=", lines[i]):
                            lines[i] = f"args = {toml_str(args)}\n"
                            return lines
                    return None  # task found, no args line: refuse to invent one
            return None
        return None
    return guarded_edit(path, mutate)


def op_del_workflow(path, workflow):
    """Remove one whole [[workflows.workflow]] block by name, including
    its tasks and metadata subsections.

    Idempotent: a workflow that is not present is a no-op. Used to drop
    a dead standalone workflow (e.g. vless) entirely."""
    doc = load(path)
    workflows = doc.get("workflows", {}).get("workflow", [])
    if not any(w.get("name") == workflow for w in workflows):
        print(f"workflow {workflow!r} not found (no-op)")
        return 0
    last = len(workflows) - 1

    def mutate(lines):
        name_re = re.compile(rf'^\s*name\s*=\s*"{re.escape(workflow)}"')
        sub_re = re.compile(r'^\s*\[+workflows\.workflow\.')
        all_spans = list(spans(lines))
        blocks = [(s, e) for h, s, e in all_spans
                  if h and h.startswith("[[workflows.workflow]]")]
        for n, (s, e) in enumerate(blocks):
            # Block extent: to the next header that is not a subsection
            # (tasks/metadata) of this workflow. The old code used the
            # next workflow block or EOF, which for the LAST workflow
            # swallowed every section after it (ports, userenv) and
            # tripped the guarded-edit verifier.
            extent_end = len(lines)
            for i in range(s + 1, len(lines)):
                if HEADER_RE.match(lines[i]) and not sub_re.match(lines[i]):
                    extent_end = i
                    break
            sub = next((i for i in range(s + 1, extent_end)
                        if HEADER_RE.match(lines[i])), extent_end)
            if any(name_re.match(lines[i]) for i in range(s + 1, sub)):
                del lines[s:extent_end]
                return lines
        return None
    return guarded_edit(
        path, mutate,
        intended_removed_prefixes=(f"workflows.workflow[{last}]",))


# ---------- main ----------

def main(argv):
    if len(argv) < 3:
        print(__doc__)
        return 1
    cmd, path = argv[1], argv[2]
    if cmd == "check":
        role = None
        if "--role" in argv:
            role = argv[argv.index("--role") + 1]
        return op_check(path, role, template="--template" in argv)
    if cmd == "envlen":
        return op_envlen(path, argv[3])
    if cmd == "set-env":
        return op_set_env(path, argv[3], argv[4])
    if cmd == "del-env":
        return op_del_env(path, argv[3])
    if cmd == "move-userenv-last":
        return op_move_userenv_last(path)
    if cmd == "set-waitforport":
        return op_set_waitforport(path, argv[3], argv[4])
    if cmd == "add-port":
        return op_add_port(path, argv[3])
    if cmd == "add-workflow":
        return op_add_workflow(path, argv[3])
    if cmd == "add-task":
        return op_add_task(path, argv[3], argv[4], argv[5])
    if cmd == "del-task":
        return op_del_task(path, argv[3], argv[4],
                           argv[5] if len(argv) > 5 else None)
    if cmd == "set-task-args":
        return op_set_task_args(path, argv[3], argv[4], argv[5])
    if cmd == "del-workflow":
        return op_del_workflow(path, argv[3])
    if cmd == "del-port":
        return op_del_port(path, argv[3])
    print(f"unknown command {cmd!r}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
