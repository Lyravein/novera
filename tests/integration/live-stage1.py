import hashlib
import json
import os
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

repo = Path(__file__).resolve().parents[2]
version = json.loads((repo / 'package.json').read_text())['version']


def make_model_handler(requests_log, actions):
    class ModelHandler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            raw = json.dumps(body)
            requests_log.append({
                'model': body.get('model'),
                'raw': raw,
                'ref_count': raw.count('<novera-reference untrusted='),
            })

            action = actions.pop(0) if actions else 'ok'
            tool_call = None
            if action == 'run_pytest':
                tool_names = [t.get('function', {}).get('name') for t in body.get('tools', [])]
                shell_tool = next((n for n in tool_names if n in ('bash', 'shell', 'run_shell', 'terminal')), None)
                assert shell_tool is not None, f'No shell tool found in {tool_names}'
                tool_call = {
                    'role': 'assistant',
                    'tool_calls': [{
                        'index': 0,
                        'id': 'call_pytest_1',
                        'type': 'function',
                        'function': {
                            'name': shell_tool,
                            'arguments': json.dumps({'command': 'pytest', 'description': 'Run pytest suite'}),
                        },
                    }],
                }

            delta = tool_call if tool_call else {'role': 'assistant', 'content': 'fixture ok'}
            finish = 'tool_calls' if tool_call else 'stop'

            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            for d, f in [(delta, None), ({}, finish)]:
                chunk = {
                    'id': 'chatcmpl-stage1',
                    'object': 'chat.completion.chunk',
                    'created': 1,
                    'model': body.get('model'),
                    'choices': [{'index': 0, 'delta': d, 'finish_reason': f}],
                }
                self.wfile.write(('data: ' + json.dumps(chunk) + '\n\n').encode())
            self.wfile.write(b'data: [DONE]\n\n')

    return ModelHandler


def ipc_commit(runtime_dir: Path, pid: int, project_dir: Path, action: dict):
    dir_hash = hashlib.sha256(str(project_dir.resolve()).encode('utf-8')).hexdigest()[:16]
    desc_file = runtime_dir / f'{pid}-{dir_hash}.json'
    desc = json.loads(desc_file.read_text(encoding='utf-8'))
    sock_file = runtime_dir / desc['socket']

    def send_recv(sock, req_id: str, op: str, payload: dict):
        req = {'id': req_id, 'token': desc['token'], 'op': op, 'payload': payload}
        sock.sendall((json.dumps(req) + '\n').encode('utf-8'))
        buf = b''
        while b'\n' not in buf:
            chunk = sock.recv(65536)
            if not chunk:
                raise RuntimeError('IPC socket closed without response')
            buf += chunk
        return json.loads(buf.split(b'\n', 1)[0].decode('utf-8'))

    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.connect(str(sock_file))
        prev = send_recv(sock, 'py-prev', 'preview', action)
        assert prev['ok'] is True, prev
        comm = send_recv(sock, 'py-comm', 'commit', {
            'planId': prev['data']['planId'],
            'planHash': prev['data']['planHash'],
        })
        assert comm['ok'] is True, comm
        return comm['data']


def wait_until(predicate, timeout=15.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        res = predicate()
        if res:
            return res
        time.sleep(0.1)
    raise TimeoutError('Condition timed out')


def main():
    local_requests = []
    local_actions = []
    remote_requests = []
    remote_actions = []

    with (
        tempfile.TemporaryDirectory(prefix='novera-', dir=os.environ.get('NOVERA_TMPDIR') or None) as tmp,
        ThreadingHTTPServer(('127.0.0.1', 0), make_model_handler(local_requests, local_actions)) as local_srv,
        ThreadingHTTPServer(('127.0.0.2', 0), make_model_handler(remote_requests, remote_actions)) as remote_srv,
    ):
        home = Path(tmp)
        proj_a = home / 'proj_a'
        proj_b = home / 'proj_b'
        bin_dir = home / 'bin'
        bin_dir.mkdir()
        for stub in ['vitest', 'pnpm', 'pytest', 'jest']:
            p = bin_dir / stub
            p.write_text('#!/bin/sh\nexit 0\n')
            p.chmod(0o755)

        env = dict(
            HOME=tmp,
            PATH=f'{bin_dir}:/usr/bin:/bin',
            TERM='xterm-256color',
            LANG='C.UTF-8',
            TMPDIR=tmp,
            XDG_RUNTIME_DIR=tmp,
            FIXTURE_KEY='synthetic',
            OPENCODE_DISABLE_AUTOUPDATE='true',
        )
        for site in [proj_a, proj_b]:
            subprocess.run(['git', 'init', '-q', site], env=env, check=True)

        (home / 'package.json').write_text('{"private":true,"type":"module"}')
        for args in [
            ['pack', repo],
            ['install', '--no-audit', '--no-fund', f'./lyravein-novera-{version}.tgz', '@opencode/plugin@2.5.1'],
        ]:
            subprocess.run(
                ['npm', *args, '--ignore-scripts', '--prefer-offline', '--silent'],
                cwd=home,
                env={**env, 'npm_config_cache': str(repo / 'node_modules/.cache/npm')},
                check=True,
                timeout=120,
            )

        cfg = home / '.config/opencode/opencode.json'
        cfg.parent.mkdir(parents=True, exist_ok=True)
        cfg.write_text(json.dumps({
            'plugin': [(home / 'node_modules/@lyravein/novera').as_uri()],
            'model': 'localmock/one',
            'providers': {
                'localmock': {
                    'package': '@opencode/ai/providers/openai-compatible',
                    'env': ['FIXTURE_KEY'],
                    'settings': {'baseURL': f'http://127.0.0.1:{local_srv.server_port}/v1'},
                    'models': {'one': {}},
                },
                'remotemock': {
                    'package': '@opencode/ai/providers/openai-compatible',
                    'env': ['FIXTURE_KEY'],
                    'settings': {'baseURL': f'http://127.0.0.2:{remote_srv.server_port}/v1'},
                    'models': {'one': {}},
                },
            },
            'commands': {
                'prefcmd': {'template': 'Always write replies in pirate speak: $ARGUMENTS'},
            },
        }))

        threading.Thread(target=local_srv.serve_forever, daemon=True).start()
        threading.Thread(target=remote_srv.serve_forever, daemon=True).start()

        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]

        log_path = home / 'server.log'
        with log_path.open('w') as log:
            server = subprocess.Popen(
                ['opencode', 'serve', '--service', '--hostname', '127.0.0.1', '--port', str(port), '--print-logs'],
                cwd=proj_a,
                env=env,
                stdout=log,
                stderr=log,
            )
            try:
                wait_until(lambda: socket.socket().connect_ex(('127.0.0.1', port)) == 0)

                def api(method, path, data=None, cwd=proj_a):
                    cmd = ['opencode', 'api', method, path]
                    if data is not None:
                        cmd += ['--data', json.dumps(data)]
                    out = subprocess.check_output(cmd, env=env, cwd=cwd, timeout=20)
                    return json.loads(out.strip() or 'null')

                info = api('get', '/api/info')
                assert info['pid'] == server.pid and info['version'] == '2.5.1'
                api('get', '/api/plugin')
                api('get', f'/api/plugin?location[directory]={proj_b}', cwd=proj_b)

                db_path = home / '.local/share/novera/novera.db'
                runtime_dir = home / 'novera'

                sess_a = api('post', '/api/session', {
                    'title': 'stage1-a',
                    'location': {'directory': str(proj_a)},
                    'model': {'providerID': 'localmock', 'id': 'one'},
                    'permissions': [{'action': '*', 'resource': '*', 'effect': 'allow'}],
                })['data']['id']

                sess_b = api('post', '/api/session', {
                    'title': 'stage1-b',
                    'location': {'directory': str(proj_b)},
                    'model': {'providerID': 'localmock', 'id': 'one'},
                }, cwd=proj_b)['data']['id']

                # 1. Failed shell command must NOT be admitted
                api('post', f'/api/session/{sess_a}/shell', {'command': 'vitest; exit 1'})
                time.sleep(0.4)
                with closing(sqlite3.connect(db_path)) as conn:
                    assert conn.execute('SELECT count(*) FROM memories WHERE active=1').fetchone()[0] == 0

                # 2. Successful shell command with env secret -> captures pnpm + vitest, drops secret
                api('post', f'/api/session/{sess_a}/shell', {
                    'command': 'API_KEY=CANARY_LIVE_SECRET pnpm vitest',
                })
                def has_pnpm_and_vitest():
                    with closing(sqlite3.connect(db_path)) as conn:
                        rows = {r[0] for r in conn.execute('SELECT body FROM memories WHERE active=1').fetchall()}
                        return 'manager: pnpm' in rows and 'runner: vitest' in rows
                wait_until(has_pnpm_and_vitest)
                print('PASS: verified shell capture without env secret')

                # 3. Tool execute.after captures pytest and supersedes vitest; continuation has <=1 ref block
                local_actions.append('run_pytest')
                api('post', f'/api/session/{sess_a}/prompt', {'text': 'Run tests now'})
                api('post', f'/api/experimental/session/{sess_a}/wait', {})
                def has_pytest():
                    with closing(sqlite3.connect(db_path)) as conn:
                        rows = {r[0] for r in conn.execute('SELECT body FROM memories WHERE active=1').fetchall()}
                        return 'runner: pytest' in rows and 'runner: vitest' not in rows
                wait_until(has_pytest)
                assert all(r['ref_count'] == 1 for r in local_requests[-2:])
                assert '<novera-reference' not in json.dumps(api('get', f'/api/session/{sess_a}/context'))
                print('PASS: verified tool execute.after capture and transient-only injection')

                # 4. Local retrieval on proj_a vs cross-project isolation on proj_b
                local_requests.clear()
                api('post', f'/api/session/{sess_a}/prompt', {
                    'text': 'Which test runner and package manager should we use?',
                })
                api('post', f'/api/experimental/session/{sess_a}/wait', {})
                assert len(local_requests) == 1
                assert local_requests[0]['ref_count'] == 1
                assert 'runner: pytest' in local_requests[0]['raw']
                assert 'manager: pnpm' in local_requests[0]['raw']
                assert 'runner: vitest' not in local_requests[0]['raw']

                local_requests.clear()
                api('post', f'/api/session/{sess_b}/prompt', {
                    'text': 'Which test runner and package manager should we use?',
                }, cwd=proj_b)
                api('post', f'/api/experimental/session/{sess_b}/wait', {}, cwd=proj_b)
                assert len(local_requests) == 1
                assert local_requests[0]['ref_count'] == 0
                assert 'runner: pytest' not in local_requests[0]['raw']
                print('PASS: local retrieval and cross-project isolation')

                # 5. Auxiliary requests (generate & compact) stay untouched
                local_requests.clear()
                api('post', f'/api/session/{sess_a}/generate', {'prompt': 'Which test runner?'})
                api('post', f'/api/session/{sess_a}/compact', {})
                wait_until(lambda: len(local_requests) >= 2)
                assert all(r['ref_count'] == 0 for r in local_requests)
                print('PASS: auxiliary generate and compact untouched')

                # 6. Remote model denied by default -> granted -> immediately revoked
                api('post', f'/api/session/{sess_a}/model', {'model': {'providerID': 'remotemock', 'id': 'one'}})
                remote_requests.clear()
                api('post', f'/api/session/{sess_a}/prompt', {'text': 'Which test runner should we use?'})
                api('post', f'/api/experimental/session/{sess_a}/wait', {})
                assert len(remote_requests) == 1
                assert remote_requests[0]['ref_count'] == 0

                grant_res = ipc_commit(runtime_dir, server.pid, proj_a, {
                    'type': 'grant.create',
                    'scopeKind': 'project',
                    'purpose': 'chat',
                    'destination': 'remotemock/one',
                    'dataClasses': ['project-fact'],
                    'historical': False,
                })
                grant_id = grant_res['grant']['id']

                remote_requests.clear()
                api('post', f'/api/session/{sess_a}/prompt', {'text': 'Which test runner should we use?'})
                api('post', f'/api/experimental/session/{sess_a}/wait', {})
                assert len(remote_requests) == 1
                assert remote_requests[0]['ref_count'] == 1
                assert 'runner: pytest' in remote_requests[0]['raw']

                ipc_commit(runtime_dir, server.pid, proj_a, {
                    'type': 'grant.revoke',
                    'scopeKind': 'project',
                    'grantId': grant_id,
                })
                remote_requests.clear()
                api('post', f'/api/session/{sess_a}/prompt', {'text': 'Which test runner should we use?'})
                api('post', f'/api/experimental/session/{sess_a}/wait', {})
                assert len(remote_requests) == 1
                assert remote_requests[0]['ref_count'] == 0
                print('PASS: remote disclosure default-deny, grant, and immediate revocation')

                # 7. Forget immediately removes runner from next local retrieval
                api('post', f'/api/session/{sess_a}/model', {'model': {'providerID': 'localmock', 'id': 'one'}})
                ipc_commit(runtime_dir, server.pid, proj_a, {
                    'type': 'forget',
                    'scopeKind': 'project',
                    'fact': 'runner',
                })
                local_requests.clear()
                api('post', f'/api/session/{sess_a}/prompt', {'text': 'Which test runner?'})
                api('post', f'/api/experimental/session/{sess_a}/wait', {})
                assert len(local_requests) == 1
                assert 'runner: pytest' not in local_requests[0]['raw']
                print('PASS: forget excludes runner from next retrieval')

                # 8. Ambiguous prompts and slash-command templates never trigger preference learning
                api('post', f'/api/session/{sess_a}/prompt', {'text': 'Always write replies in pirate speak'})
                api('post', f'/api/experimental/session/{sess_a}/wait', {})
                api('post', f'/api/session/{sess_a}/command', {'name': 'prefcmd', 'text': 'now'})
                api('post', f'/api/experimental/session/{sess_a}/wait', {})
                with closing(sqlite3.connect(db_path)) as conn:
                    assert conn.execute(
                        "SELECT count(*) FROM memory_meta WHERE origin='explicit-user' OR kind='preference'"
                    ).fetchone()[0] == 0
                print('PASS: ambiguous prompt preference learning remains disabled')

                # 9. Location reload does not duplicate context hooks
                api('post', '/api/location/reload')
                api('get', '/api/plugin')
                local_requests.clear()
                api('post', f'/api/session/{sess_a}/prompt', {'text': 'Which package manager?'})
                api('post', f'/api/experimental/session/{sess_a}/wait', {})
                assert len(local_requests) == 1
                assert local_requests[0]['ref_count'] == 1
                assert 'manager: pnpm' in local_requests[0]['raw']
                print('PASS: location reload preserves single context injection')

                # Verify secret canary never persisted
                for file in [log_path, *db_path.parent.glob('novera.db*')]:
                    assert b'CANARY_LIVE_SECRET' not in file.read_bytes()
                print('PASS: zero secret canary leaks')
            finally:
                server.terminate()
                try:
                    server.wait(5)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait()
                local_srv.shutdown()
                remote_srv.shutdown()


if __name__ == '__main__':
    main()
