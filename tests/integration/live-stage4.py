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
                    'id': 'chatcmpl-stage4',
                    'object': 'chat.completion.chunk',
                    'created': 1,
                    'model': body.get('model'),
                    'choices': [{'index': 0, 'delta': d, 'finish_reason': f}],
                }
                self.wfile.write(('data: ' + json.dumps(chunk) + '\n\n').encode())
            self.wfile.write(b'data: [DONE]\n\n')

    return ModelHandler


def ipc_preview(runtime_dir: Path, pid: int, project_dir: Path, action: dict):
    dir_hash = hashlib.sha256(str(project_dir.resolve()).encode('utf-8')).hexdigest()[:16]
    desc = json.loads((runtime_dir / f'{pid}-{dir_hash}.json').read_text(encoding='utf-8'))
    sock_file = runtime_dir / desc['socket']

    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.connect(str(sock_file))
        req = {'id': 'py-prev', 'token': desc['token'], 'op': 'preview', 'payload': action}
        sock.sendall((json.dumps(req) + '\n').encode('utf-8'))
        buf = b''
        while b'\n' not in buf:
            chunk = sock.recv(65536)
            if not chunk:
                raise RuntimeError('IPC socket closed')
            buf += chunk
        return json.loads(buf.split(b'\n', 1)[0].decode('utf-8'))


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

        # Install a manual skill outside Novera's control
        manual_dir = home / '.config/opencode/skills/manual-lint'
        manual_dir.mkdir(parents=True, exist_ok=True)
        manual_file = manual_dir / 'SKILL.md'
        manual_orig = (
            '---\n'
            'name: manual-lint\n'
            'description: Lint project source files cleanly before committing.\n'
            '---\n\n'
            '# Manual Lint\n'
            'Run eslint cleanly across TypeScript files.\n'
        )
        manual_file.write_text(manual_orig, encoding='utf-8')
        manual_orig_bytes = manual_file.read_bytes()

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

                # 1. Manual skill discovered & untouched; duplicate and unsafe drafts rejected
                skills_list = api('get', f'/api/skill?location[directory]={proj}')['data']
                assert any(s['id'] == 'manual-lint' for s in skills_list), skills_list

                dup_res = ipc_preview(runtime_dir, server.pid, proj, {
                    'type': 'skill.save',
                    'scopeKind': 'project',
                    'skillId': 'novera-lint-clone',
                    'name': 'manual-lint',
                    'description': 'Lint project source files cleanly before committing.',
                    'trigger': 'When linting TypeScript files.',
                    'prerequisites': 'ESLint installed.',
                    'workflow': 'Run eslint cleanly across TypeScript files.',
                    'exceptions': 'None.',
                    'verification': 'Confirm eslint exits 0.',
                    'positiveExamples': ['lint ts files -> eslint passes'],
                    'negativeExamples': ['rust repo -> skip eslint'],
                })
                assert dup_res['ok'] is False and dup_res['code'] == 'rejected', dup_res

                secret_res = ipc_preview(runtime_dir, server.pid, proj, {
                    'type': 'skill.save',
                    'scopeKind': 'project',
                    'skillId': 'novera-secret-bad',
                    'name': 'Bad Skill',
                    'description': 'Bad skill with secret.',
                    'trigger': 'Always.',
                    'prerequisites': 'None.',
                    'workflow': 'API_KEY=CANARY_SKILL_SECRET pytest',
                    'exceptions': 'None.',
                    'verification': 'Exit 0.',
                    'positiveExamples': ['a -> b'],
                    'negativeExamples': ['c -> d'],
                })
                assert secret_res['ok'] is False and secret_res['code'] == 'rejected', secret_res
                assert manual_file.read_bytes() == manual_orig_bytes
                print('PASS: manual skill untouched and duplicate/unsafe drafts rejected')

                # 2. Default semi-automatic preview, explicit automatic publish, duplicate learned rejection, semi-automatic staging, and promotion
                base_draft = {
                    'type': 'skill.save',
                    'scopeKind': 'project',
                    'skillId': 'novera-pytest-recovery',
                    'name': 'Pytest Recovery Workflow',
                    'description': 'Recover failing vitest runs by switching to pytest.',
                    'trigger': 'When vitest fails on a Python-backed repository.',
                    'prerequisites': 'Pytest is available in the project environment.',
                    'workflow': '1. Confirm vitest failed. 2. Run pytest v1 cleanly.',
                    'exceptions': 'Do not switch if user pinned vitest.',
                    'verification': 'Verify pytest exits 0.',
                    'positiveExamples': ['vitest missing -> run pytest'],
                    'negativeExamples': ['vitest config task -> keep vitest'],
                    'evidenceRefs': ['obs-stage4-1'],
                }
                default_preview = ipc_preview(runtime_dir, server.pid, proj, base_draft)
                assert default_preview['ok'] is True, default_preview
                assert default_preview['data']['summary'].startswith('Stage learned skill draft'), default_preview

                ipc_commit(runtime_dir, server.pid, proj, {
                    'type': 'skill.settings',
                    'scopeKind': 'project',
                    'evolutionMode': 'automatic',
                })
                ipc_commit(runtime_dir, server.pid, proj, base_draft)

                skills_after_v1 = api('get', f'/api/skill?location[directory]={proj}')['data']
                learned_v1 = next((s for s in skills_after_v1 if s['id'] == 'novera-pytest-recovery'), None)
                assert learned_v1 is not None and 'Run pytest v1 cleanly.' in learned_v1['content'], learned_v1

                with closing(sqlite3.connect(db_path)) as conn:
                    scope_id = conn.execute('SELECT id FROM projects WHERE directory=?', (str(proj.resolve()),)).fetchone()[0]
                pub_file = home / f'.local/share/novera/skills/learned/{scope_id}/novera-pytest-recovery/SKILL.md'
                assert pub_file.exists() and (pub_file.stat().st_mode & 0o777) == 0o600

                dup_learned = ipc_preview(runtime_dir, server.pid, proj, {
                    **base_draft,
                    'skillId': 'novera-pytest-copy',
                })
                assert dup_learned['ok'] is False and dup_learned['code'] == 'rejected', dup_learned

                # Switch to semi-automatic -> v2 stays staged, live still serves v1 until promoted
                ipc_commit(runtime_dir, server.pid, proj, {
                    'type': 'skill.settings',
                    'scopeKind': 'project',
                    'evolutionMode': 'semi-automatic',
                })
                ipc_commit(runtime_dir, server.pid, proj, {
                    **base_draft,
                    'workflow': '1. Confirm vitest failed. 2. Run pytest v2 with verbose flag.',
                    'diffSummary': 'Updated to v2',
                })
                staged_v2 = home / f'.local/share/novera/skills/staging/{scope_id}/novera-pytest-recovery-v2.md'
                assert staged_v2.exists()
                skills_during_draft = api('get', f'/api/skill?location[directory]={proj}')['data']
                assert 'Run pytest v1 cleanly.' in next(s for s in skills_during_draft if s['id'] == 'novera-pytest-recovery')['content']

                ipc_commit(runtime_dir, server.pid, proj, {
                    'type': 'skill.promote',
                    'scopeKind': 'project',
                    'skillId': 'novera-pytest-recovery',
                    'version': 2,
                })
                skills_after_v2 = api('get', f'/api/skill?location[directory]={proj}')['data']
                assert 'Run pytest v2 with verbose flag.' in next(s for s in skills_after_v2 if s['id'] == 'novera-pytest-recovery')['content']
                print('PASS: automatic publication, duplicate rejection, semi-automatic staging, and promotion')

                # 3. Regression -> rollback to v1 -> regress v1 -> disable & remove from discovery
                ipc_commit(runtime_dir, server.pid, proj, {
                    'type': 'skill.evaluate',
                    'scopeKind': 'project',
                    'skillId': 'novera-pytest-recovery',
                    'version': 2,
                    'source': 'eval-v2-fail',
                    'outcome': 'regressed',
                    'note': 'v2 failed verification',
                })
                skills_rolled = api('get', f'/api/skill?location[directory]={proj}')['data']
                assert 'Run pytest v1 cleanly.' in next(s for s in skills_rolled if s['id'] == 'novera-pytest-recovery')['content']

                ipc_commit(runtime_dir, server.pid, proj, {
                    'type': 'skill.evaluate',
                    'scopeKind': 'project',
                    'skillId': 'novera-pytest-recovery',
                    'version': 1,
                    'source': 'eval-v1-fail',
                    'outcome': 'regressed',
                    'note': 'v1 also regressed',
                })
                skills_disabled = api('get', f'/api/skill?location[directory]={proj}')['data']
                assert not any(s['id'] == 'novera-pytest-recovery' for s in skills_disabled)
                assert not pub_file.exists()
                print('PASS: regression rollback to v1 and disable when no good version remains')

                # 4. Companion guidance lifecycle (surface -> manual edit -> needs_revalidation -> revalidate -> delete -> suspended)
                ipc_commit(runtime_dir, server.pid, proj, {
                    'type': 'skill.companion.save',
                    'scopeKind': 'project',
                    'targetSkillId': 'manual-lint',
                    'guidance': 'Run eslint with --max-warnings=0 in this workspace.',
                    'triggerTerms': ['lint', 'eslint'],
                })
                sess = api('post', '/api/session', {
                    'title': 'stage4-comp',
                    'location': {'directory': str(proj)},
                    'model': {'providerID': 'localmock', 'id': 'one'},
                })['data']['id']

                local_requests.clear()
                api('post', f'/api/session/{sess}/prompt', {'text': 'Please run lint checks'})
                api('post', f'/api/experimental/session/{sess}/wait', {})
                assert any('[skill-companion/manual-lint]' in r['raw'] for r in local_requests)
                assert manual_file.read_bytes() == manual_orig_bytes

                # Update manual skill on disk and reload -> needs_revalidation, stops surfacing
                manual_file.write_text(manual_orig + '\nUpdated v2 rule.\n', encoding='utf-8')
                api('post', f'/api/location/reload?location[directory]={proj}')
                api('get', f'/api/skill?location[directory]={proj}')
                local_requests.clear()
                api('post', f'/api/session/{sess}/prompt', {'text': 'Please run lint checks again'})
                api('post', f'/api/experimental/session/{sess}/wait', {})
                assert all('[skill-companion/manual-lint]' not in r['raw'] for r in local_requests)
                with closing(sqlite3.connect(db_path)) as conn:
                    assert conn.execute(
                        "SELECT status FROM skill_companions WHERE target_skill_id='manual-lint'",
                    ).fetchone()[0] == 'needs_revalidation'

                # Revalidate -> active and surfaces again
                ipc_commit(runtime_dir, server.pid, proj, {
                    'type': 'skill.companion.revalidate',
                    'scopeKind': 'project',
                    'targetSkillId': 'manual-lint',
                })
                local_requests.clear()
                api('post', f'/api/session/{sess}/prompt', {'text': 'Run lint checks now'})
                api('post', f'/api/experimental/session/{sess}/wait', {})
                assert any('[skill-companion/manual-lint]' in r['raw'] for r in local_requests)

                # Delete manual skill -> suspended and stops surfacing
                manual_file.unlink()
                api('post', f'/api/location/reload?location[directory]={proj}')
                api('get', f'/api/skill?location[directory]={proj}')
                local_requests.clear()
                api('post', f'/api/session/{sess}/prompt', {'text': 'Run lint checks final'})
                api('post', f'/api/experimental/session/{sess}/wait', {})
                assert all('[skill-companion/manual-lint]' not in r['raw'] for r in local_requests)
                with closing(sqlite3.connect(db_path)) as conn:
                    assert conn.execute(
                        "SELECT status FROM skill_companions WHERE target_skill_id='manual-lint'",
                    ).fetchone()[0] == 'suspended'
                print('PASS: companion guidance surface, revalidation, and missing-skill suspension')

                for file in [log_path, *db_path.parent.glob('novera.db*')]:
                    assert b'CANARY_SKILL_SECRET' not in file.read_bytes()
                print('PASS: zero secret canary leaks')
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
