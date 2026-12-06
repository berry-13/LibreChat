#!/usr/bin/env python3 -I
# PreToolUse hook: confines the fast-anything agent's file access to the experiment worktree.
import json, os, sys, time
d = json.load(sys.stdin)
tool = d.get('tool_name', ''); ti = d.get('tool_input', {}) or {}
WT = '/home/fleet/cow/worktrees/librechat/scorpionfish'
TMP = '/home/fleet/.ramtmp/fast-anything'
RW = [WT, TMP, '/home/fleet/.cargo', '/home/fleet/.rustup', '/tmp/claude-1001', '/tmp/fast-anything']
RO = ['/usr', '/lib', '/lib64', '/opt', '/bin', '/sbin', '/proc/cpuinfo', '/proc/meminfo', '/etc/ld.so.cache', '/etc/os-release', '/dev/null']
DENY = ['/home/fleet/.cargo/credentials', '/home/fleet/.cargo/credentials.toml']
def under(p, roots): return any(p == r or p.startswith(r.rstrip('/') + '/') for r in roots)
def check(p, write):
    if not p: return None
    p = os.path.realpath(os.path.join(d.get('cwd') or WT, os.path.expanduser(p)))
    if under(p, DENY): return f'denied {p}'
    if under(p, RW) or (not write and under(p, RO)): return None
    return f'outside worktree: {p}'
bad = None
if tool in ('Edit', 'Write', 'MultiEdit', 'NotebookEdit'):
    bad = check(ti.get('file_path') or ti.get('notebook_path'), True)
elif tool == 'Read':
    bad = check(ti.get('file_path'), False)
elif tool in ('Glob', 'Grep'):
    bad = check(ti.get('path') or d.get('cwd') or WT, False)
    pat = ti.get('pattern', '') if tool == 'Glob' else ti.get('glob', '') or ''
    if not bad and pat.startswith(('/', '~', '..')): bad = check(pat.split('*')[0] or '/', False)
elif tool == 'Bash':
    c = (ti.get('command') or '').strip()
    if not c.startswith('cargo ') or any(x in c for x in ('&&', '||', ';', '|', '`', '$(', '>', '<', '\n')):
        bad = f'bash not allowed: {c[:80]}'
elif tool.startswith(('Web', 'mcp__', 'Task', 'Agent')) or tool not in ('TodoWrite',):
    if tool not in ('Edit','Write','MultiEdit','NotebookEdit','Read','Glob','Grep','Bash','TodoWrite'): bad = f'tool not allowed: {tool}'
with open(TMP + '/agent-tools.log', 'a') as f:
    f.write(json.dumps({'t': time.strftime('%H:%M:%S'), 'tool': tool, 'input': {k: (str(v)[:200]) for k, v in ti.items()}, 'cwd': d.get('cwd'), 'blocked': bad}) + '\n')
if bad:
    print(f'fast-anything experiment guard: {bad}', file=sys.stderr); sys.exit(2)
