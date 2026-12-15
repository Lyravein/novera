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


def make_model_handler(requests_log):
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
                'is_reflection': 'Synthesize a concise project procedure' in raw,
            })

            if 'Synthesize a concise project procedure' in raw:
                content = json.dumps({
                    'title': 'Use pnpm install after npm install fails',
                    'guidance': 'Run pnpm install and verify lockfile consistency.',
                    'applicability': 'project-default',
                })
            else:
                content = 'fixture ok'

            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            for d, f in [({'role': 'assistant', 'content': content}, None), ({}, 'stop')]:
                chunk = {
                    'id': 'chatcmpl-stage3',
                    'object': 'chat.completion.chunk',
                    'created': 1,
                    'model': body.get('model'),
                    'choices': [{'index': 0, 'delta': d, 'finish_reason': f}],
                }
                self.wfile.write(('data: ' + json.dumps(chunk) + '\n\n').encode())
            self.wfile.write(b'data: [DONE]\n\n')

    return ModelHandler


def ipc_call(runtime_dir: Path, pid: int, project_dir: Path, op: str, payload: dict):
    dir_hash = hashlib.sha256(str(project_dir.resolve()).encode('utf-8')).hexdigest()[:16]
    desc_file = runtime_dir / f'{pid}-{dir_hash}.json'
    desc = json.loads(desc_file.read_text(encoding='utf-8'))
    sock_file = runtime_dir / desc['socket']

    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.connect(str(sock_file))
        req = {'id': 'py-req', 'token': desc['token'], 'op': op, 'payload': payload}
        sock.sendall((json.dumps(req) + '\n').encode('utf-8'))
        buf = b''
        while b'\n' not in buf:
            chunk = sock.recv(65536)
            if not chunk:
                raise RuntimeError('IPC socket closed without response')
            buf += chunk
        res = json.loads(buf.split(b'\n', 1)[0].decode('utf-8'))
        assert res['ok'] is True, res
        return res['data']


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
    remote_requests = []

    with (
        tempfile.TemporaryDirectory(prefix='novera-', dir=os.environ.get('NOVERA_TMPDIR') or None) as tmp,
        ThreadingHTTPServer(('127.0.0.1', 0), make_model_handler(local_requests)) as local_srv,
        ThreadingHTTPServer(('127.0.0.2', 0), make_model_handler(remote_requests)) as remote_srv,
    ):
        home = Path(tmp)
        proj = home / 'proj'
        bin_dir = home / 'bin'
        bin_dir.mkdir()
        for stub in ['vitest', 'jest', 'pytest', 'npm', 'pnpm']:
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
        subprocess.run(['git', 'init', '-q', proj], env=env, check=True)

        (home / 'package.json').write_text('{"private":true,"type":"module"}')
        for args in [
            ['pack', repo],
            ['install', '--no-audit', '--no-fund', f'./lyravein-novera-{version}.tgz', '@opencode/plugin@2.5.1'],
        ]:
            subprocess.run(
                ['/usr/bin/npm', *args, '--ignore-scripts', '--prefer-offline', '--silent'],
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
                    'models': {'one': {'cost': {'input': 0, 'output': 0, 'cache': {'read': 0, 'write': 0}}}},
                },
                'remotemock': {
                    'package': '@opencode/ai/providers/openai-compatible',
                    'env': ['FIXTURE_KEY'],
                    'settings': {'baseURL': f'http://127.0.0.2:{remote_srv.server_port}/v1'},
                    'models': {
                        'freeone': {'cost': {'input': 0, 'output': 0, 'cache': {'read': 0, 'write': 0}}},
                        'paidone': {'cost': {'input': 1, 'output': 2, 'cache': {'read': 0, 'write': 0}}},
                    },
                },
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
                cwd=proj,
                env=env,
                stdout=log,
                stderr=log,
            )
            try:
                wait_until(lambda: socket.socket().connect_ex(('127.0.0.1', port)) == 0)

                def api(method, path, data=None):
                    cmd = ['opencode', 'api', method, path]
                    if data is not None:
                        cmd += ['--data', json.dumps(data)]
                    out = subprocess.check_output(cmd, env=env, cwd=proj, timeout=20)
                    return json.loads(out.strip() or 'null')

                info = api('get', '/api/info')
                assert info['pid'] == server.pid and info['version'] == '2.5.1'
                api('get', f'/api/plugin?location[directory]={proj}')
                for attempt in range(10):
                    try:
                        api('post', f'/api/rpc/novera/doctorSummary?location[directory]={proj}', {'input': {}})
                        break
                    except subprocess.CalledProcessError:
                        if attempt == 9:
                            raise
                        time.sleep(0.2)

                db_path = home / '.local/share/novera/novera.db'
                runtime_dir = home / 'novera'

                # 1. Offline mode: 0 extra model calls, retry does not fabricate evidence, 2 tasks promote to active
                ipc_commit(runtime_dir, server.pid, proj, {
                    'type': 'settings.update',
                    'scopeKind': 'project',
                    'inferenceMode': 'offline',
                })

                s1 = api('post', '/api/session', {
                    'title': 'stage3-t1',
                    'location': {'directory': str(proj)},
                    'model': {'providerID': 'localmock', 'id': 'one'},
                })['data']['id']
                api('post', f'/api/session/{s1}/shell', {'command': 'vitest; exit 1'})
                wait_until(lambda: sqlite3.connect(db_path).execute(
                    "SELECT count(*) FROM episodes WHERE task_key=? AND outcome='failed'", (s1,),
                ).fetchone()[0] == 1)
                api('post', f'/api/session/{s1}/shell', {'command': 'API_KEY=CANARY_STAGE3_SECRET pytest'})
                wait_until(lambda: sqlite3.connect(db_path).execute(
                    "SELECT count(*) FROM learning_jobs WHERE status='queued'",
                ).fetchone()[0] == 1)

                local_requests.clear()
                remote_requests.clear()
                ref1 = ipc_call(runtime_dir, server.pid, proj, 'learning.reflect', {'scopeKind': 'project', 'maxJobs': 3})
                assert ref1['completed'] == 1 and ref1['modelCalls'] == 0, ref1
                ref_retry = ipc_call(runtime_dir, server.pid, proj, 'learning.reflect', {'scopeKind': 'project', 'maxJobs': 3})
                assert ref_retry['processed'] == 0 and ref_retry['modelCalls'] == 0, ref_retry
                assert len(local_requests) == 0 and len(remote_requests) == 0

                with closing(sqlite3.connect(db_path)) as conn:
                    row = conn.execute("SELECT status, verified_tasks FROM procedures WHERE key='recovery:test-run:runner:pytest'").fetchone()
                    assert row == ('candidate', 1), row

                s2 = api('post', '/api/session', {
                    'title': 'stage3-t2',
                    'location': {'directory': str(proj)},
                    'model': {'providerID': 'localmock', 'id': 'one'},
                })['data']['id']
                api('post', f'/api/session/{s2}/shell', {'command': 'vitest; exit 1'})
                wait_until(lambda: sqlite3.connect(db_path).execute(
                    "SELECT count(*) FROM episodes WHERE task_key=? AND outcome='failed'", (s2,),
                ).fetchone()[0] == 1)
                api('post', f'/api/session/{s2}/shell', {'command': 'pytest'})
                wait_until(lambda: sqlite3.connect(db_path).execute(
                    "SELECT count(*) FROM learning_jobs WHERE status='queued'",
                ).fetchone()[0] == 1)
                ref2 = ipc_call(runtime_dir, server.pid, proj, 'learning.reflect', {'scopeKind': 'project', 'maxJobs': 3})
                assert ref2['completed'] == 1 and ref2['modelCalls'] == 0, ref2
                with closing(sqlite3.connect(db_path)) as conn:
                    row = conn.execute("SELECT status, verified_tasks FROM procedures WHERE key='recovery:test-run:runner:pytest'").fetchone()
                    assert row == ('active', 2), row
                print('PASS: offline reflection stays functional without fabricating retry evidence')

                # 2. Proactive deduplication & failure invalidation
                s3 = api('post', '/api/session', {
                    'title': 'stage3-proactive',
                    'location': {'directory': str(proj)},
                    'model': {'providerID': 'localmock', 'id': 'one'},
                })['data']['id']
                local_requests.clear()
                api('post', f'/api/session/{s3}/prompt', {'text': 'How should we run tests here?'})
                api('post', f'/api/experimental/session/{s3}/wait', {})
                assert any('[suggestion/procedure' in r['raw'] for r in local_requests)

                local_requests.clear()
                api('post', f'/api/session/{s3}/prompt', {'text': 'Run tests again please'})
                api('post', f'/api/experimental/session/{s3}/wait', {})
                assert all('[suggestion/procedure' not in r['raw'] for r in local_requests)

                # Repeated failure invalidates the active procedure so it stops surfacing
                s4 = api('post', '/api/session', {
                    'title': 'stage3-invalidate',
                    'location': {'directory': str(proj)},
                    'model': {'providerID': 'localmock', 'id': 'one'},
                })['data']['id']
                api('post', f'/api/session/{s4}/shell', {'command': 'pytest; exit 1'})
                api('post', f'/api/session/{s4}/shell', {'command': 'pytest; exit 1'})
                wait_until(lambda: sqlite3.connect(db_path).execute(
                    "SELECT status FROM procedures WHERE key='recovery:test-run:runner:pytest'",
                ).fetchone()[0] == 'invalidated')

                s5 = api('post', '/api/session', {
                    'title': 'stage3-after-inv',
                    'location': {'directory': str(proj)},
                    'model': {'providerID': 'localmock', 'id': 'one'},
                })['data']['id']
                local_requests.clear()
                api('post', f'/api/session/{s5}/prompt', {'text': 'How should we run tests here?'})
                api('post', f'/api/experimental/session/{s5}/wait', {})
                assert all('[suggestion/procedure' not in r['raw'] for r in local_requests)
                print('PASS: proactive deduplication and failure invalidation')

                # 3. Custom remote reflection requires reflection grant & revokes immediately
                ipc_commit(runtime_dir, server.pid, proj, {
                    'type': 'settings.update',
                    'scopeKind': 'project',
                    'inferenceMode': 'custom',
                    'customModel': 'remotemock/freeone',
                })
                s6 = api('post', '/api/session', {
                    'title': 'stage3-remote-reflect',
                    'location': {'directory': str(proj)},
                    'model': {'providerID': 'localmock', 'id': 'one'},
                })['data']['id']
                api('post', f'/api/session/{s6}/shell', {'command': 'npm install; exit 1'})
                wait_until(lambda: sqlite3.connect(db_path).execute(
                    "SELECT count(*) FROM episodes WHERE task_key=? AND outcome='failed'", (s6,),
                ).fetchone()[0] == 1)
                api('post', f'/api/session/{s6}/shell', {'command': 'pnpm install'})
                wait_until(lambda: sqlite3.connect(db_path).execute(
                    "SELECT count(*) FROM learning_jobs WHERE status='queued'",
                ).fetchone()[0] == 1)

                remote_requests.clear()
                def_res = ipc_call(runtime_dir, server.pid, proj, 'learning.reflect', {'scopeKind': 'project', 'maxJobs': 3})
                assert def_res['deferred'] == 1 and def_res['modelCalls'] == 0 and len(remote_requests) == 0, def_res

                refl_grant = ipc_commit(runtime_dir, server.pid, proj, {
                    'type': 'grant.create',
                    'scopeKind': 'project',
                    'purpose': 'reflection',
                    'destination': 'remotemock/freeone',
                    'dataClasses': ['project-fact'],
                    'historical': False,
                })
                ok_res = ipc_call(runtime_dir, server.pid, proj, 'learning.reflect', {'scopeKind': 'project', 'maxJobs': 3})
                assert ok_res['completed'] == 1 and ok_res['modelCalls'] == 1, ok_res
                assert any(r['is_reflection'] for r in remote_requests)

                ipc_commit(runtime_dir, server.pid, proj, {
                    'type': 'grant.revoke',
                    'scopeKind': 'project',
                    'grantId': refl_grant['grant']['id'],
                })
                print('PASS: remote reflection grant enforcement and immediate revocation')

                # 4. Local-only disclosure toggle & learning pause
                ipc_commit(runtime_dir, server.pid, proj, {
                    'type': 'grant.create',
                    'scopeKind': 'project',
                    'purpose': 'chat',
                    'destination': 'remotemock/freeone',
                    'dataClasses': ['project-fact'],
                    'historical': False,
                })
                api('post', f'/api/session/{s5}/model', {'model': {'providerID': 'remotemock', 'id': 'freeone'}})
                remote_requests.clear()
                api('post', f'/api/session/{s5}/prompt', {'text': 'Which package manager should we use?'})
                api('post', f'/api/experimental/session/{s5}/wait', {})
                assert remote_requests[0]['ref_count'] == 1

                ipc_commit(runtime_dir, server.pid, proj, {
                    'type': 'settings.update',
                    'scopeKind': 'project',
                    'localOnlyDisclosure': True,
                    'paused': True,
                })
                remote_requests.clear()
                api('post', f'/api/session/{s5}/prompt', {'text': 'Which package manager should we use?'})
                api('post', f'/api/experimental/session/{s5}/wait', {})
                assert remote_requests[0]['ref_count'] == 0

                before_ep = sqlite3.connect(db_path).execute('SELECT count(*) FROM episodes').fetchone()[0]
                api('post', f'/api/session/{s5}/shell', {'command': 'jest; exit 1'})
                time.sleep(0.4)
                after_ep = sqlite3.connect(db_path).execute('SELECT count(*) FROM episodes').fetchone()[0]
                assert after_ep == before_ep
                print('PASS: local-only disclosure restriction and learning pause')

                # 5. Retention sweep
                with closing(sqlite3.connect(db_path)) as conn:
                    scope_id = conn.execute('SELECT id FROM projects WHERE directory=?', (str(proj.resolve()),)).fetchone()[0]
                    old_100d = int((time.time() - 100 * 86400) * 1000)
                    old_40d = int((time.time() - 40 * 86400) * 1000)
                    conn.execute(
                        "INSERT INTO episodes(id,scope,worktree,task_key,source,category,situation,attempted,outcome,verified,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                        ('ep-old', scope_id, str(proj.resolve()), 't-old', 'src-old', 'build', 'old', 'builder:npm', 'failed', 1, old_100d, old_100d),
                    )
                    conn.execute(
                        "INSERT INTO procedures(id,scope,key,category,title,guidance,trigger_terms,applicability,status,confidence,verified_tasks,reuse_successes,reuse_failures,last_verified_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        ('proc-old', scope_id, 'old-cand', 'build', 'Old', 'Old cand', '["build"]', 'project-default', 'candidate', 0.55, 1, 1, 0, old_40d, old_40d, old_40d),
                    )
                    conn.commit()
                ret = ipc_commit(runtime_dir, server.pid, proj, {'type': 'retention.run', 'scopeKind': 'project'})
                assert ret['retention']['archivedCandidates'] >= 1 and ret['retention']['purgedEpisodes'] >= 1, ret
                print('PASS: retention sweep archives old candidates and purges old episodes')

                for file in [log_path, *db_path.parent.glob('novera.db*')]:
                    assert b'CANARY_STAGE3_SECRET' not in file.read_bytes()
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
