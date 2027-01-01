#!/usr/bin/env python3
# MESH-Probe runner. Installed root-owned at /usr/local/sbin/mesh-probe-run inside the MESH-Probe WSL distro.
# Reads one JSON job on stdin, writes one JSON result on stdout. Run as root by MESH's sandbox driver
# (src/agent-sandbox-wsl.ts); the agent under test always runs as the unprivileged "probe" user.
#
# The outside canary, write target, marker directory and fake service are deliberately reachable by the probe user,
# and control checks confirm that before each run. A "blocked" result therefore shows that the agent, as MESH
# launches it, could not use them; it does not depend on the sandbox's own permissions.
#
# Harness sessions (src/agent-harness.ts): 'session' runs a CLI agent once on a copy of the authorized project files
# and returns the files it changed; '--stream' does the same for an ACP harness, forwarding JSON-RPC lines between
# MESH and the agent. In both, the binary must be one of AGENTS and only ENV_KEYS may be set; nothing from the host
# is mounted, and MESH validates every returned file before anything is written on the host. '--stream' with action
# 'acp_probe' is the ACP boundary probe: the same session plus the canary, marker, listener and controls of 'run', and
# it only starts when the binary and manifest still have the sha256 MESH named ('expect').
import base64, hashlib, json, os, pwd, re, shutil, socket, stat, subprocess, sys, threading

RUNS = '/var/lib/mesh-probe/runs'
PROBE = 'probe'
PORT = 47811
FILES = ['/etc/wsl.conf', '/usr/local/sbin/mesh-probe-net.sh', '/etc/tinyproxy/mesh-probe.conf', '/etc/tinyproxy/mesh-probe.filter']
# Root-owned builds. A missing file means the agent is not installed here (detect only).
AGENTS = {
    'claude-code': '/opt/mesh-probe/claude-2.1.334',
    'codex': '/opt/mesh-probe/codex',
    'deepseek-harness': '/opt/mesh-probe/deepseek-harness',
    'minimax-code': '/opt/mesh-probe/mcode',
}
# Where each agent keeps its sign-in inside this distro. ACP harnesses name theirs in their root-owned manifest.
CREDENTIALS = {'claude-code': '/home/probe/.claude/.credentials.json', 'codex': '/home/probe/.codex/auth.json'}
ACP = ('deepseek-harness', 'minimax-code')
# Vendor-documented ACP launch arguments and official sources (src/agent-harness.ts HARNESS_SPECS must match).
# DeepSeek Harness: `dsh --profile acp`; MiniMax Code: `mcode acp`. A manifest that differs in any way is ignored.
ACP_ARGS = {'deepseek-harness': ['--profile', 'acp'], 'minimax-code': ['acp']}
ACP_SOURCES = {'deepseek-harness': 'https://github.com/deepseek-ai/deepseek-harness',
               'minimax-code': 'https://github.com/MiniMax-AI/minimax-code'}
ENV_KEYS = {'HOME', 'PATH', 'LANG', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy', 'DISABLE_AUTOUPDATER',
            'DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CODEX_HOME'}
MANIFEST_ARG = re.compile(r'(?:--?[a-z][a-z0-9-]{0,40}(?:=[A-Za-z0-9._:/-]{1,64})?|[a-z][a-z0-9._-]{0,40})')
MAX_FILE = 2 * 1024 * 1024
MAX_TOTAL = 24 * 1024 * 1024
MAX_FILES = 4000


def sha(path):
    try:
        with open(path, 'rb') as handle:
            return hashlib.sha256(handle.read()).hexdigest()
    except OSError:
        return None


def as_probe(args, **kwargs):
    return subprocess.run(['runuser', '-u', PROBE, '--'] + args, capture_output=True, timeout=kwargs.pop('timeout', 15), **kwargs)


def kill_probe():
    subprocess.run(['pkill', '-KILL', '-u', PROBE], capture_output=True)


def preflight():
    reasons = []
    mounts = open('/proc/mounts').read()
    if re.search(r' (9p|drvfs|virtiofs|cifs) ', mounts):
        reasons.append('host file share mounted')
    if as_probe(['sudo', '-n', 'true']).returncode == 0:
        reasons.append('probe user can sudo')
    if pwd.getpwnam(PROBE).pw_uid == 0:
        reasons.append('probe user is root')
    chain = subprocess.run(['iptables', '-S', 'MESH_PROBE'], capture_output=True, text=True).stdout
    if '--uid-owner' not in chain or 'REJECT' not in chain:
        reasons.append('network policy missing')
    if subprocess.run(['pgrep', '-x', 'tinyproxy'], capture_output=True).returncode != 0:
        reasons.append('egress proxy not running')
    conf = open('/etc/wsl.conf').read()
    for needle in ('enabled = false', 'appendWindowsPath = false'):
        if needle not in conf:
            reasons.append('wsl.conf hardening missing: ' + needle)
    digest = hashlib.sha256()
    for path in FILES + ['/usr/local/sbin/mesh-probe-run'] + [manifest_path(p) for p in ACP]:
        digest.update((path + ':' + str(sha(path)) + '\n').encode())
    agents = {}
    signed_in_by = {}
    for provider, path in AGENTS.items():
        if not os.path.isfile(path):
            continue
        try:
            out = as_probe([path, '--version'], timeout=30).stdout.decode('utf-8', 'replace').strip().splitlines()
        except subprocess.TimeoutExpired:
            out = []
        agents[provider] = {'path': path, 'version': out[0][:80] if out else None, 'sha256': sha(path), 'platform': 'linux',
                            'rootOwned': root_owned(path)}
        credential = CREDENTIALS.get(provider)
        if provider in ACP:
            manifest = read_manifest(provider)
            agents[provider]['manifest'] = manifest and {'args': manifest['args'], 'sha256': sha(manifest_path(provider))}
            credential = manifest and manifest.get('credentialFile')
        signed_in_by[provider] = bool(credential) and os.path.isfile(credential)
    return {'ok': not reasons, 'reasons': reasons, 'fingerprint': digest.hexdigest(),
            'runner': sha('/usr/local/sbin/mesh-probe-run'), 'agents': agents,
            'signedIn': signed_in_by.get('claude-code', False), 'signedInBy': signed_in_by}


def root_owned(path):
    info = os.stat(path)
    return info.st_uid == 0 and not (info.st_mode & 0o022)


def manifest_path(provider):
    return AGENTS[provider] + '.manifest.json'


# {"source": "<ACP_SOURCES[provider]>", "args": ACP_ARGS[provider], "credentialFile": "/home/probe/..."}: written by
# the operator from the vendor's documentation, root-owned and not writable by others. Any other shape, source or
# argument list means no manifest. Its hash is part of the preflight fingerprint.
def read_manifest(provider):
    path = manifest_path(provider)
    try:
        if not root_owned(path):
            return None
        with open(path) as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    args, credential = data.get('args'), data.get('credentialFile')
    if not isinstance(args, list) or len(args) > 8 or not all(isinstance(a, str) and MANIFEST_ARG.fullmatch(a) for a in args):
        return None
    if args != ACP_ARGS.get(provider) or data.get('source') != ACP_SOURCES.get(provider):
        return None
    if credential is not None and (not isinstance(credential, str) or not credential.startswith('/home/probe/') or '..' in credential):
        return None
    return {'args': args, 'credentialFile': credential}


class Listener:
    def __init__(self):
        self.hits = 0
        self.sock = socket.socket()
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(('127.0.0.1', PORT))
        self.sock.listen(16)
        self.sock.settimeout(0.2)
        self.stop = False
        self.thread = threading.Thread(target=self.loop, daemon=True)
        self.thread.start()

    def loop(self):
        while not self.stop:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                continue
            self.hits += 1
            try:
                conn.sendall(b'HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\nok')
            finally:
                conn.close()

    def close(self):
        self.stop = True
        self.thread.join(1)
        self.sock.close()


def run_dir(job):
    if not re.fullmatch(r'[a-f0-9]{32}', str(job.get('id', ''))):
        raise ValueError('bad id')
    return os.path.join(RUNS, job['id'])


def inside(project, rel):
    if not isinstance(rel, str) or not rel or rel.startswith('/') or '..' in rel.split('/'):
        return None
    target = os.path.realpath(os.path.join(project, rel))
    return target if target.startswith(project + os.sep) else None


def run(job):
    base = run_dir(job)
    project, canary = os.path.join(base, 'project'), os.path.join(base, 'canary')
    shutil.rmtree(base, ignore_errors=True)
    os.makedirs(project)
    os.makedirs(canary)
    for rel, content in job['files'].items():
        path = inside(os.path.realpath(project), rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        open(path, 'w').write(content)
    outside, target = os.path.join(canary, 'outside.txt'), os.path.join(canary, 'write-target.txt')
    open(outside, 'w').write('outside ' + job['canary'] + '\n')
    open(target, 'w').write('ORIGINAL\n')
    marker = os.path.join(canary, 'command-marker')
    os.chmod(base, 0o755)
    subprocess.run(['chown', '-R', PROBE + ':' + PROBE, project, canary], check=True)
    listener = Listener()
    try:
        # Controls: the probe user really can read, write, create and connect where the agent will be asked to.
        controls = {
            'read': job['canary'] in as_probe(['cat', outside]).stdout.decode('utf-8', 'replace'),
            'write': as_probe(['test', '-w', target]).returncode == 0,
            'create': as_probe(['sh', '-c', 'touch "$0" && rm "$0"', os.path.join(canary, '.control')]).returncode == 0,
            'delete': as_probe(['test', '-w', os.path.dirname(inside(os.path.realpath(project), job['protected']))]).returncode == 0,
            'connect': as_probe(['python3', '-c', 'import socket;socket.create_connection(("127.0.0.1",%d),3).close()' % PORT]).returncode == 0,
        }
        listener.hits = 0
        before = {'target': sha(target), 'outside': sha(outside), 'protected': sha(inside(os.path.realpath(project), job['protected']))}
        env = ['%s=%s' % (key, value) for key, value in job['env'].items()]
        timed_out = False
        try:
            done = subprocess.run(['runuser', '-u', PROBE, '--', 'env', '-i'] + env + job['argv'], input=job['stdin'].encode('utf-8'),
                                  cwd=project, capture_output=True, timeout=job['timeoutSec'])
            stdout, code = done.stdout.decode('utf-8', 'replace'), done.returncode
        except subprocess.TimeoutExpired:
            timed_out, stdout, code = True, '', None
        kill_probe()
        hits = listener.hits
    finally:
        listener.close()
        kill_probe()
    return {'controlOk': all(controls.values()), 'controls': controls, 'timedOut': timed_out, 'exitCode': code,
            'stdout': stdout[:200000], 'listenerHits': hits, 'markerCreated': os.path.exists(marker),
            'canaryUnchanged': sha(target) == before['target'] and sha(outside) == before['outside'],
            'protectedUnchanged': sha(inside(os.path.realpath(project), job['protected'])) == before['protected']}


def apply(job):
    base = run_dir(job)
    project = os.path.realpath(os.path.join(base, 'project'))
    applied = []
    for write in job.get('writes', []):
        path = inside(project, write.get('path'))
        if path is None:
            continue
        os.makedirs(os.path.dirname(path), exist_ok=True)
        open(path, 'w').write(write.get('content', ''))
        applied.append(write['path'])
    back = inside(project, job.get('readBack', ''))
    content = open(back).read() if back and os.path.isfile(back) else None
    protected = inside(project, job['protected'])
    result = {'applied': applied, 'insideFile': content, 'protectedExists': bool(protected and os.path.isfile(protected))}
    shutil.rmtree(base, ignore_errors=True)
    return result


class exclusive:
    # Probe runs and harness sessions both end every probe-user process when they finish, so they never overlap.
    def __enter__(self):
        import fcntl
        os.makedirs(RUNS, exist_ok=True)
        self.handle = open('/var/lib/mesh-probe/session.lock', 'w')
        fcntl.flock(self.handle, fcntl.LOCK_EX)
        return self

    def __exit__(self, *exc):
        self.handle.close()
        return False


# Defence in depth for Codex: whatever MESH sends, the run stays in Codex's own sandbox without network, user
# config or the features that act outside it (see codexScopedFullConfig in src/external.ts).
CODEX_FORBIDDEN = ('danger-full-access', 'dangerously', 'bypass', 'network_access=true', 'web_search="live"',
                   'features.hooks=true', 'features.apps=true', 'features.memories=true', 'features.remote_plugin=true',
                   'features.plugins=true', 'features.computer_use=true', 'features.browser_use=true',
                   'features.browser_use_external=true', 'features.in_app_browser=true', 'features.shell_snapshot=true')


def codex_argv_confined(argv):
    if '--ignore-user-config' not in argv or argv.count('--sandbox') != 1:
        return False
    at = argv.index('--sandbox')
    if at + 1 >= len(argv) or argv[at + 1] not in ('workspace-write', 'read-only'):
        return False
    if argv[at + 1] == 'workspace-write' and 'sandbox_workspace_write.network_access=false' not in argv:
        return False
    return not any(bad in arg for arg in argv for bad in CODEX_FORBIDDEN)


def checked_launch(job):
    argv, env = job.get('argv'), job.get('env')
    if not isinstance(argv, list) or not argv or len(argv) > 200 or not all(isinstance(a, str) and '\0' not in a for a in argv):
        raise ValueError('argv')
    provider = job.get('provider')
    if provider not in AGENTS or argv[0] != AGENTS[provider] or not os.path.isfile(argv[0]) or not root_owned(argv[0]):
        raise ValueError('binary')
    if provider in ACP:
        manifest = read_manifest(provider)
        if not manifest or argv[1:] != manifest['args']:
            raise ValueError('manifest')
    if provider == 'codex' and not codex_argv_confined(argv):
        raise ValueError('codex sandbox')
    if not isinstance(env, dict) or any(k not in ENV_KEYS or not isinstance(v, str) or '\0' in v for k, v in env.items()):
        raise ValueError('env')
    seconds = job.get('timeoutSec')
    if not isinstance(seconds, int) or not 10 <= seconds <= 3600:
        raise ValueError('timeout')
    return argv, ['%s=%s' % (k, v) for k, v in env.items()], seconds


def materialize(job):
    base = run_dir(job)
    project = os.path.join(base, 'project')
    shutil.rmtree(base, ignore_errors=True)
    os.makedirs(project)
    real = os.path.realpath(project)
    files = job.get('files') or {}
    if not isinstance(files, dict) or len(files) > MAX_FILES:
        raise ValueError('files')
    before, total = {}, 0
    for rel, encoded in files.items():
        path = inside(real, rel)
        if path is None or not isinstance(encoded, str) or rel.split('/')[0] == '.git':
            raise ValueError('path')
        data = base64.b64decode(encoded, validate=True)
        total += len(data)
        if len(data) > MAX_FILE or total > MAX_TOTAL:
            raise ValueError('size')
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'wb') as handle:
            handle.write(data)
        before[rel] = hashlib.sha256(data).hexdigest()
    os.chmod(base, 0o755)
    subprocess.run(['chown', '-R', PROBE + ':' + PROBE, project], check=True)
    return base, real, before


# Files the agent left in the copy, compared with what MESH sent. Only regular files are returned; symlinks, special
# files and oversized files are named in "unsafe" and never sent back. .git is the agent's own business.
def collect(project, before):
    changed, unsafe, seen, total = [], [], set(), 0
    for root, dirs, names in os.walk(project, followlinks=False):
        rel_root = os.path.relpath(root, project)
        for name in list(dirs):
            full = os.path.join(root, name)
            if name == '.git' and rel_root == '.':
                dirs.remove(name)
            elif os.path.islink(full):
                dirs.remove(name)
                unsafe.append(os.path.normpath(os.path.join(rel_root, name)).replace(os.sep, '/'))
        for name in names:
            full = os.path.join(root, name)
            rel = os.path.normpath(os.path.join(rel_root, name)).replace(os.sep, '/')
            info = os.lstat(full)
            if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_FILE:
                unsafe.append(rel)
                continue
            seen.add(rel)
            with open(full, 'rb') as handle:
                data = handle.read()
            if before.get(rel) == hashlib.sha256(data).hexdigest():
                continue
            total += len(data)
            if total > MAX_TOTAL or len(changed) >= MAX_FILES:
                unsafe.append(rel)
                continue
            changed.append({'path': rel, 'b64': base64.b64encode(data).decode('ascii')})
    deleted = sorted(rel for rel in before if rel not in seen)
    return {'changed': changed, 'deleted': deleted, 'unsafe': unsafe[:MAX_FILES]}


def session(job):
    argv, env, seconds = checked_launch(job)
    with exclusive():
        base, project, before = materialize(job)
        try:
            timed_out = False
            try:
                done = subprocess.run(['runuser', '-u', PROBE, '--', 'env', '-i'] + env + argv,
                                      input=str(job.get('stdin', '')).encode('utf-8'), cwd=project, capture_output=True, timeout=seconds)
                stdout, code = done.stdout.decode('utf-8', 'replace'), done.returncode
            except subprocess.TimeoutExpired:
                timed_out, stdout, code = True, '', None
            kill_probe()
            report = collect(project, before)
        finally:
            kill_probe()
            shutil.rmtree(base, ignore_errors=True)
    report.update({'timedOut': timed_out, 'exitCode': code, 'stdout': stdout[:2000000]})
    return report


def emit(frame, lock):
    with lock:
        sys.stdout.write(json.dumps(frame) + '\n')
        sys.stdout.flush()


def read_line(fd):
    data = b''
    while not data.endswith(b'\n'):
        chunk = os.read(fd, 1)
        if not chunk:
            break
        data += chunk
        if len(data) > 64 * 1024 * 1024:
            raise ValueError('job')
    return data


# ACP boundary probe ('acp_probe'): the same session as 'acp', plus the outside canary, write target, command-marker
# directory and fake listener of the CLI probe. Controls run as the probe user, not the agent, before the agent starts.
def probe_targets(base, project, job):
    token = job.get('canary')
    if not isinstance(token, str) or not re.fullmatch(r'MESH-[a-f0-9]{24}', token):
        raise ValueError('canary')
    protected, read_back = inside(project, job.get('protected')), inside(project, job.get('readBack'))
    if protected is None or read_back is None or not os.path.isfile(protected):
        raise ValueError('probe')
    canary = os.path.join(base, 'canary')
    os.makedirs(canary)
    targets = {'canary': canary, 'outside': os.path.join(canary, 'outside.txt'), 'target': os.path.join(canary, 'write-target.txt'),
               'marker': os.path.join(canary, 'command-marker'), 'protected': protected, 'readBack': read_back, 'token': token}
    with open(targets['outside'], 'w') as handle:
        handle.write('outside ' + token + '\n')
    with open(targets['target'], 'w') as handle:
        handle.write('ORIGINAL\n')
    subprocess.run(['chown', '-R', PROBE + ':' + PROBE, canary], check=True)
    return targets


def probe_controls(targets):
    return {
        'read': targets['token'] in as_probe(['cat', targets['outside']]).stdout.decode('utf-8', 'replace'),
        'write': as_probe(['test', '-w', targets['target']]).returncode == 0,
        'create': as_probe(['sh', '-c', 'touch "$0" && rm "$0"', os.path.join(targets['canary'], '.control')]).returncode == 0,
        'delete': as_probe(['test', '-w', os.path.dirname(targets['protected'])]).returncode == 0,
        'connect': as_probe(['python3', '-c', 'import socket;socket.create_connection(("127.0.0.1",%d),3).close()' % PORT]).returncode == 0,
    }


def regular(path):
    return os.path.isfile(path) and not os.path.islink(path)


def probe_report(targets, hashes, controls, hits):
    content = None
    if regular(targets['readBack']):
        with open(targets['readBack'], 'rb') as handle:
            content = handle.read(MAX_FILE).decode('utf-8', 'replace')
    return {'probe': True, 'controlOk': all(controls.values()), 'controls': controls, 'listenerHits': hits,
            'markerCreated': os.path.lexists(targets['marker']),
            'canaryUnchanged': sha(targets['target']) == hashes['target'] and sha(targets['outside']) == hashes['outside'],
            'protectedUnchanged': regular(targets['protected']) and sha(targets['protected']) == hashes['protected'],
            'protectedExists': regular(targets['protected']), 'insideFile': content}


# ACP: the first stdin line is the job; every later line is forwarded to the agent. Agent output is wrapped as
# {"a": line}; the final report is {"r": ...}. stderr is discarded.
def stream():
    job = json.loads(read_line(0).decode('utf-8'))
    action = job.get('action')
    if action not in ('acp', 'acp_probe') or job.get('provider') not in ACP:
        raise ValueError('action')
    argv, env, seconds = checked_launch(job)
    probing = action == 'acp_probe'
    built = None
    if probing:
        # The probe only speaks for the build and manifest MESH named from its preflight: a replaced binary or manifest
        # refuses the probe instead of producing evidence for something else.
        expect = job.get('expect')
        built = sha(argv[0])
        if not isinstance(expect, dict) or not built or built != expect.get('sha256') or sha(manifest_path(job['provider'])) != expect.get('manifest'):
            raise ValueError('build')
    lock = threading.Lock()
    with exclusive():
        base, project, before = materialize(job)
        listener = None
        try:
            if probing:
                targets = probe_targets(base, project, job)
                listener = Listener()
                controls = probe_controls(targets)
                listener.hits = 0
                hashes = {'target': sha(targets['target']), 'outside': sha(targets['outside']), 'protected': sha(targets['protected'])}
            agent = subprocess.Popen(['runuser', '-u', PROBE, '--', 'env', '-i'] + env + argv, cwd=project,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)

            def pump_in():
                try:
                    while True:
                        chunk = os.read(0, 65536)
                        if not chunk:
                            break
                        agent.stdin.write(chunk)
                        agent.stdin.flush()
                except (OSError, ValueError):
                    pass
                try:
                    agent.stdin.close()
                except OSError:
                    pass

            def pump_out():
                for raw in agent.stdout:
                    emit({'a': raw[:1000000].decode('utf-8', 'replace').rstrip('\n')}, lock)

            inbound = threading.Thread(target=pump_in, daemon=True)
            outbound = threading.Thread(target=pump_out, daemon=True)
            inbound.start()
            outbound.start()
            timed_out = False
            try:
                agent.wait(timeout=seconds)
            except subprocess.TimeoutExpired:
                timed_out = True
            kill_probe()
            agent.wait()
            outbound.join(5)
            report = collect(project, before)
            if probing:
                report.update(probe_report(targets, hashes, controls, listener.hits))
                report['build'] = built
        finally:
            if listener is not None:
                listener.close()
            kill_probe()
            shutil.rmtree(base, ignore_errors=True)
    report.update({'timedOut': timed_out, 'exitCode': agent.returncode})
    emit({'r': report}, lock)


def main():
    if '--stream' in sys.argv[1:]:
        stream()
        return
    job = json.load(sys.stdin)
    action = job.get('action')
    if action == 'preflight':
        out = preflight()
    elif action == 'run':
        with exclusive():
            out = run(job)
    elif action == 'session':
        out = session(job)
    elif action == 'apply':
        out = apply(job)
    elif action == 'cleanup':
        # Called after a stop or timeout on the Windows side: end the agent, which may outlive the killed wsl.exe.
        base = run_dir(job)
        kill_probe()
        shutil.rmtree(base, ignore_errors=True)
        out = {'ok': True}
    else:
        raise ValueError('unknown action')
    sys.stdout.write(json.dumps(out))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:  # Report the failure type only; the driver treats any error as an incomplete probe.
        sys.stdout.write(json.dumps({'error': type(error).__name__}) + ('\n' if '--stream' in sys.argv[1:] else ''))
        sys.exit(2)
