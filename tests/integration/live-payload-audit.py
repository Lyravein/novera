import argparse
import json
import os
import re
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from contextlib import closing
from pathlib import Path

repo = Path(__file__).resolve().parents[2]
version = json.loads((repo / 'package.json').read_text())['version']


OBSERVER_PLUGIN_JS = r"""import { appendFileSync } from 'node:fs'
import { Plugin } from '@opencode/plugin'

function sanitizeType(val) {
  if (val === null) return 'null'
  if (Array.isArray(val)) return 'array'
  return typeof val
}

function shapeOf(obj) {
  if (!obj || typeof obj !== 'object') return sanitizeType(obj)
  const out = {}
  for (const [k, v] of Object.entries(obj)) {
    out[k] = sanitizeType(v)
  }
  return out
}

let instanceCounter = 0

export default Plugin.define({
  id: 'novera-payload-observer',
  async setup(ctx) {
    const auditLog = process.env.NOVERA_AUDIT_LOG
    const instanceId = ++instanceCounter
    const emit = (record) => {
      if (!auditLog) return
      appendFileSync(auditLog, JSON.stringify({ ts: Date.now(), instanceId, ...record }) + '\n', 'utf8')
    }

    emit({
      kind: 'plugin.setup',
      directory: ctx.location?.directory ?? null,
      contextKeys: Object.keys(ctx).sort(),
    })

    // Probe ctx.vcs branch and status availability
    try {
      const vcsKeys = ctx.vcs ? Object.keys(ctx.vcs).sort() : []
      let vcsGet = null
      let vcsGetErr = null
      try {
        const res = await ctx.vcs.get({ location: { directory: ctx.location.directory } })
        vcsGet = {
          topKeys: res && typeof res === 'object' ? Object.keys(res).sort() : [],
          dataShape: res?.data ? shapeOf(res.data) : null,
          branchShape: res?.data?.branch ? shapeOf(res.data.branch) : null,
          branchCurrentPresent: typeof res?.data?.branch?.current === 'string',
          branchDefaultPresent: typeof res?.data?.branch?.default === 'string',
        }
      } catch (err) {
        vcsGetErr = err instanceof Error ? err.name : 'unknown'
      }

      let vcsBranchList = null
      let vcsBranchListErr = null
      try {
        const res = await ctx.vcs.branch.list({ location: { directory: ctx.location.directory } })
        vcsBranchList = {
          topKeys: res && typeof res === 'object' ? Object.keys(res).sort() : [],
          count: Array.isArray(res?.data) ? res.data.length : null,
          itemType: Array.isArray(res?.data) && res.data.length > 0 ? sanitizeType(res.data[0]) : null,
        }
      } catch (err) {
        vcsBranchListErr = err instanceof Error ? err.name : 'unknown'
      }

      let vcsStatus = null
      let vcsStatusErr = null
      try {
        const res = await ctx.vcs.status({ location: { directory: ctx.location.directory } })
        const items = Array.isArray(res?.data) ? res.data : []
        vcsStatus = {
          topKeys: res && typeof res === 'object' ? Object.keys(res).sort() : [],
          count: items.length,
          firstItemShape: items.length > 0 ? shapeOf(items[0]) : null,
        }
      } catch (err) {
        vcsStatusErr = err instanceof Error ? err.name : 'unknown'
      }

      emit({ kind: 'ctx.vcs', vcsKeys, vcsGet, vcsGetErr, vcsBranchList, vcsBranchListErr, vcsStatus, vcsStatusErr })
    } catch (err) {
      emit({ kind: 'ctx.vcs.error', errorName: err instanceof Error ? err.name : 'unknown' })
    }

    const promptReg = await ctx.session.hook('prompt', async (event) => {
      const promptParts = Array.isArray(event.prompt)
        ? event.prompt.map((p) => (p && typeof p === 'object' ? { keys: Object.keys(p).sort(), type: p.type ?? null } : sanitizeType(p)))
        : shapeOf(event.prompt)
      emit({
        kind: 'hook.prompt',
        keys: Object.keys(event).sort(),
        sessionID: event.sessionID,
        sessionIDType: typeof event.sessionID,
        messageID: event.messageID,
        messageIDType: typeof event.messageID,
        deliveryType: typeof event.delivery,
        deliveryShape: shapeOf(event.delivery),
        deliveryValue: event.delivery,
        promptType: sanitizeType(event.prompt),
        promptParts,
        hasMetadata: event.metadata !== undefined,
      })
    })

    const contextReg = await ctx.session.hook('context', async (event) => {
      const messages = Array.isArray(event.messages) ? event.messages : []
      const messageSummary = messages.map((m) => ({
        role: m?.role ?? null,
        keys: m && typeof m === 'object' ? Object.keys(m).sort() : [],
        hasId: 'id' in (m ?? {}),
        metadataKeys: m?.metadata && typeof m.metadata === 'object' ? Object.keys(m.metadata).sort() : [],
        contentPartTypes: Array.isArray(m?.content)
          ? m.content.map((p) => (p && typeof p === 'object' ? p.type ?? null : sanitizeType(p)))
          : [],
      }))
      const system = Array.isArray(event.system) ? event.system : []
      const systemParts = system.map((s) => ({
        keys: s && typeof s === 'object' ? Object.keys(s).sort() : [],
        type: s?.type ?? null,
        hasCache: s?.cache !== undefined,
        cacheShape: s?.cache !== undefined ? shapeOf(s.cache) : null,
        cacheValue: s?.cache ?? null,
        hasMetadata: s?.metadata !== undefined,
        metadataKeys: s?.metadata && typeof s.metadata === 'object' ? Object.keys(s.metadata).sort() : [],
      }))
      emit({
        kind: 'hook.context',
        keys: Object.keys(event).sort(),
        sessionID: event.sessionID,
        agentType: typeof event.agent,
        modelShape: shapeOf(event.model),
        modelValue: event.model,
        messageCount: messages.length,
        messageRoles: messages.map((m) => m?.role ?? null),
        trailingRole: messages.length > 0 ? (messages[messages.length - 1]?.role ?? null) : null,
        messageSummary,
        systemCount: system.length,
        systemParts,
        toolCount: event.tools && typeof event.tools === 'object' ? Object.keys(event.tools).length : 0,
      })
    })

    const idleReg = await ctx.session.hook('experimental.idle', async (event) => {
      const bg = Array.isArray(event.background) ? event.background : []
      emit({
        kind: 'hook.experimental.idle',
        keys: Object.keys(event).sort(),
        sessionID: event.sessionID,
        sessionIDType: typeof event.sessionID,
        backgroundIsArray: Array.isArray(event.background),
        backgroundCount: bg.length,
        backgroundKinds: bg.map((b) => b?.kind ?? null),
      })
    })

    const toolAfterReg = await ctx.tool.hook('execute.after', async (event) => {
      emit({
        kind: 'hook.tool.execute.after',
        keys: Object.keys(event).sort(),
        sessionID: event.sessionID,
        messageID: event.messageID,
        callID: event.id,
        tool: event.tool,
        codemode: event.codemode,
        status: event.status,
        inputShape: shapeOf(event.input),
        resultShape: event.status === 'completed' ? shapeOf(event.result) : null,
        errorShape: event.status === 'error' ? shapeOf(event.error) : null,
      })
    })

    const ac = new AbortController()
    let streamClosed = false
    if (ctx.event?.subscribe) {
      ;(async () => {
        try {
          for await (const ev of ctx.event.subscribe({
            types: [
              'session.shell.ended',
              'session.deleted',
              'session.revert.staged',
              'session.revert.committed',
            ],
            signal: ac.signal,
          })) {
            const base = {
              kind: `event.${ev.type}`,
              topKeys: Object.keys(ev).sort(),
              dataKeys: ev.data && typeof ev.data === 'object' ? Object.keys(ev.data).sort() : [],
              hasLocation: ev.location !== undefined,
              locationShape: ev.location ? shapeOf(ev.location) : null,
              sessionID: ev.data?.sessionID ?? null,
            }
            if (ev.type === 'session.shell.ended') {
              base.shellShape = shapeOf(ev.data?.shell)
              base.shellStatus = ev.data?.shell?.status ?? null
              base.shellExit = ev.data?.shell?.exit ?? null
              base.shellSignal = ev.data?.shell?.signal ?? null
              base.shellCommandType = typeof ev.data?.shell?.command
              base.outputShape = shapeOf(ev.data?.output)
            } else if (ev.type === 'session.revert.committed') {
              base.toType = typeof ev.data?.to
              base.toPresent = Boolean(ev.data?.to)
            } else if (ev.type === 'session.revert.staged') {
              base.revertShape = shapeOf(ev.data?.revert)
            }
            emit(base)
          }
        } catch (err) {
          emit({ kind: 'event.stream.error', aborted: ac.signal.aborted, errorName: err instanceof Error ? err.name : 'unknown' })
        } finally {
          streamClosed = true
        }
      })()
    }

    return async () => {
      ac.abort()
      emit({ kind: 'plugin.dispose', aborted: ac.signal.aborted, streamClosed })
      await promptReg.dispose()
      await contextReg.dispose()
      await idleReg.dispose()
      await toolAfterReg.dispose()
    }
  },
})
"""


def make_model_handler(requests_log, actions):
    initial = None

    class ModelHandler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            nonlocal initial
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            if body.get('tools'):
                blocks = []
                for message in body.get('messages', []):
                    if message.get('role') != 'system':
                        continue
                    content = message['content']
                    texts = [content] if isinstance(content, str) else [part.get('text', '') for part in content]
                    for text in texts:
                        blocks.extend(re.findall(r'<novera-reference [^>]+>.*?</novera-reference>', text, re.S))
                if not requests_log and len(blocks) == 1:
                    initial = blocks[0].encode()
                requests_log.append({
                    'count': len(blocks),
                    'same': len(blocks) == 1 and blocks[0].encode() == initial,
                    'seeded': any('manager: pnpm' in block for block in blocks),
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
                        'id': 'call_audit_pytest',
                        'type': 'function',
                        'function': {
                            'name': shell_tool,
                            'arguments': json.dumps({'command': 'pytest', 'description': 'Run pytest suite'}),
                        },
                    }],
                }
            elif action == 'run_failing_tool':
                tool_names = [t.get('function', {}).get('name') for t in body.get('tools', [])]
                read_tool = next((n for n in tool_names if n in ('read', 'read_file', 'view')), None)
                if read_tool is not None:
                    tool_call = {
                        'role': 'assistant',
                        'tool_calls': [{
                            'index': 0,
                            'id': 'call_audit_err',
                            'type': 'function',
                            'function': {
                                'name': read_tool,
                                'arguments': json.dumps({'filePath': '/nonexistent/path/for/audit.txt'}),
                            },
                        }],
                    }

            delta = tool_call if tool_call else {'role': 'assistant', 'content': 'audit fixture ok'}
            finish = 'tool_calls' if tool_call else 'stop'

            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            for d, f in [(delta, None), ({}, finish)]:
                chunk = {
                    'id': 'chatcmpl-audit',
                    'object': 'chat.completion.chunk',
                    'created': 1,
                    'model': body.get('model'),
                    'choices': [{'index': 0, 'delta': d, 'finish_reason': f}],
                }
                self.wfile.write(('data: ' + json.dumps(chunk) + '\n\n').encode())
            self.wfile.write(b'data: [DONE]\n\n')

    return ModelHandler


def wait_until(predicate, timeout=15.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        res = predicate()
        if res:
            return res
        time.sleep(0.1)
    raise TimeoutError('Condition timed out')


def run_audit(report_out: Path | None = None) -> dict:
    local_requests = []
    local_actions = []

    with (
        tempfile.TemporaryDirectory(prefix='novera-audit-', dir=os.environ.get('NOVERA_TMPDIR') or None) as tmp,
        ThreadingHTTPServer(('127.0.0.1', 0), make_model_handler(local_requests, local_actions)) as local_srv,
    ):
        home = Path(tmp)
        proj = home / 'proj'
        bin_dir = home / 'bin'
        bin_dir.mkdir()
        for stub in ['pytest', 'pnpm']:
            p = bin_dir / stub
            p.write_text('#!/bin/sh\nexit 0\n')
            p.chmod(0o755)

        audit_log = home / 'payload-audit.ndjson'
        env = dict(
            HOME=tmp,
            PATH=f'{bin_dir}:/usr/bin:/bin',
            TERM='xterm-256color',
            LANG='C.UTF-8',
            TMPDIR=tmp,
            XDG_RUNTIME_DIR=tmp,
            FIXTURE_KEY='synthetic',
            OPENCODE_DISABLE_AUTOUPDATE='true',
            NOVERA_AUDIT_LOG=str(audit_log),
        )
        if binary := os.environ.get('NOVERA_OPENCODE_BIN'):
            host = Path(binary)
            if not (host.is_absolute() and host.name == 'opencode' and host.is_file() and os.access(host, os.X_OK)
                    and os.pathsep not in binary):
                raise ValueError('NOVERA_OPENCODE_BIN must be an absolute path to an executable named opencode')
            env['PATH'] = os.pathsep.join([str(bin_dir), str(host.parent), '/usr/bin', '/bin'])

        proj.mkdir(parents=True, exist_ok=True)
        subprocess.run(['git', 'init', '-q', proj], env=env, check=True)
        subprocess.run(['git', '-C', str(proj), 'config', 'user.email', 'audit@example.test'], env=env, check=True)
        subprocess.run(['git', '-C', str(proj), 'config', 'user.name', 'Audit'], env=env, check=True)
        (proj / 'README.md').write_text('audit fixture\n', encoding='utf-8')
        subprocess.run(['git', '-C', str(proj), 'add', 'README.md'], env=env, check=True)
        subprocess.run(['git', '-C', str(proj), 'commit', '-q', '-m', 'init'], env=env, check=True)
        (proj / 'untracked.txt').write_text('dirty\n', encoding='utf-8')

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

        observer_dir = home / 'observer-plugin'
        observer_dir.mkdir()
        (observer_dir / 'package.json').write_text(
            json.dumps({'name': 'novera-payload-observer', 'private': True, 'type': 'module', 'exports': {'.': './index.js'}}),
            encoding='utf-8',
        )
        (observer_dir / 'index.js').write_text(OBSERVER_PLUGIN_JS, encoding='utf-8')

        cfg = home / '.config/opencode/opencode.json'
        cfg.parent.mkdir(parents=True, exist_ok=True)
        cfg.write_text(json.dumps({
            'plugin': [
                (home / 'node_modules/@lyravein/novera').as_uri(),
                observer_dir.as_uri(),
            ],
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
            shutdown_exit_code = None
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

                def read_events():
                    if not audit_log.exists():
                        return []
                    return [json.loads(line) for line in audit_log.read_text(encoding='utf-8').splitlines() if line.strip()]

                wait_until(lambda: any(e['kind'] == 'ctx.vcs' for e in read_events()))

                sess_1 = api('post', '/api/session', {
                    'title': 'payload-audit-1',
                    'location': {'directory': str(proj)},
                    'model': {'providerID': 'localmock', 'id': 'one'},
                    'permissions': [{'action': '*', 'resource': '*', 'effect': 'allow'}],
                })['data']['id']

                # Seed a real match. The first tool adds a second match during this same turn.
                api('post', f'/api/session/{sess_1}/shell', {'command': 'pnpm run build'})

                def has_fact(fact):
                    with closing(sqlite3.connect(home / '.local/share/novera/novera.db', timeout=0.05)) as db:
                        return db.execute('SELECT 1 FROM memories WHERE active=1 AND fact=?', (fact,)).fetchone()

                wait_until(lambda: has_fact('manager'))
                # 1. Multi-tool turn: triggers prompt -> context (user) -> tool.execute.after -> context (tool) -> experimental.idle
                local_actions.append('run_pytest')
                local_actions.append('run_failing_tool')
                api('post', f'/api/session/{sess_1}/prompt', {'text': 'Check pnpm manager and pytest runner then read missing file'})
                api('post', f'/api/experimental/session/{sess_1}/wait', {})

                wait_until(lambda: any(e['kind'] == 'hook.experimental.idle' and e['sessionID'] == sess_1 for e in read_events()))
                wait_until(lambda: has_fact('runner'))
                first_turn = local_requests.copy()
                assert len(first_turn) == 3 and all(r['count'] == 1 and r['seeded'] for r in first_turn), first_turn
                assert all(r['same'] for r in first_turn), first_turn

                # 2. Shell success and failure events
                api('post', f'/api/session/{sess_1}/shell', {'command': 'pytest'})
                api('post', f'/api/session/{sess_1}/shell', {'command': 'exit 1'})
                wait_until(lambda: len([e for e in read_events() if e['kind'] == 'event.session.shell.ended']) >= 3)

                # 3. Second turn + session revert stage/commit
                turn2 = api('post', f'/api/session/{sess_1}/prompt', {'text': 'Second turn for revert'})
                api('post', f'/api/experimental/session/{sess_1}/wait', {})
                assert len(local_requests) == 4 and local_requests[-1]['count'] == 0, local_requests
                prompt_events = [e for e in read_events() if e['kind'] == 'hook.prompt' and e['sessionID'] == sess_1]
                assert len(prompt_events) >= 2, prompt_events
                revert_msg_id = prompt_events[-1]['messageID']
                api('post', f'/api/session/{sess_1}/revert/stage', {'messageID': revert_msg_id})
                api('post', f'/api/session/{sess_1}/revert/commit')
                wait_until(lambda: any(e['kind'] == 'event.session.revert.committed' and e['sessionID'] == sess_1 for e in read_events()))

                # 4. Session delete event
                sess_2 = api('post', '/api/session', {
                    'title': 'payload-audit-delete',
                    'location': {'directory': str(proj)},
                    'model': {'providerID': 'localmock', 'id': 'one'},
                })['data']['id']
                api('delete', f'/api/session/{sess_2}')
                wait_until(lambda: any(e['kind'] == 'event.session.deleted' and e['sessionID'] == sess_2 for e in read_events()))

                # 5. Location reload dispose timing
                dispose_before_reload = len([e for e in read_events() if e['kind'] == 'plugin.dispose'])
                api('post', f'/api/location/reload?location[directory]={proj}')
                api('get', f'/api/plugin?location[directory]={proj}')
                wait_until(lambda: len([e for e in read_events() if e['kind'] == 'plugin.dispose']) > dispose_before_reload)
                dispose_after_reload = len([e for e in read_events() if e['kind'] == 'plugin.dispose'])
            finally:
                server.terminate()
                try:
                    shutdown_exit_code = server.wait(5)
                except subprocess.TimeoutExpired:
                    server.kill()
                    shutdown_exit_code = server.wait()
                local_srv.shutdown()

        events = [json.loads(line) for line in audit_log.read_text(encoding='utf-8').splitlines() if line.strip()]
        dispose_events = [e for e in events if e['kind'] == 'plugin.dispose']
        dispose_on_shutdown = len(dispose_events) > dispose_after_reload

        prompt_events = [e for e in events if e['kind'] == 'hook.prompt']
        context_events = [e for e in events if e['kind'] == 'hook.context']
        tool_events = [e for e in events if e['kind'] == 'hook.tool.execute.after']
        shell_events = [e for e in events if e['kind'] == 'event.session.shell.ended']
        idle_events = [e for e in events if e['kind'] == 'hook.experimental.idle']
        vcs_events = [e for e in events if e['kind'] == 'ctx.vcs']
        deleted_events = [e for e in events if e['kind'] == 'event.session.deleted']
        revert_events = [e for e in events if e['kind'] == 'event.session.revert.committed']

        # Required capability assertions
        assert len(prompt_events) >= 2, 'Missing prompt hook observations'
        assert all(p['sessionIDType'] == 'string' and p['messageIDType'] == 'string' for p in prompt_events), prompt_events
        assert len(context_events) >= 3, f'Expected multi-turn context hooks, got {len(context_events)}'
        assert context_events[0]['trailingRole'] == 'user', context_events[0]
        assert any(c['trailingRole'] == 'tool' for c in context_events), context_events
        assert len(tool_events) >= 2, tool_events
        assert any(t['status'] == 'completed' for t in tool_events), tool_events
        assert len(shell_events) >= 2, shell_events
        assert any(s['shellExit'] == 0 for s in shell_events) and any(s['shellExit'] == 1 for s in shell_events), shell_events
        assert len(idle_events) >= 1 and idle_events[0]['backgroundIsArray'] is True, idle_events
        assert len(vcs_events) >= 1 and vcs_events[0]['vcsGet'] is not None and vcs_events[0]['vcsStatus'] is not None, vcs_events
        assert vcs_events[0]['vcsStatus']['count'] >= 1, vcs_events
        assert len(deleted_events) >= 1, 'Missing session.deleted event'
        assert len(revert_events) >= 1 and revert_events[0]['toPresent'] is True, 'Missing session.revert.committed event'
        assert dispose_after_reload >= 1, 'plugin dispose did not fire on /api/location/reload'

        report = {
            'opencodeVersion': '2.5.1',
            'frozenReferences': first_turn,
            'nextTurnReferences': local_requests[3]['count'],
            'hookSequenceSample': [e['kind'] for e in events],
            'promptHook': prompt_events[0],
            'contextHookInitial': context_events[0],
            'contextHookContinuation': next(c for c in context_events if c['trailingRole'] == 'tool'),
            'toolExecuteAfterCompleted': next(t for t in tool_events if t['status'] == 'completed'),
            'toolExecuteAfterError': next((t for t in tool_events if t['status'] == 'error'), None),
            'shellEndedZero': next(s for s in shell_events if s['shellExit'] == 0),
            'shellEndedNonZero': next(s for s in shell_events if s['shellExit'] == 1),
            'vcsProbe': vcs_events[0],
            'experimentalIdle': idle_events[0],
            'sessionDeleted': deleted_events[0],
            'sessionRevertCommitted': revert_events[0],
            'disposeBehavior': {
                'firedOnReloadCount': dispose_after_reload,
                'firedOnShutdown': dispose_on_shutdown,
                'totalDisposeEvents': len(dispose_events),
                'shutdownExitCode': shutdown_exit_code,
                'events': dispose_events,
            },
        }

        if report_out is not None:
            report_out.parent.mkdir(parents=True, exist_ok=True)
            report_out.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')

        print('PASS: prompt hook shape verified')
        print('PASS: one identical system reference across two tool continuations, cleared on next turn')
        print('PASS: context hook initial (trailingRole=user) & continuation (trailingRole=tool) verified')
        print('PASS: tool.execute.after & session.shell.ended verified')
        print('PASS: ctx.vcs get & status availability verified')
        print('PASS: experimental.idle, session.deleted, & session.revert.committed verified')
        print(f'PASS: plugin dispose verified (reload={dispose_after_reload}, shutdown={dispose_on_shutdown}, exit={shutdown_exit_code})')
        return report


def main():
    parser = argparse.ArgumentParser(description='Audit live OpenCode 2.5.1 plugin hook and event payloads.')
    parser.add_argument('--out', type=Path, default=None, help='Optional path to write JSON audit report.')
    args = parser.parse_args()
    run_audit(args.out)


if __name__ == '__main__':
    main()
