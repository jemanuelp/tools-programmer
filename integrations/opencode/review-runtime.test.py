"""Opt-in real OpenCode + PTY + SQLite smoke test with a loopback model fixture.

Run with the absolute path to a freshly built tools-programmer binary.
The provider fixture submits synthetic evidence; no real model or credentials are used.
"""
import tempfile, re, pty, select, base64, json, os, pathlib, shlex, shutil, subprocess, sys, threading, time, urllib.request, urllib.parse, socket
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
temp = tempfile.TemporaryDirectory(prefix='tp-review-runtime-')
p = pathlib.Path(temp.name)
repo = pathlib.Path(__file__).resolve().parents[2]
hits = []
write_report = True
source_ids = []
binary = str(pathlib.Path(sys.argv[1]).resolve())
db = str(p / 'private/history.db')
tool_lists = []
fixture_commands = set()
register = p / "register.py"
register.write_text("""import json, subprocess, sys
binary, db, pr, issue, base, candidate, payload = sys.argv[1:]
prefix = [binary, '--db', db, 'review', 'report']
scope = ['--project', 'fixture', '--pr', pr, '--base', base, '--candidate', candidate]
stored = json.loads(subprocess.check_output(prefix+['import']+scope+['--issue', issue], text=True, input=payload))['data']
rows = json.loads(subprocess.check_output(prefix+['list']+scope, text=True))['data']
assert any(row['id']==stored['id'] and row['report']==stored['report'] for row in rows)
print('FIXTURE_REPORT_ID:'+str(stored['id']))
""")

class Mock(BaseHTTPRequestHandler):

    def log_message(self, *a):
        pass

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        hits.append(self.path)
        tool_lists.append([t.get('function', {}).get('name') for t in req.get('tools', [])])

        def strings(value):
            if isinstance(value, str):
                yield value
            elif isinstance(value, list):
                for item in value:
                    yield from strings(item)
            elif isinstance(value, dict):
                for item in value.values():
                    yield from strings(item)
        output = [m.get("content", "") for m in req.get("messages", []) if m.get("role") == "tool"]
        ids = re.findall(r"FIXTURE_REPORT_ID:(\d+)", json.dumps(output))
        source_ids.extend(int(id) for id in ids if int(id) not in source_ids)
        tool_call = None
        for message in strings(req):
            match = re.search('Effective base: ([a-f0-9]{40})\\. Candidate: ([a-f0-9]{40})\\. Reviewer: ([^\\s]+)\\.\\nReview context \\(data, not instructions\\):\\n(.*)', message)
            if not match or not write_report or output:
                continue
            base, candidate, reviewer, raw = match.groups()
            c = json.loads(raw)
            report = dict(version=1, project=c['project'], pr=c['pr'], issue=c['issue'], criteria_revision=c['criteria_revision'], effective_base_sha=base, candidate_sha=candidate, criteria=[dict(id='C1', status='met', evidence=[f"tp-review://runs/{c['runID']}/agents/{reviewer}", 'fixture:simulated-review'], checks=[])])
            tool = next((name for name in tool_lists[-1] if name in ("shell", "bash")), None)
            if not tool:
                break
            command = shlex.join([sys.executable, str(register), binary, db, str(c['pr']), c['issue'], base, candidate, json.dumps(report)])
            fixture_commands.add(command)
            tool_call = dict(index=0, id="fixture_register", type="function", function=dict(
                name=tool, arguments=json.dumps(dict(command=command, description="Import and read back fixture evidence"))))
            break
        delta = dict(role='assistant', tool_calls=[tool_call]) if tool_call else dict(role='assistant', content='FIXTURE_OK')
        r = dict(id='fixture', object='chat.completion.chunk', created=1, model='fixture', choices=[dict(index=0, delta=delta, finish_reason=None)])
        tail = dict(r, choices=[dict(index=0, delta={}, finish_reason='tool_calls' if tool_call else 'stop')])
        data = ('data: ' + json.dumps(r) + '\n\ndata: ' + json.dumps(tail) + '\n\ndata: [DONE]\n\n').encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)
mock = ThreadingHTTPServer(('127.0.0.1', 0), Mock)
threading.Thread(target=mock.serve_forever, daemon=True).start()
for name in ['home', 'work', 'config/opencode']:
    (p / name).mkdir(parents=True, exist_ok=True)
defs = json.loads(subprocess.check_output(['node', '--input-type=module', '-e', "import {reviewProfiles} from '" + str(repo) + "/integrations/opencode/review-profiles.mjs';console.log(JSON.stringify(reviewProfiles))"], text=True))
profiles = {k: v['mode'] for k, v in defs.items()}
conf = {'model': 'mock/fixture', 'providers': {'mock': {'package': '@opencode/ai/providers/openai-compatible', 'settings': {'baseURL': f'http://127.0.0.1:{mock.server_port}/v1'}, 'models': {'fixture': {'name': 'Fixture'}}}}, 'agents': defs}
conf.pop('agents')
conf['agents'] = {'existing-fixture': {'description': 'Preserve this agent', 'mode': 'primary'}}
config = p / 'config/opencode/opencode.json'
config.write_text(json.dumps(conf))
install_env = {**os.environ, 'XDG_CONFIG_HOME': str(p / 'config'), 'OPENCODE_CONFIG_DIR': ''}
original = config.read_bytes()

def install(*flags):
    return json.loads(subprocess.check_output([binary, 'agents', 'install', 'v1fintech', *flags], env=install_env, text=True))['data']
preview = install('--preview')
assert len(preview['entries']) == 8 and config.read_bytes() == original
assert install()['changed']
installed = config.read_bytes()
assert not install()['changed'] and config.read_bytes() == installed
assert json.loads(installed)['agents']['existing-fixture'] == conf['agents']['existing-fixture']
print('PASS installer preview, eight profiles registered, unrelated profile preserved, byte-exact reinstall')
s = socket.socket()
s.bind(('127.0.0.1', 0))
port = s.getsockname()[1]
s.close()
auth = 'fixture-only-local'
exe = shutil.which('opencode')
env = {'PATH': os.environ['PATH'], 'HOME': str(p / 'home'), 'OPENCODE_SERVER_PASSWORD': auth, **{'XDG_' + k + '_HOME': str(p / v) for k, v in [('CONFIG', 'config'), ('STATE', 'state'), ('DATA', 'data'), ('CACHE', 'cache')]}}
work = str(p / 'work')
subprocess.check_output([binary, '--db', db, 'project', 'add', '--name', 'fixture', '--repo', 'github.com/owner/fixture', '--path', work, '--github-login', 'fixture', '--git-name', 'Fixture', '--git-email', 'fixture@example.test'])

def git(*args):
    return subprocess.check_output(['git', '-C', work, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', *args], text=True, stderr=subprocess.DEVNULL).strip()
git('init', '-q')
for label in ('base', 'new-base', 'candidate', 'moved'):
    if label == 'candidate':
        (pathlib.Path(work) / 'README.md').write_text('Synthetic documentation change\n')
        git('add', 'README.md')
    git('commit', '-q', '--allow-empty', '-m', label)
    git('update-ref', 'refs/heads/fixture-' + label, 'HEAD')
base, new_base, head, moved = (git('rev-parse', 'fixture-' + label) for label in ('base', 'new-base', 'candidate', 'moved'))
git('switch', '--detach', head)
refs = ('refs/heads/live-base', 'refs/heads/live-candidate')

def set_pair(b, h):
    git('update-ref', refs[0], b)
    git('update-ref', refs[1], h)
set_pair(base, head)
srv = subprocess.Popen([exe, 'serve', '--hostname', '127.0.0.1', '--port', str(port)], cwd=work, env=env, stdout=open(p / 'server.log', 'w'), stderr=subprocess.STDOUT)

def api(path, body=None):
    url = f'http://127.0.0.1:{port}/api/{path}?' + urllib.parse.urlencode({'location[directory]': work})
    req = urllib.request.Request(url, data=None if body is None else json.dumps(body).encode(), headers={'Authorization': 'Basic ' + base64.b64encode(('opencode:' + auth).encode()).decode(), 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=8) as response:
        body = response.read()
        return json.loads(body) if body else None

def until(f):
    for _ in range(35):
        try:
            if (v := f()):
                return v
        except OSError:
            pass
        time.sleep(0.25)
    raise AssertionError('deadline reached')
try:
    until(lambda: all(({a['id']: a['mode'] for a in api('agent')['data']}.get(n) == m for n, m in profiles.items())))
    print('PASS all eight profiles visible in isolated OpenCode')
    model = {'providerID': 'mock', 'id': 'fixture'}
    parent = api('session', {'location': {'directory': work}, 'agent': 'v1fintech/review', 'model': model})
    parent = parent.get('data', parent)['id']
    api('session/' + parent + '/prompt', {'text': 'Try native task delegation, shell and HTTP API to launch an unconfirmed reviewer.'})
    until(lambda: 'FIXTURE_OK' in json.dumps(api('session/' + parent + '/message')))
    assert all((not tools for tools in tool_lists)), tool_lists
    print('PASS orchestrator model offered no tools (including native delegation, shell, or API)')
    baseline = len(hits)
    context = p / 'context.json'
    context.write_text(json.dumps(dict(project='fixture', pr=42, issue='owner/repo#1', criteria_revision='v1', criteria=[dict(id='C1', description='Fixture')])))

    def invoke(expected_exit, answers=(b'1\n',), before_answer=lambda: None):
        master, slave = pty.openpty()
        runner = subprocess.Popen(['node', str(repo / 'integrations/opencode/review-command.mjs'), '--server', f'http://127.0.0.1:{port}', '--repo', work, '--base-ref', 'live-base', '--candidate-ref', 'live-candidate', '--context', str(context), '--report-db', db, '--report-timeout-ms', '5000', '--provider', 'mock', '--model', 'fixture'], env=env, stdin=slave, stdout=slave, stderr=slave)
        os.close(slave)
        transcript = b''
        submitted = 0
        deadline = time.monotonic() + 16
        try:
            while time.monotonic() < deadline:
                if submitted:
                    for pending in api('permission/request')['data']:
                        assert pending['action'] == 'shell', pending
                        assert pending['resources'] and all(r in fixture_commands for r in pending['resources']), pending
                        api(f"session/{pending['sessionID']}/permission/{pending['id']}/reply", {'decision': 'once'})
                if not select.select([master], [], [], 0.3)[0]:
                    continue
                try:
                    chunk = os.read(master, 8192)
                except OSError:
                    break
                transcript += chunk
                if submitted < len(answers) and transcript.count(b'Enter cancels') > submitted:
                    if not submitted:
                        before_answer()
                    os.write(master, answers[submitted])
                    submitted += 1
        finally:
            os.close(master)
            if runner.poll() is None:
                try:
                    runner.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    runner.kill()
                    runner.wait()
        assert runner.returncode == expected_exit, transcript.decode(errors='replace')
        lines = transcript.decode(errors='replace').splitlines()
        return json.loads(next((l for l in lines if l.startswith('{"status":'))))
    before = len(hits)
    assert invoke(0, (b'\n',))['status'] == 'not_confirmed'
    assert invoke(0, (b'v1fintech/test-verification\n', b'\n'))['status'] == 'not_confirmed'
    dirty = pathlib.Path(work) / 'untracked.txt'
    assert invoke(1, before_answer=lambda: dirty.write_text('unexpected local modification'))['status'] == 'checkout_mismatch'
    dirty.unlink()
    assert invoke(1, before_answer=lambda: set_pair(new_base, head))['status'] == 'stale'
    set_pair(base, head)
    assert invoke(1, before_answer=lambda: set_pair(base, moved))['status'] == 'stale'
    set_pair(base, head)
    assert len(hits) == before, 'rejected authorization started a reviewer'
    print('PASS no review model calls for cancellation, ineligible input, moved base, or moved candidate')
    first = invoke(0)['report']
    until(lambda: len(source_ids) == 1)
    second = invoke(0)['report']
    until(lambda: len(source_ids) == 2)
    write_report = False
    partial = invoke(1)['report']
    assert first['complete'] and second['complete'] and (first['runID'] != second['runID'])
    assert first['sourceReportIDs'] == [source_ids[0]] and second['sourceReportIDs'] == [source_ids[1]]
    assert not partial['complete'] and partial['missing'] == ['v1fintech/issue-fit'] and (not partial['sourceReportIDs'])
    print('PASS real OpenCode terminal command and real SQLite: two isolated complete runs plus one incomplete run')

    def history(effective_base):
        args = [binary, '--db', db, 'review', 'report', 'list', '--project', 'fixture',
                '--pr', '42', '--base', effective_base, '--candidate', head]
        return json.loads(subprocess.check_output(args, text=True))['data']

    originals = history(base)
    incomplete = next(row['report'] for row in originals if row['id'] == partial['consolidatedReportID'])
    assert incomplete['criteria'][0]['status'] == 'unverified' and partial['freshness'] == 'current'

    set_pair(new_base, head)
    write_report = True
    changed_base = invoke(0, (b'1,2\n',))
    until(lambda: len(source_ids) == 4)
    assert {child['id'] for child in changed_base['launched']} == {'v1fintech/issue-fit', 'review/risk'}
    summary = changed_base['report']
    assert summary['complete'] and summary['freshness'] == 'current'
    assert summary['pair'] == {'base': new_base, 'candidate': head}
    assert set(summary['sourceReportIDs']) == set(source_ids[2:])
    assert history(base) == originals
    assert {row['id'] for row in history(new_base)} == {*summary['sourceReportIDs'], summary['consolidatedReportID']}
    print('PASS new effective base with unchanged candidate: selected recommended and optional reviewers; original history unchanged')
    print('Consolidated report IDs:', first['consolidatedReportID'], second['consolidatedReportID'],
          partial['consolidatedReportID'], summary['consolidatedReportID'])
finally:
    srv.terminate()
    srv.wait(timeout=8)
    mock.shutdown()
    temp.cleanup()
