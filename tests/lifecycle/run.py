import json, socket, subprocess, tempfile, threading, time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

requests=[]
actions=[]

class Model(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def do_POST(self):
        body=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        messages=json.dumps(body['messages'])
        marks=[messages.count('NOVERA_MARK_'+site) for site in ['a','b']]
        action=actions.pop(0) if actions else 'ok'
        requests.append((body['model'],marks,action))
        if action=='hold':
            time.sleep(5)
            return
        if action in ['fail','retry']:
            self.send_error(400 if action=='fail' else 503)
            return
        tool=action.startswith('probe_')
        delta={'role':'assistant','content':'fixture answer'}
        if 'structured summary' in messages:
            headings=[line for line in body['messages'][-1]['content'].splitlines() if line.startswith('#')]
            delta['content']='\n'.join(line+'\nFixture.' for line in headings)
        if tool:
            delta={'role':'assistant','tool_calls':[dict(index=0,id='call_'+action,type='function',
                   function=dict(name=action,arguments='{}'))]}
        self.send_response(200)
        self.send_header('Content-Type','text/event-stream')
        self.end_headers()
        try:
            for data,finish in [(delta,None),({},'tool_calls' if tool else 'stop')]:
                chunk=dict(id='chatcmpl-test',object='chat.completion.chunk',created=1,model=body['model'],
                           choices=[dict(index=0,delta=data,finish_reason=finish)])
                self.wfile.write(('data: '+json.dumps(chunk)+'\n\n').encode())
            self.wfile.write(b'data: [DONE]\n\n')
        except (BrokenPipeError, ConnectionResetError): pass

source=Path(__file__).resolve().parent
with tempfile.TemporaryDirectory(prefix='novera-', dir=os.environ.get('NOVERA_TMPDIR') or None) as tmp, ThreadingHTTPServer(('127.0.0.1',0),Model) as model:
    root=Path(tmp)
    a,b=root/'a',root/'b'
    env=dict(HOME=tmp,PATH='/usr/bin',TMPDIR=tmp,XDG_RUNTIME_DIR=tmp,NOVERA_LAB=tmp,
             FIXTURE_KEY='synthetic',OPENCODE_DISABLE_AUTOUPDATE='true')
    for site in [a,b]:
        subprocess.run(['git','init','-q',site],env=env,check=True)
    (root/'package.json').write_text('{"private":true}')
    for args in [['pack',source],['install','--no-audit','--no-fund','./novera-lifecycle-probe-0.0.1.tgz']]:
        subprocess.run(['npm',*args,'--ignore-scripts','--silent'],env=env,cwd=root,check=True,timeout=100)
    config=root/'.config/opencode/opencode.json'
    config.parent.mkdir(parents=True,exist_ok=True)
    plugin=(root/'node_modules/novera-lifecycle-probe').as_uri()
    provider={'package':'@opencode/ai/providers/openai-compatible','env':['FIXTURE_KEY'],
        'settings':{'baseURL':f'http://127.0.0.1:{model.server_port}/v1'},'models':{'one':{},'two':{}}}
    config.write_text(json.dumps(dict(plugin=[plugin],model='fixture/one',providers={'fixture':provider},
                                     commands={'fixture':{'template':'Fixture $ARGUMENTS'}})))
    events=root/'events'
    events.touch()
    def rows(): return list(map(json.loads,events.read_text().splitlines()))
    def wait(test):
        for _ in range(400):
            if test(): return
            time.sleep(.025)
        raise TimeoutError()
    def api(path,data=None,site=a,method=None):
        cmd=['opencode','api',method or ('get' if data is None else 'post'),'/api/'+path]
        if data is not None: cmd+=['--data',json.dumps(data)]
        out=subprocess.check_output(cmd,env=env,cwd=site,timeout=20)
        return json.loads(out.strip() or 'null')
    def seen(kind,s=None):
        hits=[r for r in rows()[start:] if r['type']==kind and (not s or r.get('session')==s)]
        return list({r['event']:r for r in hits}.values()) if hits and 'event' in hits[0] else hits
    def until(kind,s=None): wait(lambda:seen(kind,s))
    def stage(label):
        global start
        print(label,flush=True)
        start=len(rows())
    def create(site=a,**options):
        return api('session',{'title':'fixture','location':{'directory':str(site)},'model':{'providerID':'fixture','id':'one'},**options},site)['data']['id']
    def send(s,site=a,**kw):return api('session/'+s+'/prompt',dict(text='fixture',**kw),site)
    def exercise():
        stage('setup')
        api('plugin')
        until('ready')
        s=create()
        path='session/'+s+'/'
        stage('duplicate')
        with ThreadPoolExecutor(2) as pool:
            list(pool.map(lambda _:send(s,id='msg_duplicate'),range(2)))
        until('execution.succeeded',s)
        print('prompt hooks',len(seen('hook.prompt')),'delivery observers',len([r for r in rows() if r['type']=='inbox.delivered']))
        assert len(seen('inbox.delivered',s))==1
        assert seen('hook.prompt')[0]['item']==seen('inbox.delivered')[0]['item']=='msg_duplicate'
        assert requests[-1][1]==[1,0]
        assert 'NOVERA_MARK_' not in json.dumps(api(path+'context'))
        for tool in ['probe_ok','probe_error']:
            stage(tool)
            actions.append(tool)
            send(s)
            until('execution.succeeded',s)
            print([r['type'] for r in rows()[start:] if r['site']=='a'])
            assert len(seen('hook.context'))==2
            assert seen('execute.after')[0]['call']==seen('tool.called')[0]['call']
            terminal='tool.success' if tool=='probe_ok' else 'tool.failed'
            assert seen(terminal)[0]['call']==seen('execute.after')[0]['call']
            assert seen('execute.after')[0]['status']==('completed' if tool=='probe_ok' else 'error')
            assert [m for _,m,_ in requests[-2:]]==[[1,0],[1,0]]
        stage('synthetic')
        api(path+'synthetic',{'text':'fixture','resume':True})
        until('execution.succeeded',s)
        assert not seen('hook.prompt')
        stage('command')
        api(path+'command',{'name':'fixture','text':'example'})
        until('execution.succeeded',s)
        print('command prompt/delivery',len(seen('hook.prompt')),len(seen('inbox.delivered')))
        stage('cancel and interrupt')
        actions.append('hold')
        send(s)
        wait(lambda: not actions)
        send(s,id='msg_cancel',delivery='queue')
        api(path+'inbox/msg_cancel',method='delete')
        until('inbox.cancelled',s)
        api(path+'interrupt',{})
        until('execution.interrupted',s)
        assert all(r['item']!='msg_cancel' for r in seen('inbox.delivered'))
        stage('failure')
        actions.append('fail')
        send(s)
        until('execution.failed',s)
        stage('retry')
        actions.append('retry')
        send(s)
        until('execution.succeeded',s)
        print('retries',len(seen('retry.scheduled')),len(seen('hook.retry')),requests[-2:])
        assert [v[2] for v in requests[-2:]]==['retry','ok']
        stage('model and agent')
        api(path+'model',{'model':{'id':'two','providerID':'fixture'}})
        until('model.selected',s)
        api(path+'agent',{'agent':'plan'})
        until('agent.selected',s)
        stage('fork')
        api(path+'fork',{})
        until('forked')
        stage('parallel')
        other=create(b)
        with ThreadPoolExecutor(2) as pool:
            results=[pool.submit(send,s),pool.submit(send,other,b)]
            for result in results:result.result()
        for session in [s,other]:until('execution.succeeded',session)
        print(requests[-2:])
        assert sorted(requests[-2:])==[('one',[0,1],'ok'),('two',[1,0],'ok')]
        assert 'NOVERA_MARK_' not in json.dumps(api(path+'context'))
        stage('generate')
        api(path+'generate',{'prompt':'fixture'})
        assert seen('hook.generate') and requests[-1][1]==[0,0]
        stage('compact')
        api(path+'compact',{})
        until('compaction.ended',s)
        assert seen('hook.compaction') and requests[-1][1]==[0,0]
        stage('compact failure')
        send(s)
        until('execution.succeeded',s)
        actions.append('fail')
        api(path+'compact',{})
        until('compaction.failed',s)
        assert not actions
        stage('denied tool')
        denied=create(permissions=[dict(action='probe_deny',resource='*',effect='deny')])
        actions.append('probe_deny')
        send(denied)
        until('execution.succeeded',denied)
        print('denial',[(r['type'],r.get('executed')) for r in rows()[start:] if r['site']=='a'])
        assert not seen('run.probe_deny')
        assert seen('tool.failed') and not seen('execute.after')
        stage('interrupt tool')
        actions.append('probe_wait')
        send(other,b)
        until('run.probe_wait')
        api('session/'+other+'/interrupt',{})
        until('execution.interrupted',other)
        print('interruption',[(r['type'],r.get('executed')) for r in rows()[start:] if r['site']=='b'])
        assert seen('tool.failed') and not seen('execute.after')
        stage('stream gap and handled fault')
        (root/'pause').touch()
        (root/'fault').touch()
        send(s,id='msg_gap')
        until('execution.succeeded',s)
        assert seen('skipped') and requests[-1][1]==[0,0]
        assert 'msg_gap' in json.dumps(api(path+'message'))
        (root/'pause').unlink()
        (root/'fault').unlink()
        send(s,id='msg_resume')
        wait(lambda:any(r['site']=='a' and r['type']=='execution.succeeded' for r in rows()[start:]))
        assert [r['item'] for r in rows()[start:] if r['site']=='a' and r['type']=='inbox.delivered']==['msg_resume']
        stage('reload')
        actions.append('hold')
        send(other,b)
        wait(lambda:not actions)
        api('location/reload',method='post')
        api('plugin')
        until('closed')
        until('ready')
        api('session/'+other+'/interrupt',{})
        until('execution.interrupted',other)
        stage('post reload')
        send(other,b)
        until('execution.succeeded',other)
        observers=[r['site'] for r in rows()[start:] if r['type']=='inbox.delivered']
        assert len(observers)==len(set(observers))==3
        assert len(seen('hook.context',other))==1 and requests[-1][1]==[0,1]
        assert api('info')['pid']==p.pid
    threading.Thread(target=model.serve_forever,daemon=True).start()
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        port=sock.getsockname()[1]
    with (root/'log').open('w') as log:
        p=subprocess.Popen(['opencode','serve','--service','--hostname','127.0.0.1','--port',str(port),'--print-logs'],
                           cwd=a,env=env,stdout=log,stderr=log)
        try:
            def listening():
                with socket.socket() as sock: return sock.connect_ex(('127.0.0.1',port))==0
            wait(listening)
            info=api('info')
            assert info['pid']==p.pid and info['version']=='2.5.1'
            exercise()
            print('PASS')
        except Exception:
            print([(r['site'],r['type']) for r in rows()[-14:]],requests[-4:])
            print([line[-350:] for line in (root/'log').read_text().splitlines() if 'ERROR' in line or 'WARN' in line][-3:])
            raise
        finally:
            p.terminate()
            try:p.wait(5)
            except subprocess.TimeoutExpired:p.kill();p.wait()
            model.shutdown()
