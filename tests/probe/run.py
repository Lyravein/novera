import json, socket, subprocess, tempfile, time
from pathlib import Path

source = Path(__file__).resolve().parent
with tempfile.TemporaryDirectory(dir=source) as tmp:
    root = Path(tmp)
    env = dict(HOME=tmp, PATH='/usr/bin', TMPDIR=tmp, NOVERA_TEST_ROOT=tmp,
               XDG_RUNTIME_DIR=tmp, OPENCODE_DISABLE_AUTOUPDATE='true')
    def npm(*args):
        subprocess.run(['npm', *args, '--ignore-scripts', '--silent'], cwd=root,
                       env=env, check=True, timeout=100)
    (root/'package.json').write_text('{"private":true}')
    npm('pack', str(source))
    npm('install', '--no-audit', '--no-fund', str(next(root.glob('*.tgz'))))
    tools=root/'bin'
    tools.mkdir()
    for tool in ['opencode','git','rg','sh','tar','curl']:
        (tools/tool).symlink_to('/usr/bin/'+tool)
    env['PATH']=str(tools)
    config = root/'.config/opencode/opencode.json'
    config.parent.mkdir(parents=True, exist_ok=True)
    plugin=(root/'node_modules/novera-runtime-probe').as_uri()
    events = root/'events'
    events.touch()
    for phase in ['baseline','initial','recovery']:
        config.write_text(json.dumps({'plugin':[] if phase=='baseline' else [plugin]}))
        (root/'phase').write_text(phase)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1',0))
            port = sock.getsockname()[1]
        def api(path):
            method='post' if path=='location/reload' else 'get'
            res=subprocess.check_output(['opencode','api',method,'/api/'+path],env=env,cwd=root,timeout=25)
            return json.loads(res.strip() or 'null')
        start=time.monotonic()
        with (root/'log').open('w') as out:
            p=subprocess.Popen(['opencode','serve','--service','--hostname','127.0.0.1','--port',str(port),'--print-logs'],
                cwd=root,env=env,stdout=out,stderr=out)
            try:
                for _ in range(200):
                    try:
                        socket.create_connection(('127.0.0.1',port),timeout=.1).close(); break
                    except OSError:
                        if p.poll() is not None: raise
                        time.sleep(.05)
                else: raise TimeoutError()
                info=api('info')
                assert info['pid']==p.pid and info['version']=='2.5.1', (info['pid'],p.pid)
                api('plugin')
                api('agent')
                print(phase,'ready ms',round((time.monotonic()-start)*1000))
                if phase=='baseline':
                    assert not events.read_text()
                    continue
                def check(stage):
                    for _ in range(200):
                        if f'"done":"{stage}"' in events.read_text(): break
                        time.sleep(.025)
                    records=list(map(json.loads,events.read_text().splitlines()))
                    for row in records:
                        if row.get('phase')==stage: print(json.dumps(row))
                    assert not any('error' in r for r in records)
                    assert all(r['pid']==p.pid for r in records if r.get('phase')==stage)
                    assert [r.get('name') for r in records if r.get('phase')==stage]==[None,'bun:sqlite','node:sqlite']
                    assert sum(r.get('done')==stage for r in records)==1
                    assert api('info')['pid']==p.pid
                check(phase)
                if phase=='initial':
                    (root/'phase').write_text('reload')
                    api('location/reload')
                    api('plugin')
                    check('reload')
                    assert [r['listener'] for r in map(json.loads,events.read_text().splitlines()) if 'listener' in r]==['initial','reload']
                    assert events.read_text().count('"closed":"initial"')==1
                    for driver in ['bun:sqlite','node:sqlite']:
                        wal=root/(driver+'.db-wal')
                        assert wal.stat().st_size>1000000
                        print(wal.name,wal.stat().st_size)
                    p.kill()
                    assert p.wait()==-9
            except Exception:
                print((root/'log').read_text()[-1300:])
                raise
            finally:
                if p.poll() is None:
                    p.terminate()
                    try: p.wait(4)
                    except subprocess.TimeoutExpired: p.kill(); p.wait()
    print('PASS')
