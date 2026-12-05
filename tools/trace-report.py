#!/usr/bin/env python3
"""Weekly CodeMode usage report built from real Antigravity CLI trajectories.

Reads ~/.gemini/antigravity-cli/conversations/*.db (read-only) and cli logs,
skips sessions rooted in temp dirs (eval runs), compares the last N days with
the N days before, prints Markdown and appends one JSON line to a history file.

Usage: trace-report.py [--days 7] [--history evals/history.jsonl] [--out report.md]
"""
import argparse
import collections
import datetime as dt
import glob
import json
import os
import re
import sqlite3
import statistics
import subprocess

AGY = os.path.expanduser("~/.gemini/antigravity-cli")
TEMP_ROOTS = ("/private/var/folders/", "/var/folders/", "/tmp/", "/private/tmp/")
ROOT_RE = re.compile(rb"file://(/[\x21-\x7e]{2,300}?)(?=[\x00-\x20\x7f-\xff]|$)")


def varint(b, i):
    r = s = 0
    while True:
        c = b[i]; i += 1; r |= (c & 0x7F) << s; s += 7
        if c < 0x80:
            return r, i


def parse(b):
    out = collections.defaultdict(list); i = 0
    try:
        while i < len(b):
            k, i = varint(b, i); f, t = k >> 3, k & 7
            if t == 0: v, i = varint(b, i)
            elif t == 2:
                n, i = varint(b, i); v = b[i:i + n]; i += n
            elif t == 1: v = b[i:i + 8]; i += 8
            elif t == 5: v = b[i:i + 4]; i += 4
            else: return out
            out[f].append(v)
    except Exception:
        pass
    return out


def g(m, *path):
    for j, p in enumerate(path):
        if not m or p not in m: return None
        v = m[p][0]
        if j < len(path) - 1: m = parse(v) if isinstance(v, bytes) else None
        else: return v


def is_codemode(name):
    return "codemode" in name or name in ("execute", "inspect", "search", "configure")


def session(path):
    c = sqlite3.connect(f"file:{path}?mode=ro&immutable=1", uri=True)
    rows = c.execute("select idx,step_type,status,metadata,error_details from steps order by idx").fetchall()
    tools, errs, ts, root = collections.Counter(), collections.Counter(), [], None
    for _, _, _, meta, err in rows:
        m = parse(meta or b"")
        t = g(m, 1, 1)
        if t: ts.append(t)
        name = g(m, 4, 2)
        if not name: continue
        name = name.decode(errors="replace")
        if name == "call_mcp_tool":
            try:
                a = json.loads(g(m, 4, 3))
                name = "mcp:%s:%s" % (a.get("ServerName") or a.get("serverName") or a.get("server"),
                                      a.get("ToolName") or a.get("toolName") or a.get("name"))
            except Exception:
                name = "mcp:?"
        tools[name] += 1
        if err and len(err) > 2: errs[name] += 1
    for (data,) in c.execute("select data from trajectory_metadata_blob"):
        hit = ROOT_RE.search(data or b"")
        if hit:
            root = hit.group(1).decode(errors="replace")
            break
    inp = calls = 0
    for (data,) in c.execute("select data from gen_metadata"):
        um = parse(g(parse(data), 1, 4) or b"")
        if um:
            calls += 1
            inp += sum(um[f][0] for f in (1, 5) if f in um and isinstance(um[f][0], int))
    if not ts: return None
    cm = sum(v for k, v in tools.items() if is_codemode(k))
    return dict(start=min(ts), dur=max(ts) - min(ts), calls=calls, input=inp, tools=sum(tools.values()),
                cm=cm, cm_err=sum(v for k, v in errs.items() if is_codemode(k)), root=root or "?")


def panics(since, until):
    out = collections.Counter()
    for f in glob.glob(f"{AGY}/log/cli-*.log"):
        if os.path.getmtime(f) < since: continue
        for line in open(f, errors="replace"):
            if "panicked" not in line or not line.startswith("E"): continue
            m = re.match(r"E(\d{4}) (\d\d:\d\d:\d\d)", line)
            hook = re.search(r'hook "jsonhook__([^_"]+)', line)
            if not m or not hook: continue
            mon, day = int(m.group(1)[:2]), int(m.group(1)[2:])
            yr = dt.datetime.fromtimestamp(os.path.getmtime(f)).year
            ts = dt.datetime.strptime(f"{yr}-{mon:02d}-{day:02d} {m.group(2)}", "%Y-%m-%d %H:%M:%S").timestamp()
            if since <= ts < until: out[hook.group(1)] += 1
    return dict(out)


def summarize(ss):
    if not ss: return dict(n=0)
    med = lambda k: statistics.median(s[k] for s in ss)
    tools = sum(s["tools"] for s in ss); cm = sum(s["cm"] for s in ss)
    return dict(n=len(ss), sessions_with_codemode=sum(1 for s in ss if s["cm"]),
                codemode_share=round(cm / tools, 3) if tools else 0,
                codemode_error_rate=round(sum(s["cm_err"] for s in ss) / cm, 3) if cm else 0,
                median_llm_calls=med("calls"), median_input_tokens=int(med("input")),
                median_minutes=round(med("dur") / 60, 1))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=7)
    ap.add_argument("--history", default=os.path.join(os.path.dirname(__file__), "..", "evals", "history.jsonl"))
    ap.add_argument("--out")
    a = ap.parse_args()
    now = dt.datetime.now().timestamp(); w = a.days * 86400
    cur, prev = [], []
    for d in glob.glob(f"{AGY}/conversations/*.db"):
        if os.path.getmtime(d) < now - 2 * w: continue
        try: s = session(d)
        except Exception: continue
        if not s or s["root"].startswith(TEMP_ROOTS) or s["calls"] == 0: continue
        (cur if s["start"] >= now - w else prev if s["start"] >= now - 2 * w else []).append(s)
    try: commit = subprocess.run(["git", "-C", os.path.dirname(__file__), "rev-parse", "--short", "HEAD"],
                                 capture_output=True, text=True).stdout.strip()
    except Exception: commit = "?"
    rc, rp = summarize(cur), summarize(prev)
    pc, pp = panics(now - w, now), panics(now - 2 * w, now - w)
    rec = dict(kind="trace-report", date=dt.date.today().isoformat(), days=a.days, commit=commit,
               current=rc, previous=rp, hook_panics=pc, hook_panics_prev=pp)
    rows = [("сессий", "n"), ("сессий с codemode", "sessions_with_codemode"), ("доля вызовов codemode", "codemode_share"),
            ("ошибки codemode", "codemode_error_rate"), ("медиана ходов LLM", "median_llm_calls"),
            ("медиана входных токенов", "median_input_tokens"), ("медиана времени, мин", "median_minutes")]
    md = [f"# CodeMode: отчёт за {a.days} дн. ({rec['date']}, {commit})", "",
          f"| метрика | прошлые {a.days} дн. | последние {a.days} дн. |", "|---|---:|---:|"]
    md += [f"| {t} | {rp.get(k, '—')} | {rc.get(k, '—')} |" for t, k in rows]
    md += ["", f"Паники хуков в CLI (баг agy, до запуска хука): было {pp or 0}, стало {pc or 0}.",
           "Сессии из временных папок (эвал-прогоны) исключены. Задачи в окнах разные: это наблюдение, не A/B."]
    text = "\n".join(md) + "\n"
    print(text)
    if a.out:
        os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
        open(a.out, "w").write(text)
    os.makedirs(os.path.dirname(os.path.abspath(a.history)), exist_ok=True)
    with open(a.history, "a") as f: f.write(json.dumps(rec, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
