#!/usr/bin/env python3
import os, re, json, glob, subprocess

# Versioning (rule 2026-12-09, operator): bump SCAN_VERSION on every
# change; see CHANGELOG.md. 1.0.0 = versioning starts here (trash section
# + project-skills counting included).
SCAN_VERSION = "1.0.3"

HOME = os.path.expanduser("~")
# Scan path checklist (Xi 2026-12-14): defaults in scan-paths.json next to
# this script; user checks/unchecks/adds paths there (menu UI edits it).
# Agent-tool lists (cron.list) are refreshed via agent-task, not scanned.
def _scan_paths(kind, defaults):
    try:
        cfg = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "scan-paths.json")))
        return {e["origin"]: os.path.expanduser(e["path"]) for e in cfg.get(kind, []) if e.get("enabled", True)}
    except Exception:
        return defaults
_SKILL_ROOTS = _scan_paths("skills", {"user": os.path.join(HOME, "skills"),
    "project": os.path.join(HOME, "workspace/custom-skills"), "platform": "/opt/muse/skills"})
errors = []

def run(cmd):
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
        return r.stdout.strip(), r.stderr.strip(), r.returncode
    except Exception as e:
        return "", str(e), 1

def parse_unit(path):
    desc = ""
    execstart = ""
    in_unit = False
    with open(path, errors="replace") as f:
        for line in f:
            s = line.strip()
            if s.startswith("["):
                in_unit = (s == "[Unit]")
                continue
            if in_unit and s.startswith("Description=") and not desc:
                desc = s[len("Description="):].strip()
            if s.startswith("ExecStart=") and not execstart:
                execstart = s[len("ExecStart="):].strip()[:300]
    return desc, execstart

def unit_status(scope, name, execstart):
    import os as _os
    if scope == "user":
        # user bus lives under /run/user/0 in this cell; without it systemctl
        # --user fails with "Failed to connect to bus: No medium found"
        env = dict(_os.environ)
        env["XDG_RUNTIME_DIR"] = "/run/user/0"
        try:
            r = subprocess.run(["systemctl", "--user", "is-active", name],
                               capture_output=True, text=True, timeout=15, env=env)
            out = r.stdout.strip()
        except Exception:
            out = ""
    else:
        out, err, rc = run(["systemctl", "is-active", name])
    word = out.strip().split()[0] if out.strip() else ""
    if word:
        return word
    # bus unreachable fallback: match a DISTINCTIVE token from ExecStart
    # (a script/module path), never just the bare interpreter binary
    if execstart:
        toks = execstart.replace('"', " ").replace("'", " ").split()
        # drop shell wrappers and flags
        cands = [t for t in toks if ("/" in t or t.endswith((".py", ".mjs", ".js", ".sh"))) and not t.startswith("-")]
        # prefer the longest distinctive token
        cands.sort(key=len, reverse=True)
        for cand in cands:
            out2, _, _ = run(["pgrep", "-f", cand])
            # pgrep -f matches our own python process only if cand is in its
            # cmdline; scan script path is scan_governance.py, so no overlap
            if out2.strip():
                return "active"
        if cands:
            return "unknown"
        if toks:
            binary = _os.path.basename(toks[0].lstrip("-"))
            out2, _, _ = run(["pgrep", "-f", binary])
            if out2.strip():
                return "active"
            return "unknown"
    return "unknown"

services = []
for scope, pattern in [("user", os.path.join(HOME, ".config/systemd/user/*.service")),
                       ("system", "/etc/systemd/system/*.service")]:
    for path in sorted(glob.glob(pattern)):
        fname = os.path.basename(path)
        name = fname[:-len(".service")]
        try:
            desc, execstart = parse_unit(path)
        except Exception as e:
            errors.append(f"unit {fname}: {e}")
            desc, execstart = "", ""
        status = unit_status(scope, name, execstart)
        services.append({"name": name, "description": desc, "execStart": execstart, "scope": scope, "status": status})

hooks = []
hdir = os.path.join(HOME, "hooks/definitions")
if os.path.isdir(hdir):
    for path in sorted(glob.glob(os.path.join(hdir, "*.json"))):
        try:
            with open(path) as f:
                d = json.load(f)
            delivery = ""
            if isinstance(d.get("delivery"), dict):
                delivery = d["delivery"].get("surface") or ""
            hooks.append({
                "hookId": str(d.get("id", "")),
                "enabled": bool(d.get("enabled", False)),
                "pollIntervalSecs": d.get("poll_interval_secs"),
                "scriptPath": str(d.get("script_path") or ""),
                "delivery": str(delivery or ""),
            })
        except Exception as e:
            errors.append(f"hook {path}: {e}")
else:
    errors.append(f"hooks dir unreadable: {hdir}")

ports = []
out, err, rc = run(["ss", "-tulnp"])
lines = out.splitlines()
if rc != 0 or not lines:
    o1, _, _ = run(["ss", "-tlnp"])
    o2, _, _ = run(["ss", "-ulnp"])
    lines = (o1 + "\n" + o2).splitlines()
seen = set()
for line in lines:
    if not line.strip():
        continue
    parts = line.split()
    if parts[0] in ("Netid", "State"):
        continue
    if len(parts) < 5:
        continue
    netid = parts[0]
    state = parts[1] if len(parts) > 1 else ""
    local = parts[4] if len(parts) > 4 else ""
    m = re.match(r'^(.*):(\d+)$', local)
    if not m:
        continue
    bind, port = m.group(1), m.group(2)
    if bind.startswith("[") and bind.endswith("]"):
        bind = bind[1:-1]
    svc = ""
    pid = ""
    mu = re.search(r'users:\(\("([^"]+)",pid=(\d+)', line)
    if mu:
        svc = mu.group(1)
        pid = mu.group(2)
    status = "LISTEN" if state == "LISTEN" else ""
    key = (port, bind, netid)
    if key in seen:
        continue
    seen.add(key)
    ports.append({"port": port, "bind": bind, "service": svc, "status": status, "pid": pid, "protocol": netid})
ports.sort(key=lambda r: int(r["port"]) if r["port"].isdigit() else 999999)

SKIP = {"self-evolving", "recovery-drill", "decision-review", "failure-review", "skill-gardening"}

def parse_frontmatter(text):
    if not text.startswith("---"):
        return {}, text
    idx = text.find("\n---", 3)
    if idx == -1:
        return {}, text
    return text[3:idx], text[idx+4:]

def parse_fm_fields(fm):
    fields = {}
    tags = []
    lines = fm.splitlines()
    i = 0
    in_metadata = False
    in_tags = False
    tags_indent = None
    while i < len(lines):
        line = lines[i]
        if not line.strip():
            i += 1; continue
        indent = len(line) - len(line.lstrip())
        stripped = line.strip()
        if indent == 0 and stripped.startswith("metadata:"):
            in_metadata = True
            i += 1; continue
        if indent == 0:
            in_metadata = False
            in_tags = False
        if in_metadata:
            if stripped.startswith("hermes:"):
                i += 1; continue
            if stripped.startswith("tags:"):
                rest = stripped[len("tags:"):].strip()
                if rest.startswith("["):
                    inner = rest[1:rest.find("]")] if "]" in rest else rest[1:]
                    tags = [t.strip().strip('"').strip("'") for t in inner.split(",") if t.strip()]
                    in_tags = False
                elif rest == "":
                    in_tags = True
                    tags_indent = indent
                else:
                    tags = [rest.strip().strip('"').strip("'")]
                i += 1; continue
            if in_tags:
                if indent > tags_indent and stripped.startswith("-"):
                    tags.append(stripped[1:].strip().strip('"').strip("'"))
                    i += 1; continue
                else:
                    in_tags = False
                    i += 1; continue
            i += 1; continue
        if indent == 0:
            m = re.match(r'^([A-Za-z0-9_\-]+):\s*(.*)$', stripped)
            if m:
                k, v = m.group(1), m.group(2).strip()
                if len(v) >= 2 and v[0] in "\"'" and v[-1] == v[0]:
                    v = v[1:-1]
                fields[k] = v
                if v in (">", "|", ">-", "|-", ">+", "|+"):
                    collected = []
                    j = i + 1
                    while j < len(lines):
                        l2 = lines[j]
                        if l2.strip() == "":
                            collected.append("")
                            j += 1; continue
                        ind2 = len(l2) - len(l2.lstrip())
                        if ind2 > 0:
                            collected.append(l2.strip())
                            j += 1
                        else:
                            break
                    fields[k] = " ".join(c for c in collected if c)
                    i = j; continue
        i += 1
    fields["_tags"] = tags
    return fields

skills = []
# User skills live at $MUSE_SKILLS (canonical $MUSE_HOME/skills, moved
# from workspace/custom-skills 2026-12-10); fall back to ~/skills.
uroot = os.environ.get("MUSE_SKILLS") or _SKILL_ROOTS.get("user", os.path.join(HOME, "skills"))
if os.path.isdir(uroot):
    for d in sorted(os.listdir(uroot)):
        p = os.path.join(uroot, d, "SKILL.md")
        if not os.path.isfile(p):
            continue
        if d in SKIP:
            continue
        try:
            with open(p, errors="replace") as f:
                text = f.read()
            fm, _ = parse_frontmatter(text)
            fld = parse_fm_fields(fm) if fm else {}
            skills.append({
                "slug": d,
                "name": fld.get("name", ""),
                "description": (fld.get("description", "") or "")[:500],
                "version": fld.get("version", ""),
                "source": fld.get("source", ""),
                "tags": fld.get("_tags", []),
                "origin": "user",
            })
        except Exception as e:
            errors.append(f"skill user/{d}: {e}")
else:
    errors.append(f"user skills dir unreadable: {uroot}")

# Project-level skills live in workspace/custom-skills (moved from
# workspace/.agents/skills 2026-12-14 by user order, platform-indexed). Same
# frontmatter parse as custom-skills; dedup by slug (api-and-interface-design
# exists in both trees).
seen_slugs = {s["slug"] for s in skills}
aroot = _SKILL_ROOTS.get("project", os.path.join(HOME, "workspace/custom-skills"))
if os.path.isdir(aroot):
    for d in sorted(os.listdir(aroot)):
        if d in seen_slugs or d in SKIP:
            continue
        p = os.path.join(aroot, d, "SKILL.md")
        if not os.path.isfile(p):
            continue
        try:
            with open(p, errors="replace") as f:
                text = f.read()
            fm, _ = parse_frontmatter(text)
            fld = parse_fm_fields(fm) if fm else {}
            skills.append({
                "slug": d,
                "name": fld.get("name", ""),
                "description": (fld.get("description", "") or "")[:500],
                "version": fld.get("version", ""),
                "source": fld.get("source", ""),
                "tags": fld.get("_tags", []),
                "origin": "project",
            })
            seen_slugs.add(d)
        except Exception as e:
            errors.append(f"skill agents/{d}: {e}")
else:
    errors.append(f"agents skills dir unreadable: {aroot}")

proot = _SKILL_ROOTS.get("platform", "/opt/muse/skills")
if os.path.isdir(proot):
    for d in sorted(os.listdir(proot)):
        p = os.path.join(proot, d, "SKILL.md")
        if not os.path.isfile(p):
            continue
        try:
            with open(p, errors="replace") as f:
                text = f.read()
            name = d
            desc = ""
            lines = text.splitlines()
            hi = None
            for idx, l in enumerate(lines):
                if l.startswith("# "):
                    name = l[2:].strip()
                    hi = idx
                    break
            if hi is not None:
                in_comment = False
                for l in lines[hi+1:]:
                    s2 = l.strip()
                    if in_comment:
                        if "-->" in s2:
                            in_comment = False
                        continue
                    if not s2:
                        continue
                    if s2.startswith("<!--"):
                        if "-->" not in s2:
                            in_comment = True
                        continue
                    if s2.startswith("#"):
                        continue
                    desc = s2
                    break
            skills.append({
                "slug": d,
                "name": name,
                "description": desc[:300],
                "version": "",
                "source": "",
                "tags": [],
                "origin": "platform",
            })
        except Exception as e:
            errors.append(f"skill platform/{d}: {e}")
else:
    errors.append(f"platform skills dir unreadable: {proot}")

mcp = []
croot = os.path.join(HOME, "workspace/custom-connectors")
if os.path.isdir(croot):
    for d in sorted(os.listdir(croot)):
        full = os.path.join(croot, d)
        if not os.path.isdir(full):
            continue
        ypath = os.path.join(full, "connector.yaml")
        if os.path.isfile(ypath):
            try:
                with open(ypath, errors="replace") as f:
                    ytext = f.read()
                yf = {}
                for line in ytext.splitlines():
                    m = re.match(r'^([A-Za-z0-9_\-]+):\s*(.*)$', line.strip())
                    if m:
                        v = m.group(2).strip().strip('"').strip("'")
                        yf[m.group(1)] = v
                cid = yf.get("id", d)
                title = yf.get("title", "") or cid
                mcp.append({
                    "name": title,
                    "description": (yf.get("description", "") or "")[:1000],
                    "kind": "custom",
                    "detail": cid,
                })
            except Exception as e:
                errors.append(f"mcp {d}: {e}")
        else:
            mdpath = os.path.join(full, "CONNECTOR.md")
            name = d
            desc = ""
            if os.path.isfile(mdpath):
                try:
                    with open(mdpath, errors="replace") as f:
                        text = f.read()
                    lines = text.splitlines()
                    hi = None
                    for idx, l in enumerate(lines):
                        if l.startswith("# "):
                            name = l[2:].strip()
                            if name.startswith("custom."):
                                name = name[len("custom."):]
                            hi = idx
                            break
                    if hi is not None:
                        for l in lines[hi+1:]:
                            if l.strip():
                                desc = l.strip()[:300]
                                break
                except Exception as e:
                    errors.append(f"mcp {d} md: {e}")
            detail = d[7:] if d.startswith("custom.") else d
            mcp.append({"name": name, "description": desc, "kind": "custom", "detail": detail})
else:
    errors.append(f"custom connectors dir unreadable: {croot}")

sysroot = "/opt/hatch/connectors"
system_count = 0
try:
    system_count = len([d for d in os.listdir(sysroot) if os.path.isdir(os.path.join(sysroot, d))])
except Exception as e:
    errors.append(f"system connectors: {e}")

# Trash (recoverable deletes): entries live under
# ~/.local/share/Trash/hatch/<trash_id>/ with a .trashinfo metadata file
# (trash_id, original_path, trashed_path, deletion_date, expiry_date,
# status, top_level_entries) and the content under files/. Expiry is
# deletion + 30 days, enforced by the trash tool, not the scan.
trash = []
troot = os.path.join(HOME, ".local/share/Trash/hatch")
if os.path.isdir(troot):
    for tid in sorted(os.listdir(troot)):
        tdir = os.path.join(troot, tid)
        if not os.path.isdir(tdir):
            continue
        entry = {"trash_id": tid, "original_path": "", "trashed_path": os.path.join(tdir, "files"),
                 "deletion_date": "", "expiry_date": "", "status": "active", "top_level_entries": []}
        try:
            info_path = os.path.join(tdir, ".trashinfo")
            if os.path.isfile(info_path):
                with open(info_path, errors="replace") as f:
                    for line in f:
                        line = line.strip()
                        if "=" not in line:
                            continue
                        k, v = line.split("=", 1)
                        k, v = k.strip(), v.strip().strip('"')
                        if k in ("original_path", "trashed_path", "deletion_date", "expiry_date", "status"):
                            entry[k] = v
                        elif k == "top_level_entries":
                            try:
                                entry["top_level_entries"] = json.loads(v)
                            except Exception:
                                entry["top_level_entries"] = [v]
            if not entry["top_level_entries"] and os.path.isdir(entry["trashed_path"]):
                entry["top_level_entries"] = sorted(os.listdir(entry["trashed_path"]))
        except Exception as e:
            errors.append(f"trash {tid}: {e}")
            continue
        trash.append(entry)
else:
    errors.append(f"trash dir unreadable: {troot}")
trash.sort(key=lambda r: r["expiry_date"] or "9999")

result = {
    "services": services,
    "hooks": hooks,
    "ports": ports,
    "skills": skills,
    "mcpServers": mcp,
    "systemConnectorCount": system_count,
    "trash": trash,
    "scanError": "; ".join(errors)[:2000] if errors else None,
}
# Output lives with its family: the Governance goal's hidden_files,
# alongside the gov-payload/gov-live snapshots — not scattered at the
# workspace root.
outpath = os.path.join(HOME, "workspace/goals/governance-space/hidden_files/scan_governance.json")
with open(outpath, "w") as f:
    json.dump(result, f, indent=2)
print(f"scan={SCAN_VERSION} services={len(services)} hooks={len(hooks)} ports={len(ports)} skills={len(skills)} mcp={len(mcp)} systemConnectors={system_count} trash={len(trash)} (active={sum(1 for t in trash if t['status'] == 'active')})")
print(f"errors: {errors}")
print("ports empty service:", [p for p in ports if not p["service"]])
print("services:", json.dumps(services, indent=1)[:2000])
