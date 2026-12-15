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
            })

            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            for d, f in [({'role': 'assistant', 'content': 'fixture ok'}, None), ({}, 'stop')]:
                chunk = {
                    'id': 'chatcmpl-stage5',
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
    desc = json.loads((runtime_dir / f'{pid}-{dir_hash}.json').read_text(encoding='utf-8'))
    sock_file = runtime_dir / desc['socket']

    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.connect(str(sock_file))
        req = {'id': 'py-req', 'token': desc['token'], 'op': op, 'payload': payload}
        sock.sendall((json.dumps(req) + '\n').encode('utf-8'))
        buf = b''
        while b'\n' not in buf:
            chunk = sock.recv(65536)
            if not chunk:
                raise RuntimeError('IPC socket closed')
            buf += chunk
        res = json.loads(buf.split(b'\n', 1)[0].decode('utf-8'))
        assert res['ok'] is True, res
        return res['data']


def ipc_commit(runtime_dir: Path, pid: int, project_dir: Path, action: dict):
    dir_hash = hashlib.sha256(str(project_dir.resolve()).encode('utf-8')).hexdigest()[:16]
    desc = json.loads((runtime_dir / f'{pid}-{dir_hash}.json').read_text(encoding='utf-8'))
    sock_file = runtime_dir / desc['socket']

    def send_recv(sock, req_id: str, op: str, payload: dict):
        req = {'id': req_id, 'token': desc['token'], 'op': op, 'payload': payload}
        sock.sendall((json.dumps(req) + '\n').encode('utf-8'))
        buf = b''
        while b'\n' not in buf:
            chunk = sock.recv(65536)
            if not chunk:
                raise RuntimeError('IPC socket closed')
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

    with (
        tempfile.TemporaryDirectory(prefix='novera-', dir=os.environ.get('NOVERA_TMPDIR') or None) as tmp,
        ThreadingHTTPServer(('127.0.0.1', 0), make_model_handler(local_requests)) as local_srv,
    ):
        home = Path(tmp)
        proj = home / 'proj'
        env = dict(
            HOME=tmp,
            PATH='/usr/bin:/bin',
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
                    'models': {'one': {}},
                },
            },
        }))

        threading.Thread(target=local_srv.serve_forever, daemon=True).start()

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

                # 1. Multilingual Indonesian <-> English retrieval & zero irrelevant injections
                ipc_commit(runtime_dir, server.pid, proj, {
                    'type': 'remember',
                    'scopeKind': 'project',
                    'kind': 'decision',
                    'body': 'Use modular architecture with explicit storage boundaries',
                })
                ipc_commit(runtime_dir, server.pid, proj, {
                    'type': 'remember',
                    'scopeKind': 'project',
                    'kind': 'procedure',
                    'body': 'Run pytest for unit verification',
                })

                s1 = api('post', '/api/session', {
                    'title': 'stage5-multilingual',
                    'location': {'directory': str(proj)},
                    'model': {'providerID': 'localmock', 'id': 'one'},
                })['data']['id']

                local_requests.clear()
                api('post', f'/api/session/{s1}/prompt', {'text': 'Bagaimana arsitektur modular dan pengujian di sini?'})
                api('post', f'/api/experimental/session/{s1}/wait', {})
                assert len(local_requests) == 1
                assert 'Use modular architecture' in local_requests[0]['raw']
                assert 'Run pytest for unit verification' in local_requests[0]['raw']

                local_requests.clear()
                api('post', f'/api/session/{s1}/prompt', {'text': 'Write a haiku about yellow bananas'})
                api('post', f'/api/experimental/session/{s1}/wait', {})
                assert local_requests[0]['ref_count'] == 0
                print('PASS: multilingual Indonesian-English retrieval and zero irrelevant injections')

                # 2. Optional Graphify integration
                stats_before = ipc_call(runtime_dir, server.pid, proj, 'read.stats', {'scopeKind': 'project'})
                assert stats_before['graphify']['available'] is False

                graph_dir = proj / 'graphify-out'
                graph_dir.mkdir(parents=True, exist_ok=True)
                (graph_dir / 'graph.json').write_text(json.dumps({
                    'nodes': [
                        {'id': 'auth_router', 'label': 'AuthRouter', 'community': 'auth'},
                        {'id': 'token_verifier', 'label': 'TokenVerifier', 'community': 'auth'},
                        {'id': 'secret_node', 'label': 'API_KEY=CANARY_GRAPHIFY_SECRET', 'community': 'auth'},
                    ],
                    'links': [
                        {'source': 'auth_router', 'target': 'token_verifier'},
                        {'source': 'auth_router', 'target': 'secret_node'},
                    ],
                }), encoding='utf-8')

                local_requests.clear()
                api('post', f'/api/session/{s1}/prompt', {'text': 'How does AuthRouter interact with TokenVerifier?'})
                api('post', f'/api/experimental/session/{s1}/wait', {})
                assert '[graphify/module] AuthRouter' in local_requests[0]['raw']
                assert 'CANARY_GRAPHIFY_SECRET' not in local_requests[0]['raw']
                print('PASS: optional Graphify integration with secret filtering')

                # 3. 10,000-record warm FTS5 p95 latency benchmark & sanitized dashboard trends
                with closing(sqlite3.connect(db_path)) as conn:
                    scope_id = conn.execute('SELECT id FROM projects WHERE directory=?', (str(proj.resolve()),)).fetchone()[0]
                    now_ms = int(time.time() * 1000)
                    mem_rows = [
                        (scope_id, f'bench:{i}', 1, f'Synthetic benchmark record {i} for storage scaling', 1)
                        for i in range(10_000)
                    ]
                    meta_rows = [
                        (scope_id, f'bench:{i}', 'note', 'verified-project', now_ms, now_ms)
                        for i in range(10_000)
                    ]
                    conn.executemany(
                        'INSERT INTO memories(scope, fact, revision, body, active) VALUES(?,?,?,?,?)',
                        mem_rows,
                    )
                    conn.executemany(
                        'INSERT INTO memory_meta(scope, fact, kind, origin, created_at, updated_at) VALUES(?,?,?,?,?,?)',
                        meta_rows,
                    )
                    conn.commit()

                for i in range(10):
                    api('post', f'/api/session/{s1}/prompt', {'text': f'Check modular architecture benchmark {i}'})
                    api('post', f'/api/experimental/session/{s1}/wait', {})

                stats_after = ipc_call(runtime_dir, server.pid, proj, 'read.stats', {'scopeKind': 'project'})
                ret = stats_after['retrieval']
                assert ret['sampleCount'] >= 10, ret
                assert ret['p95LatencyMs'] < 50, ret
                assert len(ret['dailyTrends']) >= 1, ret
                assert ret['unknownOutcomes'] == ret['injectedCount'], ret
                assert stats_after['platform']['currentTarget'] == 'linux-x64'
                assert stats_after['platform']['supportLevel'] == 'verified'
                assert stats_after['graphify']['available'] is True
                report_text = stats_after['reportText']
                assert 'Use modular architecture' not in report_text
                assert 'CANARY_GRAPHIFY_SECRET' not in report_text
                assert str(tmp) not in report_text
                print(f"PASS: 10,000-record warm FTS5 p95={ret['p95LatencyMs']}ms (<50ms) and sanitized stats/report")
            finally:
                server.terminate()
                try:
                    server.wait(5)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait()
                local_srv.shutdown()


if __name__ == '__main__':
    main()
