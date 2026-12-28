import hashlib
import json
import os
import re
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


def make_model_handler(requests_log, actions, interrupt_event: threading.Event):
    class ModelHandler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            raw = json.dumps(body)
            ref_match = re.search(r'<novera-reference untrusted=[\s\S]*?</novera-reference>', raw)
            requests_log.append({
                'model': body.get('model'),
                'raw': raw,
                'ref_count': raw.count('<novera-reference untrusted='),
                'ref_len': len(ref_match.group(0)) if ref_match else 0,
            })

            action = actions.pop(0) if actions else 'ok'
            if action == 'fail_500':
                self.send_response(500)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(b'{"error":{"message":"Compaction failed"}}')
                return

            if action == 'hang_interrupt':
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream')
                self.end_headers()
                chunk = {
                    'id': 'chatcmpl-int',
                    'object': 'chat.completion.chunk',
                    'created': 1,
                    'model': body.get('model'),
                    'choices': [{'index': 0, 'delta': {'role': 'assistant', 'content': 'Working...'}, 'finish_reason': None}],
                }
                self.wfile.write(('data: ' + json.dumps(chunk) + '\n\n').encode())
                self.wfile.flush()
                interrupt_event.wait(timeout=10.0)
                return

            content = (
                '## Objective\n- Implement auth refactor halfway done.\n\n'
                '## Requirements\n- Keep tests passing.\n\n'
                '## Decisions\n- (none)\n\n'
                '## Work State\n### Completed\n- (none)\n\n'
                '### Active\n- Auth refactor halfway done.\n\n'
                '### Blocked\n- (none)\n\n'
                '## Next Move\n1. Finish remaining auth refactor steps.\n\n'
                '## Relevant Files\n- `README.md`: project root reference\n\n'
                '## Important Context\n- (none)'
                if action == 'compact_ok'
                else 'fixture ok'
            )
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            for d, f in [({'role': 'assistant', 'content': content}, None), ({}, 'stop')]:
                chunk = {
                    'id': 'chatcmpl-stage2',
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
    local_actions = []
    remote_requests = []
    remote_actions = []
    interrupt_event = threading.Event()

    with (
        tempfile.TemporaryDirectory(prefix='novera-', dir=os.environ.get('NOVERA_TMPDIR') or None) as tmp,
        ThreadingHTTPServer(('127.0.0.1', 0), make_model_handler(local_requests, local_actions, interrupt_event)) as local_srv,
        ThreadingHTTPServer(('127.0.0.2', 0), make_model_handler(remote_requests, remote_actions, interrupt_event)) as remote_srv,
    ):
        home = Path(tmp)
        proj_a = home / 'proj_a'
        proj_a_wt2 = home / 'proj_a_wt2'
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
            GIT_AUTHOR_NAME='Novera Test',
            GIT_AUTHOR_EMAIL='test@example.com',
            GIT_COMMITTER_NAME='Novera Test',
            GIT_COMMITTER_EMAIL='test@example.com',
        )

        subprocess.run(['git', 'init', '-q', proj_a], env=env, check=True)
        (proj_a / 'README.md').write_text('stage2\n')
        subprocess.run(['git', 'add', 'README.md'], cwd=proj_a, env=env, check=True)
        subprocess.run(['git', 'commit', '-q', '-m', 'init'], cwd=proj_a, env=env, check=True)
        subprocess.run(['git', 'worktree', 'add', '-q', '-b', 'wt2', str(proj_a_wt2)], cwd=proj_a, env=env, check=True)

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
            'model': 'localmock/large',
            'providers': {
                'localmock': {
                    'package': '@opencode/ai/providers/openai-compatible',
                    'env': ['FIXTURE_KEY'],
                    'settings': {'baseURL': f'http://127.0.0.1:{local_srv.server_port}/v1'},
                    'models': {
                        'large': {'limit': {'context': 128000, 'output': 8192}},
                        'small': {'limit': {'context': 12000, 'output': 1024}},
                    },
                },
                'remotemock': {
                    'package': '@opencode/ai/providers/openai-compatible',
                    'env': ['FIXTURE_KEY'],
                    'settings': {'baseURL': f'http://127.0.0.2:{remote_srv.server_port}/v1'},
                    'models': {'one': {'limit': {'context': 32000, 'output': 4096}}},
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
                p1 = api('get', f'/api/plugin?location[directory]={proj_a}', cwd=proj_a)
                p2 = api('get', f'/api/plugin?location[directory]={proj_a_wt2}', cwd=proj_a_wt2)
                for attempt in range(10):
                    try:
                        d2 = api('post', f'/api/rpc/novera/doctorSummary?location[directory]={proj_a_wt2}', {'input': {}}, cwd=proj_a_wt2)
                        break
                    except subprocess.CalledProcessError:
                        if attempt == 9:
                            raise
                        time.sleep(0.2)

                db_path = home / '.local/share/novera/novera.db'
                runtime_dir = home / 'novera'

                # Verify two git worktrees resolve to two separate project scope UUIDs
                with closing(sqlite3.connect(db_path)) as conn:
                    rows = conn.execute('SELECT id, canonical_root, directory FROM projects').fetchall()
                    assert len(rows) == 2, rows
                    assert rows[0][0] != rows[1][0]
                    assert rows[0][1] == rows[1][1]
                print('PASS: separate git worktrees get distinct project scopes')

                # 1. Compaction preserves native summary & failed compaction preserves prior checkpoint
                sess_a = api('post', '/api/session', {
                    'title': 'stage2-compact',
                    'location': {'directory': str(proj_a)},
                    'model': {'providerID': 'localmock', 'id': 'large'},
                })['data']['id']
                api('post', f'/api/session/{sess_a}/prompt', {'text': 'Implement auth refactor'})
                api('post', f'/api/experimental/session/{sess_a}/wait', {})

                local_requests.clear()
                local_actions.append('compact_ok')
                api('post', f'/api/session/{sess_a}/compact', {})
                wait_until(lambda: len(local_requests) >= 1)
                assert local_requests[0]['ref_count'] == 0

                def has_compacted_cp():
                    with closing(sqlite3.connect(db_path)) as conn:
                        row = conn.execute(
                            'SELECT status, revision, current_state FROM checkpoints WHERE session_id=?',
                            (sess_a,),
                        ).fetchone()
                        return row and row[0] == 'compacted' and row[1] == 1 and row[2] == 'Session compacted; verify state before continuing'
                wait_until(has_compacted_cp)
                ctx_msgs = json.dumps(api('get', f'/api/session/{sess_a}/context'))
                assert 'Implement auth refactor halfway done.' in ctx_msgs

                # Now fail compaction and confirm prior checkpoint revision=1 is preserved
                local_actions.append('fail_500')
                api('post', f'/api/session/{sess_a}/compact', {})
                time.sleep(0.5)
                with closing(sqlite3.connect(db_path)) as conn:
                    row = conn.execute(
                        'SELECT status, revision, current_state FROM checkpoints WHERE session_id=?',
                        (sess_a,),
                    ).fetchone()
                    assert row[0] == 'compacted' and row[1] == 1 and row[2] == 'Session compacted; verify state before continuing', row
                print('PASS: compaction preserves native summary and failed compaction preserves prior checkpoint')

                # 2. Execution interrupt writes interrupted checkpoint; resume in new session
                sess_int = api('post', '/api/session', {
                    'title': 'stage2-interrupt',
                    'location': {'directory': str(proj_a)},
                    'model': {'providerID': 'localmock', 'id': 'large'},
                })['data']['id']
                local_actions.append('hang_interrupt')
                api('post', f'/api/session/{sess_int}/prompt', {'text': 'Finish database migration checks'})
                wait_until(lambda: any('Finish database migration checks' in r['raw'] for r in local_requests))
                api('post', f'/api/session/{sess_int}/interrupt', {})
                interrupt_event.set()
                api('post', f'/api/experimental/session/{sess_int}/wait', {})

                def get_int_cp():
                    with closing(sqlite3.connect(db_path)) as conn:
                        row = conn.execute(
                            'SELECT id, status, blockers FROM checkpoints WHERE session_id=?',
                            (sess_int,),
                        ).fetchone()
                        return row if row and row[1] == 'interrupted' and 'Interrupted:' in row[2] else None
                int_cp = wait_until(get_int_cp)
                int_cp_id = int_cp[0]

                ipc_commit(runtime_dir, server.pid, proj_a, {
                    'type': 'checkpoint.resume',
                    'scopeKind': 'project',
                    'checkpointId': int_cp_id,
                })

                # New session in proj_a receives resumed checkpoint; proj_a_wt2 stays isolated
                sess_new = api('post', '/api/session', {
                    'title': 'stage2-resume',
                    'location': {'directory': str(proj_a)},
                    'model': {'providerID': 'localmock', 'id': 'large'},
                })['data']['id']
                local_requests.clear()
                api('post', f'/api/session/{sess_new}/prompt', {'text': 'Continue our work'})
                api('post', f'/api/experimental/session/{sess_new}/wait', {})
                assert len(local_requests) >= 1, (len(local_requests), [r['model'] for r in local_requests], [r['ref_count'] for r in local_requests])
                assert all(r['ref_count'] == 1 for r in local_requests)
                assert any('[handoff/interrupted' in r['raw'] for r in local_requests)
                assert '<novera-reference' not in json.dumps(api('get', f'/api/session/{sess_new}/context'))

                sess_wt2 = api('post', '/api/session', {
                    'title': 'stage2-wt2',
                    'location': {'directory': str(proj_a_wt2)},
                    'model': {'providerID': 'localmock', 'id': 'large'},
                }, cwd=proj_a_wt2)['data']['id']
                local_requests.clear()
                api('post', f'/api/session/{sess_wt2}/prompt', {'text': 'Continue our work'}, cwd=proj_a_wt2)
                api('post', f'/api/experimental/session/{sess_wt2}/wait', {}, cwd=proj_a_wt2)
                assert len(local_requests) >= 1, (len(local_requests), [r['model'] for r in local_requests], [r['ref_count'] for r in local_requests])
                assert all(r['ref_count'] == 0 for r in local_requests)
                print('PASS: interrupted checkpoint capture, resume injection, and worktree isolation')

                # 3. Model switch recomputes budget & remote model remains default-deny
                for idx in range(8):
                    ipc_commit(runtime_dir, server.pid, proj_a, {
                        'type': 'remember',
                        'scopeKind': 'project',
                        'kind': 'decision',
                        'body': f'Architecture continuity decision {idx}: keep storage migrations strictly monotonic and checksummed.',
                    })

                local_requests.clear()
                api('post', f'/api/session/{sess_new}/prompt', {'text': 'Review architecture continuity decision'})
                api('post', f'/api/experimental/session/{sess_new}/wait', {})
                len_large = max(r['ref_len'] for r in local_requests)

                api('post', f'/api/session/{sess_new}/model', {'model': {'providerID': 'localmock', 'id': 'small'}})
                local_requests.clear()
                api('post', f'/api/session/{sess_new}/prompt', {'text': 'Review architecture continuity decision'})
                api('post', f'/api/experimental/session/{sess_new}/wait', {})
                len_small = max(r['ref_len'] for r in local_requests)
                assert 0 < len_small < len_large, (len_small, len_large)

                api('post', f'/api/session/{sess_new}/model', {'model': {'providerID': 'remotemock', 'id': 'one'}})
                remote_requests.clear()
                api('post', f'/api/session/{sess_new}/prompt', {'text': 'Review architecture continuity decision'})
                api('post', f'/api/experimental/session/{sess_new}/wait', {})
                assert remote_requests[0]['ref_count'] == 0

                grant_res = ipc_commit(runtime_dir, server.pid, proj_a, {
                    'type': 'grant.create',
                    'scopeKind': 'project',
                    'purpose': 'chat',
                    'destination': 'remotemock/one',
                    'dataClasses': ['project-fact'],
                    'historical': False,
                })
                remote_requests.clear()
                api('post', f'/api/session/{sess_new}/prompt', {'text': 'Review architecture continuity decision'})
                api('post', f'/api/experimental/session/{sess_new}/wait', {})
                assert remote_requests[0]['ref_count'] == 1
                assert '[handoff/interrupted' in remote_requests[0]['raw']

                ipc_commit(runtime_dir, server.pid, proj_a, {
                    'type': 'grant.revoke',
                    'scopeKind': 'project',
                    'grantId': grant_res['grant']['id'],
                })
                remote_requests.clear()
                api('post', f'/api/session/{sess_new}/prompt', {'text': 'Review architecture continuity decision'})
                api('post', f'/api/experimental/session/{sess_new}/wait', {})
                assert remote_requests[0]['ref_count'] == 0
                print('PASS: model-switch budget recomputation and remote grant/revoke gating')

                # 4. Bounded 30d historical import on proj_a_wt2: no double counting, fork dedup, exclusion, pause/resume
                api('post', f'/api/session/{sess_wt2}/shell', {'command': 'API_KEY=CANARY_STAGE2_SECRET pnpm vitest'}, cwd=proj_a_wt2)
                api('post', f'/api/session/{sess_wt2}/shell', {'command': 'jest; exit 1'}, cwd=proj_a_wt2)
                wait_until(lambda: sqlite3.connect(db_path).execute(
                    "SELECT count(*) FROM memories WHERE active=1 AND body IN ('manager: pnpm', 'runner: vitest')",
                ).fetchone()[0] == 2)

                # Fork sess_wt2 to ensure fork deduplication
                api('post', f'/api/session/{sess_wt2}/fork', {}, cwd=proj_a_wt2)

                # Live capture already observed pnpm+vitest; bootstrap must NOT double count
                ipc_commit(runtime_dir, server.pid, proj_a_wt2, {
                    'type': 'bootstrap.start',
                    'scopeKind': 'project',
                    'mode': 'recent',
                })
                step1 = ipc_call(runtime_dir, server.pid, proj_a_wt2, 'bootstrap.step', {
                    'scopeKind': 'project',
                    'maxSessions': 10,
                })
                assert step1['importedInBatch'] == 0, step1
                assert step1['cursor']['skippedSessions'] >= 1, step1

                # Forget vitest (adds exclusion); remove manager row to simulate pre-existing history
                ipc_commit(runtime_dir, server.pid, proj_a_wt2, {
                    'type': 'forget',
                    'scopeKind': 'project',
                    'fact': 'runner',
                })
                wt2_scope = sqlite3.connect(db_path).execute(
                    'SELECT id FROM projects WHERE directory=?',
                    (str(proj_a_wt2.resolve()),),
                ).fetchone()[0]
                with closing(sqlite3.connect(db_path)) as conn:
                    conn.execute("DELETE FROM memories WHERE scope=? AND fact='manager'", (wt2_scope,))
                    conn.commit()
                ipc_commit(runtime_dir, server.pid, proj_a_wt2, {
                    'type': 'bootstrap.start',
                    'scopeKind': 'project',
                    'mode': 'recent',
                })
                ipc_commit(runtime_dir, server.pid, proj_a_wt2, {
                    'type': 'bootstrap.pause',
                    'scopeKind': 'project',
                })
                paused_step = ipc_call(runtime_dir, server.pid, proj_a_wt2, 'bootstrap.step', {
                    'scopeKind': 'project',
                    'maxSessions': 5,
                })
                assert paused_step['status'] == 'paused' and paused_step['processedInBatch'] == 0

                ipc_commit(runtime_dir, server.pid, proj_a_wt2, {
                    'type': 'bootstrap.resume',
                    'scopeKind': 'project',
                })
                for _ in range(5):
                    resumed_step = ipc_call(runtime_dir, server.pid, proj_a_wt2, 'bootstrap.step', {
                        'scopeKind': 'project',
                        'maxSessions': 10,
                    })
                    if resumed_step['status'] == 'completed':
                        break
                assert resumed_step['status'] == 'completed', resumed_step
                with closing(sqlite3.connect(db_path)) as conn:
                    bodies = {r[0] for r in conn.execute('SELECT body FROM memories WHERE scope=? AND active=1', (wt2_scope,)).fetchall()}
                    assert 'runner: vitest' not in bodies
                    assert 'runner: jest' not in bodies
                print('PASS: bounded 30d historical import, fork dedup, exclusion honor, and pause/resume')

                for file in [log_path, *db_path.parent.glob('novera.db*')]:
                    assert b'CANARY_STAGE2_SECRET' not in file.read_bytes()
                print('PASS: zero secret canary leaks')
            finally:
                interrupt_event.set()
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
