import json, os, pty, re, select, socket, subprocess, tempfile, termios, time
from pathlib import Path

src=Path(__file__).resolve().parent
with tempfile.TemporaryDirectory(prefix='novera-', dir=os.environ.get('NOVERA_TMPDIR') or None) as tmp:
    root=Path(tmp)
    a=root/'a'
    env=dict(HOME=tmp,PATH='/usr/bin',TERM='xterm-256color',LANG='C.UTF-8',TMPDIR=tmp,
             XDG_RUNTIME_DIR=tmp,NOVERA_LAB=tmp,OPENCODE_DISABLE_AUTOUPDATE='true')
    for site in [a,root/'b']:
        subprocess.run(['git','init','-q',site],env=env,check=True)
    (root/'package.json').write_text('{"private":true}')
    for args in [['pack',src],['install','--no-audit','--no-fund','./novera-tui-probe-0.0.1.tgz']]:
        subprocess.run(['npm',*args,'--silent','--ignore-scripts'],env=env,cwd=root,check=True,timeout=100)
    cfg=root/'.config/opencode/opencode.json'
    cfg.parent.mkdir(parents=True,exist_ok=True)
    cfg.write_text(json.dumps({'plugin':[(root/'node_modules/novera-tui-probe').as_uri()]}))
    trace=root/'trace'
    trace.touch()
    def rows():return list(map(json.loads,trace.read_text().splitlines()))
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        port=sock.getsockname()[1]
    fd,slave=pty.openpty()
    termios.tcsetwinsize(slave,(40,120))
    output=b''
    def pump(seconds):
        global output
        end=time.monotonic()+seconds
        while select.select([fd],[],[],max(0,end-time.monotonic()))[0]:
            output+=os.read(fd,65536)
            if time.monotonic()>end:break
    def screen():return re.sub(rb'\x1b\[[0-?]*[ -/]*[@-~]',b'',output).decode(errors='ignore')
    def wait(test):
        for _ in range(80):
            pump(.1)
            if test():return
        raise TimeoutError()
    def key(text):
        os.write(fd,text.encode())
        pump(.2)
    def command(arg):
        key('/novera '+arg)
        key('\r')
    def api(*args):return subprocess.check_output(['opencode','api',*args],cwd=a,env=env,timeout=10)
    def stop(proc):
        if proc and proc.poll() is None:
            proc.terminate()
            try:proc.wait(4)
            except subprocess.TimeoutExpired:proc.kill();proc.wait()
    tui=None
    with (root/'log').open('w') as log:
        server=subprocess.Popen(['opencode','serve','--service','--hostname','127.0.0.1','--port',str(port),'--print-logs'],cwd=a,env=env,stdout=log,stderr=log)
        try:
            def listening():
                with socket.socket() as sock:return sock.connect_ex(('127.0.0.1',port))==0
            wait(listening)
            info=json.loads(api('get','/api/info'))
            assert info['pid']==server.pid and info['version']=='2.5.1'
            tui=subprocess.Popen(['opencode'],cwd=a,env=env,stdin=slave,stdout=slave,stderr=slave)
            wait(lambda:['ready'] in rows())
            pump(1)
            command('warm')
            wait(lambda:['server','b'] in rows())
            command('status')
            wait(lambda:'NoveraReady' in screen())
            wait(lambda:['current','a','refresh',{'count':11}] in rows())
            assert ['current','b','notify',{'count':22}] in rows()
            assert ['event','b'] in rows() and ['event','a'] in rows()
            command('race')
            wait(lambda:['stale','a','slow',{'count':11}] in rows())
            assert ['current','b','fast',{'count':22}] in rows()
            command('dialog')
            wait(lambda:'NoveraInput' in screen())
            key('fixture');key('\r')
            wait(lambda:'NoveraConfirm' in screen())
            key('\x1b')
            wait(lambda:['confirm',False] in rows())
            assert ['input',True] in rows()
            key('\x10');key('NoveraOverview')
            key('\r')
            wait(lambda:'NoveraDashboard' in screen())
            key('\x07')
            wait(lambda:['back','home'] in rows())
            api('post','/api/location/reload')
            api('get','/api/plugin')
            wait(lambda:['closed','a'] in rows() and rows().count(['server','a'])>=2)
            command('check')
            wait(lambda:['current','a','check',{'count':11}] in rows())
            wait(lambda:rows().count(['server','b'])>=2)
            command('status')
            wait(lambda:rows().count(['current','a','refresh',{'count':11}])==2)
            assert [r for r in rows() if r[0]=='event']==[['event','b'],['event','a']]*2
            assert not any(r[:3]==['read','b','refresh'] for r in rows())
            assert ['model'] not in rows()
            stop(server)
            command('check')
            wait(lambda:any(r[:2]==['unavailable','check'] for r in rows()))
            print(rows(),'PASS')
        except Exception:
            print(rows()[-20:],repr(screen()[-450:]))
            print([l[-250:] for l in (root/'log').read_text().splitlines() if 'ERROR' in l][-2:])
            raise
        finally:
            stop(tui);stop(server)
            os.close(fd);os.close(slave)
