#!/usr/bin/env python3
"""Run pass 1, resolve name-path overrides to ids, run pass 2, write lakespace.figcraft."""
import json, subprocess, sys, os, fnmatch
D = os.path.dirname(os.path.abspath(__file__))
CLI = os.path.expanduser('~/.local/bin/figcraft-cli')
TAG = os.environ.get('TAG', '')
X = ('.' + TAG) if TAG else ''
OUT = os.path.join(os.path.dirname(D), 'LakeSpace Design System.figcraft') if not TAG else os.path.join(D, 'wip', TAG + '.figcraft')
os.makedirs(os.path.join(D, 'wip'), exist_ok=True)
os.chdir(D)

def run(script, inp, out):
    args = [CLI, 'run', script, '--out', out] + (['--in', inp] if inp else [])
    p = subprocess.run(args, capture_output=True, text=True)
    lines = [json.loads(l) for l in p.stdout.splitlines() if l.startswith('{')]
    bad = [l for l in lines if not l.get('ok')]
    warn = [l for l in lines if l.get('ok') and isinstance(l.get('result'), dict) and l['result'].get('warnings')]
    if p.returncode or bad:
        print(p.stderr[-2000:]); print(json.dumps(bad[:5])[:3000]); sys.exit(1)
    return lines, warn

steps = json.load(open(f'pass1{X}.json'))
lines, warn = run(f'pass1{X}.json', None, f'pass1{X}.figcraft')
ids = {}
for l in lines:
    r = l.get('result')
    if isinstance(r, dict) and 'id' in r:
        ids[steps[l['step']]['as']] = r['id']
seen = set()
for w in warn:
    for m in w['result']['warnings']:
        key = m[:80]
        if key not in seen: seen.add(key); print('warn:', m[:200])

subprocess.run([CLI, 'convert', f'pass1{X}.figcraft', f'pass1.tree{X}.json'], capture_output=True)
nodes = json.load(open(f'pass1.tree{X}.json'))['nodes']
def kids(i): return [nodes[str(c)] for c in nodes[str(i)].get('children', [])]
def select(root, pattern):
    """pattern: 'glyph' = every descendant vector named glyph; 'a/b/c' = name path with * wildcards."""
    parts = pattern.split('/')
    if len(parts) == 1:
        out, stack = [], [root]
        while stack:
            n = stack.pop()
            for c in kids(n):
                if fnmatch.fnmatch(c['name'], parts[0]): out.append(c['id'])
                stack.append(c['id'])
        return out
    cur = [root]
    for p in parts:
        cur = [c['id'] for n in cur for c in kids(n) if fnmatch.fnmatch(c['name'], p)]
    return cur

ov = json.load(open(f'overrides{X}.json'))
p2, miss = [], 0
for o in ov:
    rid = ids.get(o['ref'])
    found = select(rid, o['select']) if rid else []
    if not found: miss += 1; print('unresolved:', o['ref'], o['select']); continue
    p2.append({'command': 'node.set', 'params': {'ids': found, 'props': o['props']}})
print(f'overrides {len(p2)} resolved, {miss} unresolved')
json.dump(p2 or [{'command': 'page.list', 'params': {}}], open(f'pass2{X}.json', 'w'))
run(f'pass2{X}.json', f'pass1{X}.figcraft', OUT)
json.dump(ids, open(f'ids{X}.json', 'w'))
print('wrote', OUT)
