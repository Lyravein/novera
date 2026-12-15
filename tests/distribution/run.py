"""Disposable OpenCode registry probe. Run with Python assertions enabled."""
import hashlib, io, json, os, pty, secrets, select, socket, sqlite3, subprocess, tarfile, tempfile, termios, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

name='novera-lab-'+secrets.token_hex(6)
dep=name+'-dep'
latest='1.0.0'
requests=[]
packages={}
archives={}

def pack(package,version,files,**extra):
    manifest=dict(name=package,version=version,type='module',**extra)
    buf=io.BytesIO()
    with tarfile.open(fileobj=buf,mode='w:gz') as tar:
        for filename,text in dict(files,**{'package.json':json.dumps(manifest)}).items():
            info=tarfile.TarInfo('package/'+filename)
            data=text.encode()
            info.size=len(data)
            tar.addfile(info,io.BytesIO(data))
    path=f'/{package}/-/{package}-{version}.tgz'
    archives[path]=buf.getvalue()
    manifest['dist']=dict(tarball=url+path,shasum=hashlib.sha1(archives[path]).hexdigest())
    packages.setdefault(package,{})[version]=manifest

class Registry(BaseHTTPRequestHandler):
    def log_message(self,*args):pass
    def do_GET(self):
        path=self.path.split('?')[0]
        requests.append(path)
        pkg=path.strip('/').split('/')[0]
        if path in archives:
            body=archives[path]
            mime='application/octet-stream'
        elif pkg in packages:
            tag=latest if pkg==name else '1.0.0'
            versions={k:v for k,v in packages[pkg].items() if k<=tag}
            doc={'name':pkg,'dist-tags':{'latest':tag},'versions':versions}
            body=json.dumps(versions[tag] if path.endswith('/latest') else doc).encode()
            mime='application/json'
        else:return self.send_error(404)
        self.send_response(200)
        self.send_header('Content-Type',mime)
        self.send_header('Cache-Control','no-store')
        self.send_header('Content-Length',str(len(body)))
        self.end_headers();self.wfile.write(body)

def stop(proc):
    if proc and proc.poll() is None:
        proc.terminate()
        try:proc.wait(5)
        except subprocess.TimeoutExpired:proc.kill();proc.wait()

def cli(*args,check=True):
    r=subprocess.run(['opencode',*args],cwd=root,env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,timeout=30)
    if args[0]=='plugin':print(args[1],r.returncode,r.stdout[-360:])
    if check:r.check_returncode()
    return r.stdout

def wait(marker,offset=0,fd=None):
    end=time.monotonic()+8
    while time.monotonic()<end:
        if marker in trace.read_text()[offset:]:return
        if fd is None:time.sleep(.05)
        elif select.select([fd],[],[],.1)[0]:os.read(fd,65536)
    raise TimeoutError(marker)

def tui(version):
    fd,slave=pty.openpty()
    termios.tcsetwinsize(slave,(40,120))
    offset=trace.stat().st_size
    proc=subprocess.Popen(['opencode'],cwd=root,env=env,stdin=slave,stdout=slave,stderr=slave)
    try:wait(version+' tui',offset,fd)
    finally:
        stop(proc);os.close(fd);os.close(slave)

def memory(schema):
    with sqlite3.connect(root/'memory.db') as db:
        assert db.execute('pragma integrity_check').fetchone()==('ok',)
        assert db.execute('pragma user_version').fetchone()==(schema,)
        assert db.execute('select * from memory').fetchall()==[('fixture',) if schema==1 else ('fixture',0)]

def restart():
    stop(server)
    offset=trace.stat().st_size
    start()
    cli('api','get','/api/plugin')
    return offset

def start():
    global server
    with socket.socket() as s:
        s.bind(('127.0.0.1',0)); port=s.getsockname()[1]
    server=subprocess.Popen(['opencode','serve','--service','--hostname','127.0.0.1','--port',str(port),'--print-logs'],cwd=root,env=env,stdout=log,stderr=log)
    for _ in range(100):
        with socket.socket() as s:
            if s.connect_ex(('127.0.0.1',port))==0:break
        time.sleep(.05)
    else:raise TimeoutError('service')
    info=json.loads(cli('api','get','/api/info'))
    assert info['pid']==server.pid and info['version']=='2.5.1'

with tempfile.TemporaryDirectory(prefix='novera-', dir=os.environ.get('NOVERA_TMPDIR') or None) as tmp, ThreadingHTTPServer(('127.0.0.1',0),Registry) as registry:
    root=Path(tmp)
    url=f'http://127.0.0.1:{registry.server_port}'
    env=dict(HOME=tmp,PATH='/usr/bin',TMPDIR=tmp,XDG_RUNTIME_DIR=tmp,TERM='xterm-256color',LANG='C.UTF-8',
             npm_config_registry=url+'/',NPM_CONFIG_REGISTRY=url+'/',OPENCODE_DISABLE_AUTOUPDATE='true',NOVERA_LAB=tmp)
    (root/'.npmrc').write_text('registry='+url+'/\n')
    (root/'.bunfig.toml').write_text('[install]\nregistry = "'+url+'/"\n')
    pack(dep,'1.0.0',{'index.js':'export default 42'},main='index.js')
    for version in ['1.0.0','1.1.0','1.2.0']:
        files={file:Path(__file__).with_name(file).read_text().replace('VERSION',version).replace('DEPENDENCY',dep) for file in ['server.js','tui.js']}
        pack(name,version,files,exports={'.':'./server.js','./tui':'./tui.js'},dependencies={dep:'1.0.0'})
    threading.Thread(target=registry.serve_forever,daemon=True).start()
    server=None
    trace=root/'events';trace.touch()
    with (root/'log').open('w') as log:
        try:
            start()
            cli('plugin','add',name)
            assert '/'+name in requests
            cli('api','post','/api/location/reload')
            cli('api','get','/api/plugin')
            wait('1.0.0 ready')
            assert name in cli('plugin','list')
            tui('1.0.0')
            with sqlite3.connect(root/'memory.db') as db:db.execute("insert into memory values ('fixture')")
            memory(1)
            latest='1.1.0'
            assert 'update available' in cli('plugin','check')
            cli('plugin','update',name)
            cli('api','get','/api/plugin')
            wait('1.1.0 ready')
            memory(2)
            tui('1.1.0')
            latest='1.2.0'
            cli('plugin','update',name,check=False)
            cli('api','get','/api/plugin')
            wait('1.2.0 failed')
            wait('1.1.0 ready',trace.read_text().index('1.2.0 failed'))
            memory(2)
            cli('plugin','list')
            cli('plugin','remove',name)
            offset=restart()
            assert name not in cli('plugin','list') and trace.stat().st_size==offset
            memory(2)
            for version,marker in [('1.0.0','limited'),('1.1.0','ready')]:
                spec=name+'@'+version
                cli('plugin','add',spec)
                offset=restart()
                wait(version+' '+marker,offset)
                memory(2)
                if marker=='limited':cli('plugin','remove',spec)
            registry.shutdown();registry.server_close()
            offset=restart()
            wait('1.1.0 ready',offset)
            tui('1.1.0')
            memory(2)
            print(trace.read_text(),'PASS')
        except Exception:
            print(requests[-10:],trace.read_text()[-300:])
            print([l[-260:] for l in (root/'log').read_text().splitlines() if 'ERROR' in l or 'WARN' in l][-4:])
            raise
        finally:
            stop(server);registry.shutdown()
