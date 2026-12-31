import json, os, pty, re, select, socket, subprocess, tempfile, termios, time, zipfile
from pathlib import Path
import sqlite3
from contextlib import closing
from concurrent.futures import ThreadPoolExecutor

repo = Path(__file__).resolve().parents[2]
version = json.loads((repo / 'package.json').read_text())['version']


def parse_opencode_version(output):
    match = re.fullmatch(
        r'(?:opencode )?v?((0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)'
        r'(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)'
        r'(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?'
        r'(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)', output.strip())
    if not match or int(match[2]) < 2:
        raise RuntimeError('Expected a valid OpenCode version with major version >= 2')
    return match[1]


def stop(proc):
    if proc and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(4)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def check_canaries(home, trace, db):
    def check_file(path, surface):
        if path.is_symlink() or not path.is_file():
            return
        data = path.read_bytes().lower()
        for marker in (b'SENSITIVE_CANARY', b'CANARY_SECRET', b'CANARY_ENV_SECRET', b'CANARY_BACKUP',
                       b'synthliveforget', b'synthlivecontent'):
            assert marker.lower() not in data, 'Synthetic marker found in ' + surface

    check_file(home / 'log', 'host log')
    check_file(trace, 'trace')
    for path in db.parent.glob('novera.db*'):
        check_file(path, 'database files')
    for root in (db.parent / 'logs', db.parent / 'skills'):
        if root.is_symlink() or not root.is_dir():
            continue
        for path in root.rglob('*'):
            check_file(path, root.name)


with tempfile.TemporaryDirectory(prefix='novera-', dir=os.environ.get('NOVERA_TMPDIR') or None) as tmp:
    home = Path(tmp)
    project = home / 'project'
    trace = home / 'trace'
    trace.touch()
    other = home / 'other'
    env = dict(HOME=tmp, PATH='/usr/bin', TERM='xterm-256color', LANG='C.UTF-8',
               TMPDIR=tmp, XDG_RUNTIME_DIR=tmp, NOVERA_TRACE=str(trace),
               NOVERA_PROJECT=str(project), NOVERA_OTHER=str(other),
               OPENCODE_DISABLE_AUTOUPDATE='true')
    subprocess.run(['git', 'init', '-q', other], env=env, check=True)
    subprocess.run(['git', 'init', '-q', project], env=env, check=True)
    (home / 'package.json').write_text('{"private":true,"type":"module"}')
    for args in [['pack', repo], ['install', '--no-audit', '--no-fund',
                                  f'./lyravein-novera-{version}.tgz', '@opencode/plugin@2.5.1']]:
        subprocess.run(['npm', *args, '--ignore-scripts', '--prefer-offline', '--silent'], cwd=home,
                       env={**env, 'npm_config_cache': str(repo / 'node_modules/.cache/npm')}, check=True, timeout=120)
    observer = home / 'observer'
    observer.mkdir()
    (observer / 'package.json').write_text(json.dumps(dict(name='health-observer', version='1.0.0',
                                                          type='module', exports={'.': './server.js'})))
    (observer / 'server.js').write_bytes(Path(__file__).with_name('observer.js').read_bytes())
    (observer / 'memory.js').write_bytes(Path(__file__).with_name('memory.js').read_bytes())
    (observer / 'controls.js').write_bytes(Path(__file__).with_name('controls.js').read_bytes())
    (observer / 'backup.js').write_bytes(Path(__file__).with_name('backup.js').read_bytes())
    (observer / 'live-purge.js').write_bytes(Path(__file__).with_name('live-purge.js').read_bytes())
    config = home / '.config/opencode/opencode.json'
    config.parent.mkdir(parents=True, exist_ok=True)
    plugin = home / 'node_modules/@lyravein/novera'
    config.write_text(json.dumps({'plugin': [observer.as_uri(), plugin.as_uri()]}))
    if binary := os.environ.get('NOVERA_OPENCODE_BIN'):
        host = Path(binary)
        if not (host.is_absolute() and host.name == 'opencode' and host.is_file() and os.access(host, os.X_OK)
                and os.pathsep not in binary):
            raise ValueError('NOVERA_OPENCODE_BIN must be an absolute path to an executable named opencode')
        env['PATH'] = str(host.parent) + os.pathsep + env['PATH']

    host_version = parse_opencode_version(subprocess.check_output(
        ['opencode', '--version'], cwd=project, env=env, text=True,
        stderr=subprocess.PIPE, timeout=30))

    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    fd, slave = pty.openpty()
    termios.tcsetwinsize(slave, (40, 120))
    output = bytearray()

    def pump(seconds):
        end = time.monotonic() + seconds
        while time.monotonic() < end and select.select([fd], [], [], max(0, end-time.monotonic()))[0]:
            output.extend(os.read(fd, 65536))

    def screen():
        return re.sub(rb'\x1b\[[0-?]*[ -/]*[@-~]', b'', output).decode(errors='ignore')

    def wait(test):
        for _ in range(120):
            pump(.1)
            if test():
                return
        raise TimeoutError(screen()[-450:])

    def status(expected, command='status'):
        output.clear()
        os.write(fd, f'/novera {command}'.encode())
        pump(.3)
        os.write(fd, b'\r')
        wait(lambda: expected in screen())
        print('PASS:', expected)

    def api(*args, cwd=project):
        return subprocess.check_output(['opencode', 'api', *args], cwd=cwd, env=env, timeout=10, stderr=subprocess.PIPE)

    def doctor(site):
        query = f'?location[directory]={site}'
        plugins = json.loads(api('get', '/api/plugin' + query, cwd=site))
        assert plugins['location']['directory'] == str(site), plugins['location']
        for attempt in range(10):
            try:
                response = api('post', '/api/rpc/novera/doctorSummary' + query, '--data', '{"input":{}}', cwd=site)
                return json.loads(response)['output']
            except subprocess.CalledProcessError as error:
                if attempt == 9 or json.loads(error.output).get('type') != 'rpc.unavailable':
                    raise AssertionError(error.output) from error
                time.sleep(.2)

    def listening():
        with socket.socket() as sock:
            return sock.connect_ex(('127.0.0.1', port)) == 0

    def launch(log):
        server = subprocess.Popen(['opencode', 'serve', '--service', '--hostname', '127.0.0.1',
                                   '--port', str(port), '--print-logs'], cwd=project, env=env,
                                  stdout=log, stderr=log)
        try:
            wait(listening)
            info = json.loads(api('get', '/api/info'))
            if info['pid'] != server.pid or info['version'] != host_version:
                raise RuntimeError(f'Expected isolated OpenCode {host_version} with PID {server.pid}')
            return server
        except Exception:
            stop(server)
            raise

    tui = server = None
    db = home / '.local/share/novera/novera.db'
    with (home / 'log').open('w') as log:
        try:
            env['NOVERA_FIXTURE'] = '1'
            server = launch(log)
            with ThreadPoolExecutor(2) as pool:
                reports = list(pool.map(doctor, [project, other]))
            expected = dict(
                protocol=1,
                version=version,
                server='ready',
                storage='ready',
                finding='ok',
                controls='local-only',
                platform='linux-x64',
                supportLevel='verified',
                controlsReason='ok',
            )
            assert reports == [expected, expected], reports
            assert db.parent.stat().st_mode & 0o777 == 0o700
            assert db.stat().st_mode & 0o777 == 0o600
            print('PASS: concurrent locations and private permissions')
            info = json.loads(api('get', '/api/info'))
            assert info['pid'] == server.pid and info['version'] == host_version, (
                f'Expected isolated OpenCode {host_version} with PID {server.pid}')
            identity = {key: info[key] for key in ('pid', 'hostname', 'urls')}
            subprocess.run(['/usr/bin/node', observer / 'live-purge.js'], cwd=project, env=env,
                           input=json.dumps(identity), text=True, check=True, timeout=45)
            print('PASS: live owner admission, forget, content purge, artifact purge and replay denial')
            tui = subprocess.Popen(['opencode'], cwd=project, env=env, stdin=slave, stdout=slave, stderr=slave)
            api('get', '/api/plugin')
            wait(lambda: 'ready' in trace.read_text())
            assert 'memory-pass' in trace.read_text(), trace.read_text()
            assert 'controls-pass' in trace.read_text(), trace.read_text()
            assert 'backup-pass' in trace.read_text(), trace.read_text()
            del env['NOVERA_FIXTURE']
            check_canaries(home, trace, db)
            print('PASS: scoped admission, local controls, grants, backup, and sensitive fixtures')
            pump(2)
            ready = f'Novera {version}: server ready, storage ready'
            status(ready)
            pump(5)
            status('Novera: DB ready; local-only', 'doctor')
            pump(5)
            status('Usage: /novera <subcommand>', 'remember inline')
            pump(5)

            # PTY remember flow: cancel with Escape first
            output.clear()
            os.write(fd, b'/novera remember')
            pump(.3)
            os.write(fd, b'\r')
            wait(lambda: 'Remember (project)' in screen())
            os.write(fd, b'Cancelled draft')
            pump(.2)
            os.write(fd, b'\x1b')
            pump(.5)

            # PTY remember flow: confirm and verify persistence across restart
            output.clear()
            os.write(fd, b'/novera remember')
            pump(.3)
            os.write(fd, b'\r')
            wait(lambda: 'Remember (project)' in screen())
            os.write(fd, b'Prefer concise test diffs')
            pump(.2)
            os.write(fd, b'\r')
            wait(lambda: 'Confirm Novera action' in screen())
            os.write(fd, b'\r')
            wait(lambda: 'Memory saved' in screen())
            print('PASS: PTY remember cancel and confirm')
            pump(5)

            status('Usage: /novera <subcommand>', 'backup /tmp/evil.zip')
            pump(5)

            # PTY backup flow -> verify ZIP archive contents
            output.clear()
            os.write(fd, b'/novera backup')
            pump(.3)
            os.write(fd, b'\r')
            wait(lambda: 'Select memory scope' in screen())
            os.write(fd, b'\r')
            wait(lambda: 'to ZIP' in screen())
            os.write(fd, b'\r')
            wait(lambda: 'Backup saved' in screen())
            backups_dir = db.parent / 'backups'
            assert backups_dir.stat().st_mode & 0o777 == 0o700
            zips = list(backups_dir.glob('novera-backup-*.zip'))
            assert len(zips) == 1, zips
            assert zips[0].stat().st_mode & 0o777 == 0o600
            with zipfile.ZipFile(zips[0], 'r') as zf:
                assert sorted(zf.namelist()) == [
                    'checksums.json',
                    'learning/evidence.jsonl',
                    'manifest.json',
                    'memory/memories.jsonl',
                    'projects/projects.json',
                ]
                mem_lines = zf.read('memory/memories.jsonl').decode('utf-8')
                assert 'Prefer concise test diffs' in mem_lines
                assert 'CANARY' not in mem_lines
            print('PASS: PTY backup export and ZIP verification')
            pump(5)

            # PTY restore flow -> verify pre-restore snapshot
            output.clear()
            os.write(fd, b'/novera restore')
            pump(.3)
            os.write(fd, b'\r')
            wait(lambda: 'Select backup to restore' in screen())
            output.clear()
            os.write(fd, b'\r')
            wait(lambda: 'Project memories' in screen())
            output.clear()
            os.write(fd, b'\r')
            wait(lambda: 'default' in screen())
            output.clear()
            os.write(fd, b'\r')
            wait(lambda: 'pre-restore snapshot' in screen())
            output.clear()
            os.write(fd, b'\r')
            wait(lambda: 'Backup restored' in screen())
            pre_snaps = list(db.parent.glob('novera.db.pre-restore.*.db'))
            assert len(pre_snaps) >= 1
            assert pre_snaps[0].stat().st_mode & 0o777 == 0o600
            with closing(sqlite3.connect(pre_snaps[0])) as snap_conn:
                assert snap_conn.execute('PRAGMA integrity_check').fetchone() == ('ok',)
            print('PASS: PTY backup restore and pre-restore snapshot')
            pump(5)

            status('Usage: /novera <subcommand>', 'handoff inline')
            pump(5)

            # PTY handoff flow
            output.clear()
            os.write(fd, b'/novera handoff')
            pump(.3)
            os.write(fd, b'\r')
            wait(lambda: 'Handoff goal' in screen())
            os.write(fd, b'Stage 2 continuity goal')
            pump(.2)
            output.clear()
            os.write(fd, b'\r')
            wait(lambda: 'verified progress' in screen())
            os.write(fd, b'Checkpoints ready')
            pump(.2)
            output.clear()
            os.write(fd, b'\r')
            wait(lambda: 'Save open handoff checkpoint' in screen())
            output.clear()
            os.write(fd, b'\r')
            wait(lambda: 'Handoff saved' in screen())
            pump(5)

            # PTY resume flow
            output.clear()
            os.write(fd, b'/novera resume')
            pump(.3)
            os.write(fd, b'\r')
            wait(lambda: 'Select handoff' in screen())
            output.clear()
            os.write(fd, b'\r')
            wait(lambda: 'Use in next model request' in screen())
            output.clear()
            os.write(fd, b'\r')
            wait(lambda: 'Marks this checkpoint active' in screen())
            output.clear()
            os.write(fd, b'\r')
            wait(lambda: 'Handoff resumed' in screen())
            print('PASS: PTY handoff save and resume')
            pump(5)

            status('Usage: /novera <subcommand>', 'settings inline')
            pump(5)

            # PTY settings flow: set inference mode to offline
            output.clear()
            os.write(fd, b'/novera settings')
            pump(.3)
            os.write(fd, b'\r')
            wait(lambda: 'Learning settings' in screen())
            output.clear()
            os.write(fd, b'\r')
            wait(lambda: 'verified free models' in screen())
            os.write(fd, b'\x1b[B\x1b[B')
            pump(.2)
            output.clear()
            os.write(fd, b'\r')
            wait(lambda: 'Persists non-default' in screen())
            output.clear()
            os.write(fd, b'\r')
            wait(lambda: 'Settings updated' in screen())
            print('PASS: PTY settings update')
            pump(5)

            status('Usage: /novera <subcommand>', 'skills inline')
            pump(5)

            # PTY skills flow: set evolution mode to semi-automatic
            output.clear()
            os.write(fd, b'/novera skills')
            pump(.3)
            os.write(fd, b'\r')
            wait(lambda: 'Manage learned skill' in screen())
            output.clear()
            os.write(fd, b'\r')
            wait(lambda: 'semi-automatic' in screen())
            os.write(fd, b'\x1b[B')
            pump(.2)
            output.clear()
            os.write(fd, b'\r')
            wait(lambda: 'Controls whether' in screen())
            output.clear()
            os.write(fd, b'\r')
            wait(lambda: 'Skill mode updated' in screen())
            print('PASS: PTY skills mode update')
            pump(5)

            status('Usage: /novera <subcommand>', 'stats inline')
            pump(5)

            # PTY stats dialog flow
            output.clear()
            os.write(fd, b'/novera stats')
            pump(.3)
            os.write(fd, b'\r')
            wait(lambda: 'Unknown outcomes:' in screen())
            output.clear()
            os.write(fd, b'\r')
            print('PASS: PTY stats dialog')
            pump(5)

            output.clear()
            os.write(fd, b'/novera why')
            pump(.3)
            os.write(fd, b'\r')
            wait(lambda: 'No admission history' in screen())
            output.clear()
            os.write(fd, b'\r')
            print('PASS: PTY private admission history is empty after purge')
            pump(5)

            # PTY help picker flow -> filter and invoke doctor
            output.clear()
            os.write(fd, b'/novera help')
            pump(.3)
            os.write(fd, b'\r')
            wait(lambda: 'Novera commands' in screen())
            os.write(fd, b'doctor')
            pump(.2)
            os.write(fd, b'\r')
            wait(lambda: 'Novera: DB ready; local-only' in screen())
            print('PASS: PTY help picker')
            pump(5)

            # PTY panel toggle flow
            output.clear()
            os.write(fd, b'/novera panel')
            pump(.3)
            os.write(fd, b'\r')
            wait(lambda: 'Checkpoints:' in screen() and 'Graphify:' in screen() and 'Admission:' in screen())
            output.clear()
            os.write(fd, b'\x1b')
            pump(.5)
            print('PASS: PTY panel view')
            pump(5)

            api('post', '/api/location/reload')
            api('get', '/api/plugin')
            wait(lambda: 'ready\nclosed\nready' in trace.read_text())
            pump(5)
            status(ready)
            stop(server)
            assert not list((home / 'novera').glob('*.sock'))
            assert not list((home / 'novera').glob('*.json'))
            status('Novera server unavailable')
            stop(tui)
            with closing(sqlite3.connect(db)) as connection:
                assert connection.execute('PRAGMA journal_mode').fetchone() == ('wal',)
                assert connection.execute('PRAGMA user_version').fetchone() == (11,)
                rows = connection.execute('SELECT * FROM novera_migrations').fetchall()
                assert [row[0] for row in rows] == list(range(1, 12))
                assert connection.execute(
                    'SELECT evolution_mode FROM skill_settings',
                ).fetchone() == ('semi-automatic',)
                assert connection.execute(
                    'SELECT inference_mode FROM learning_settings',
                ).fetchone() == ('offline',)
                assert connection.execute(
                    'SELECT status, resumed, worktree, goal FROM checkpoints',
                ).fetchone() == ('open', 1, str(project.resolve()), 'Stage 2 continuity goal')
                assert connection.execute('SELECT body FROM memories WHERE active=1 AND body=?',
                                          ('Prefer concise test diffs',)).fetchone() == ('Prefer concise test diffs',)
                assert connection.execute('SELECT body FROM memory_fts WHERE memory_fts MATCH ?',
                                          ('"concise"',)).fetchone() == ('Prefer concise test diffs',)
            server = launch(log)
            assert doctor(project) == expected
            stop(server)
            with closing(sqlite3.connect(db)) as connection:
                assert connection.execute('SELECT * FROM novera_migrations').fetchall() == rows
                assert connection.execute('PRAGMA integrity_check').fetchone() == ('ok',)
                assert connection.execute('PRAGMA foreign_key_check').fetchall() == []
                assert connection.execute('SELECT count(*) FROM evidence').fetchone() == (2,)
                assert connection.execute('SELECT body FROM memory_fts ORDER BY body').fetchall() == [
                    ('Prefer concise test diffs',), ('manager: npm',), ('runner: pytest',)
                ]
                connection.execute('PRAGMA user_version=99')
            print('PASS: restart preserves migration and integrity')
            check_canaries(home, trace, db)
            for finding in ['newer schema', 'database unavailable']:
                if finding == 'database unavailable':
                    db.write_bytes(b'not a SQLite database' * 256)
                original = db.read_bytes()
                server = launch(log)
                report = doctor(project)
                assert report == dict(expected, storage='unavailable', finding=finding, controls='locked', controlsReason='storage-unavailable'), report
                stop(server)
                assert original == db.read_bytes()
                print('PASS: preserved fixture:', finding)
            db.unlink()
            db.touch(mode=0o600)
            with closing(sqlite3.connect(db)) as connection:
                connection.executescript('''PRAGMA journal_mode=WAL; PRAGMA application_id=0x4e4f5641;
                    PRAGMA user_version=1; CREATE TABLE novera_migrations(version INTEGER PRIMARY KEY,
                    applied_at INTEGER NOT NULL) STRICT; INSERT INTO novera_migrations VALUES(1,123);''')
                if os.geteuid() != 0:
                    db.parent.chmod(0o500)
                    try:
                        server = launch(log)
                        assert doctor(project)['storage'] == 'unavailable'
                        stop(server)
                        assert connection.execute('PRAGMA user_version').fetchone() == (1,)
                        assert connection.execute('SELECT * FROM novera_migrations').fetchall() == [(1,123)]
                        print('PASS: upgrade blocked in read-only snapshot directory')
                    finally:
                        db.parent.chmod(0o700)
                server = launch(log)
                report = doctor(project)
                assert report == expected, report
                stop(server)
            snapshot, = db.parent.glob('novera.db.v1.*.db')
            assert snapshot.stat().st_mode & 0o777 == 0o600
            with closing(sqlite3.connect(snapshot)) as copy:
                assert copy.execute('PRAGMA integrity_check').fetchone() == ('ok',)
                assert copy.execute('PRAGMA user_version').fetchone() == (1,)
                assert copy.execute('SELECT * FROM novera_migrations').fetchall() == [(1,123)]
            with closing(sqlite3.connect(db)) as upgraded:
                assert upgraded.execute('PRAGMA user_version').fetchone() == (11,)
            print('PASS: recoverable pre-upgrade v1->v10 snapshot including committed WAL data')
            db.unlink()
            for extra in db.parent.glob('novera.db*'):
                extra.unlink()
            db.touch(mode=0o600)
            with closing(sqlite3.connect(db)) as connection:
                connection.executescript('''PRAGMA journal_mode=WAL; PRAGMA application_id=0x4e4f5641;
                    PRAGMA user_version=1; CREATE TABLE novera_migrations(version INTEGER PRIMARY KEY,
                    applied_at INTEGER NOT NULL) STRICT; INSERT INTO novera_migrations VALUES(1,123);''')
                # Create v2 schema manually by running only v2 migration table set via server? No, seed v2 directly:
                connection.executescript('''
                    CREATE TABLE generations(scope TEXT PRIMARY KEY, epoch INTEGER NOT NULL) STRICT;
                    CREATE TABLE exclusions(scope TEXT, source TEXT, PRIMARY KEY(scope,source)) STRICT;
                    CREATE TABLE pending(scope TEXT, source TEXT, fact TEXT, PRIMARY KEY(scope,source,fact)) STRICT;
                    CREATE TABLE observations(scope TEXT, source TEXT, task TEXT NOT NULL, PRIMARY KEY(scope,source)) STRICT;
                    CREATE TABLE memories(id INTEGER PRIMARY KEY, scope TEXT NOT NULL, fact TEXT NOT NULL,
                      revision INTEGER NOT NULL, body TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)),
                      UNIQUE(scope,id), UNIQUE(scope,fact,revision,body)) STRICT;
                    CREATE UNIQUE INDEX current_fact ON memories(scope,fact) WHERE active=1;
                    CREATE TABLE evidence(scope TEXT, source TEXT, memory INTEGER, PRIMARY KEY(scope,source,memory),
                      FOREIGN KEY(scope,source) REFERENCES observations(scope,source) ON DELETE CASCADE,
                      FOREIGN KEY(scope,memory) REFERENCES memories(scope,id) ON DELETE CASCADE) STRICT;
                    CREATE VIRTUAL TABLE memory_fts USING fts5(body);
                    CREATE TRIGGER index_active AFTER INSERT ON memories WHEN new.active=1 BEGIN
                      INSERT INTO memory_fts(rowid,body) VALUES(new.id,new.body); END;
                    CREATE TRIGGER deindex_old AFTER UPDATE OF active ON memories WHEN old.active=1 AND new.active=0 BEGIN
                      DELETE FROM memory_fts WHERE rowid=old.id; END;
                    CREATE TRIGGER deindex_deleted AFTER DELETE ON memories WHEN old.active=1 BEGIN
                      DELETE FROM memory_fts WHERE rowid=old.id; END;
                    INSERT INTO novera_migrations VALUES(2,456);
                    PRAGMA user_version=2;''')
            server = launch(log)
            assert doctor(project) == expected
            stop(server)
            snapshot_v2, = db.parent.glob('novera.db.v2.*.db')
            assert snapshot_v2.stat().st_mode & 0o777 == 0o600
            with closing(sqlite3.connect(snapshot_v2)) as copy2:
                assert copy2.execute('PRAGMA integrity_check').fetchone() == ('ok',)
                assert copy2.execute('PRAGMA user_version').fetchone() == (2,)
                assert copy2.execute('SELECT * FROM novera_migrations').fetchall() == [(1, 123), (2, 456)]
            with closing(sqlite3.connect(db)) as upgraded2:
                assert upgraded2.execute('PRAGMA user_version').fetchone() == (11,)
            print('PASS: recoverable pre-upgrade v2->v10 snapshot')
            server = launch(log)
            assert doctor(project) == expected
            stop(server)
            # Test v3 -> v4 upgrade snapshot
            for extra in db.parent.glob('novera.db*'):
                extra.unlink()
            db.touch(mode=0o600)
            with closing(sqlite3.connect(db)) as conn3:
                conn3.executescript('''PRAGMA journal_mode=WAL; PRAGMA application_id=0x4e4f5641;
                    CREATE TABLE novera_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;
                    CREATE TABLE generations(scope TEXT PRIMARY KEY, epoch INTEGER NOT NULL) STRICT;
                    CREATE TABLE exclusions(scope TEXT, source TEXT, PRIMARY KEY(scope,source)) STRICT;
                    CREATE TABLE pending(scope TEXT, source TEXT, fact TEXT, PRIMARY KEY(scope,source,fact)) STRICT;
                    CREATE TABLE observations(scope TEXT, source TEXT, task TEXT NOT NULL, PRIMARY KEY(scope,source)) STRICT;
                    CREATE TABLE memories(id INTEGER PRIMARY KEY, scope TEXT NOT NULL, fact TEXT NOT NULL,
                      revision INTEGER NOT NULL, body TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)),
                      UNIQUE(scope,id), UNIQUE(scope,fact,revision,body)) STRICT;
                    CREATE UNIQUE INDEX current_fact ON memories(scope,fact) WHERE active=1;
                    CREATE TABLE evidence(scope TEXT, source TEXT, memory INTEGER, PRIMARY KEY(scope,source,memory),
                      FOREIGN KEY(scope,source) REFERENCES observations(scope,source) ON DELETE CASCADE,
                      FOREIGN KEY(scope,memory) REFERENCES memories(scope,id) ON DELETE CASCADE) STRICT;
                    CREATE VIRTUAL TABLE memory_fts USING fts5(body);
                    CREATE TRIGGER index_active AFTER INSERT ON memories WHEN new.active=1 BEGIN
                      INSERT INTO memory_fts(rowid,body) VALUES(new.id,new.body); END;
                    CREATE TRIGGER deindex_old AFTER UPDATE OF active ON memories WHEN old.active=1 AND new.active=0 BEGIN
                      DELETE FROM memory_fts WHERE rowid=old.id; END;
                    CREATE TRIGGER deindex_deleted AFTER DELETE ON memories WHEN old.active=1 BEGIN
                      DELETE FROM memory_fts WHERE rowid=old.id; END;
                    CREATE TABLE projects(id TEXT PRIMARY KEY, host_project_id TEXT NOT NULL,
                      canonical_root TEXT NOT NULL, directory TEXT NOT NULL, created_at INTEGER NOT NULL,
                      UNIQUE(host_project_id, canonical_root, directory)) STRICT;
                    CREATE TABLE memory_meta(scope TEXT NOT NULL, fact TEXT NOT NULL,
                      kind TEXT NOT NULL CHECK(kind IN ('fact','preference','decision','procedure','note')),
                      origin TEXT NOT NULL CHECK(origin IN ('verified-project','explicit-user')),
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(scope, fact)) STRICT;
                    CREATE TABLE policy_revisions(scope TEXT PRIMARY KEY, revision INTEGER NOT NULL) STRICT;
                    CREATE TABLE disclosure_grants(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      purpose TEXT NOT NULL CHECK(purpose IN ('chat','reflection')),
                      destination TEXT NOT NULL, data_classes TEXT NOT NULL,
                      historical INTEGER NOT NULL CHECK(historical IN (0,1)),
                      created_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER) STRICT;
                    CREATE INDEX grants_lookup ON disclosure_grants(scope, purpose, destination, revoked_at);
                    INSERT INTO novera_migrations VALUES(1,123),(2,456),(3,789);
                    PRAGMA user_version=3;''')
            server = launch(log)
            assert doctor(project) == expected
            stop(server)
            snapshot_v3, = db.parent.glob('novera.db.v3.*.db')
            assert snapshot_v3.stat().st_mode & 0o777 == 0o600
            with closing(sqlite3.connect(snapshot_v3)) as copy3:
                assert copy3.execute('PRAGMA integrity_check').fetchone() == ('ok',)
                assert copy3.execute('PRAGMA user_version').fetchone() == (3,)
                assert copy3.execute('SELECT * FROM novera_migrations').fetchall() == [(1, 123), (2, 456), (3, 789)]
            with closing(sqlite3.connect(db)) as upgraded3:
                assert upgraded3.execute('PRAGMA user_version').fetchone() == (11,)
                tables = {r[0] for r in upgraded3.execute("SELECT name FROM sqlite_schema WHERE type='table'").fetchall()}
                assert {'checkpoints', 'import_cursors', 'import_seen_sessions'}.issubset(tables)
            print('PASS: recoverable pre-upgrade v3->v10 snapshot')
            # Test v4 -> v5 upgrade snapshot
            for extra in db.parent.glob('novera.db*'):
                extra.unlink()
            db.touch(mode=0o600)
            with closing(sqlite3.connect(db)) as conn4:
                conn4.executescript('''PRAGMA journal_mode=WAL; PRAGMA application_id=0x4e4f5641;
                    CREATE TABLE novera_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;
                    CREATE TABLE generations(scope TEXT PRIMARY KEY, epoch INTEGER NOT NULL) STRICT;
                    CREATE TABLE exclusions(scope TEXT, source TEXT, PRIMARY KEY(scope,source)) STRICT;
                    CREATE TABLE pending(scope TEXT, source TEXT, fact TEXT, PRIMARY KEY(scope,source,fact)) STRICT;
                    CREATE TABLE observations(scope TEXT, source TEXT, task TEXT NOT NULL, PRIMARY KEY(scope,source)) STRICT;
                    CREATE TABLE memories(id INTEGER PRIMARY KEY, scope TEXT NOT NULL, fact TEXT NOT NULL,
                      revision INTEGER NOT NULL, body TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)),
                      UNIQUE(scope,id), UNIQUE(scope,fact,revision,body)) STRICT;
                    CREATE UNIQUE INDEX current_fact ON memories(scope,fact) WHERE active=1;
                    CREATE TABLE evidence(scope TEXT, source TEXT, memory INTEGER, PRIMARY KEY(scope,source,memory),
                      FOREIGN KEY(scope,source) REFERENCES observations(scope,source) ON DELETE CASCADE,
                      FOREIGN KEY(scope,memory) REFERENCES memories(scope,id) ON DELETE CASCADE) STRICT;
                    CREATE VIRTUAL TABLE memory_fts USING fts5(body);
                    CREATE TRIGGER index_active AFTER INSERT ON memories WHEN new.active=1 BEGIN
                      INSERT INTO memory_fts(rowid,body) VALUES(new.id,new.body); END;
                    CREATE TRIGGER deindex_old AFTER UPDATE OF active ON memories WHEN old.active=1 AND new.active=0 BEGIN
                      DELETE FROM memory_fts WHERE rowid=old.id; END;
                    CREATE TRIGGER deindex_deleted AFTER DELETE ON memories WHEN old.active=1 BEGIN
                      DELETE FROM memory_fts WHERE rowid=old.id; END;
                    CREATE TABLE projects(id TEXT PRIMARY KEY, host_project_id TEXT NOT NULL,
                      canonical_root TEXT NOT NULL, directory TEXT NOT NULL, created_at INTEGER NOT NULL,
                      UNIQUE(host_project_id, canonical_root, directory)) STRICT;
                    CREATE TABLE memory_meta(scope TEXT NOT NULL, fact TEXT NOT NULL,
                      kind TEXT NOT NULL CHECK(kind IN ('fact','preference','decision','procedure','note')),
                      origin TEXT NOT NULL CHECK(origin IN ('verified-project','explicit-user')),
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(scope, fact)) STRICT;
                    CREATE TABLE policy_revisions(scope TEXT PRIMARY KEY, revision INTEGER NOT NULL) STRICT;
                    CREATE TABLE disclosure_grants(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      purpose TEXT NOT NULL CHECK(purpose IN ('chat','reflection')),
                      destination TEXT NOT NULL, data_classes TEXT NOT NULL,
                      historical INTEGER NOT NULL CHECK(historical IN (0,1)),
                      created_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER) STRICT;
                    CREATE INDEX grants_lookup ON disclosure_grants(scope, purpose, destination, revoked_at);
                    CREATE TABLE checkpoints(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      worktree TEXT NOT NULL, session_id TEXT NOT NULL, revision INTEGER NOT NULL,
                      status TEXT NOT NULL CHECK(status IN ('open','interrupted','compacted','completed')),
                      goal TEXT NOT NULL, current_state TEXT NOT NULL, completed_work TEXT NOT NULL,
                      decisions TEXT NOT NULL, blockers TEXT NOT NULL, open_tasks TEXT NOT NULL,
                      next_steps TEXT NOT NULL, memory_refs TEXT NOT NULL, model_id TEXT,
                      resumed INTEGER NOT NULL DEFAULT 0 CHECK(resumed IN (0,1)),
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, session_id)) STRICT;
                    CREATE INDEX checkpoints_scope_worktree ON checkpoints(scope, worktree, status, updated_at);
                    CREATE TABLE import_cursors(scope TEXT PRIMARY KEY, worktree TEXT NOT NULL,
                      mode TEXT NOT NULL CHECK(mode IN ('recent','fresh','all')),
                      window_start INTEGER NOT NULL, window_end INTEGER NOT NULL, next_cursor TEXT,
                      status TEXT NOT NULL CHECK(status IN ('idle','running','paused','completed')),
                      processed_sessions INTEGER NOT NULL DEFAULT 0, skipped_sessions INTEGER NOT NULL DEFAULT 0,
                      imported_facts INTEGER NOT NULL DEFAULT 0, last_session_id TEXT, updated_at INTEGER NOT NULL) STRICT;
                    CREATE TABLE import_seen_sessions(scope TEXT NOT NULL, session_id TEXT NOT NULL,
                      outcome TEXT NOT NULL CHECK(outcome IN ('processed','skipped')),
                      processed_at INTEGER NOT NULL, PRIMARY KEY(scope, session_id)) STRICT;
                    INSERT INTO novera_migrations VALUES(1,123),(2,456),(3,789),(4,999);
                    PRAGMA user_version=4;''')
            server = launch(log)
            assert doctor(project) == expected
            stop(server)
            snapshot_v4, = db.parent.glob('novera.db.v4.*.db')
            assert snapshot_v4.stat().st_mode & 0o777 == 0o600
            with closing(sqlite3.connect(snapshot_v4)) as copy4:
                assert copy4.execute('PRAGMA integrity_check').fetchone() == ('ok',)
                assert copy4.execute('PRAGMA user_version').fetchone() == (4,)
                assert copy4.execute('SELECT * FROM novera_migrations').fetchall() == [(1, 123), (2, 456), (3, 789), (4, 999)]
            with closing(sqlite3.connect(db)) as upgraded4:
                assert upgraded4.execute('PRAGMA user_version').fetchone() == (11,)
                tables5 = {r[0] for r in upgraded4.execute("SELECT name FROM sqlite_schema WHERE type='table'").fetchall()}
                assert {'learning_settings', 'episodes', 'procedures', 'procedure_evidence', 'learning_jobs', 'proactive_notices'}.issubset(tables5)
            print('PASS: recoverable pre-upgrade v4->v10 snapshot')
            # Test v5 -> v6 upgrade snapshot
            for extra in db.parent.glob('novera.db*'):
                extra.unlink()
            db.touch(mode=0o600)
            with closing(sqlite3.connect(db)) as conn5:
                conn5.executescript('''PRAGMA journal_mode=WAL; PRAGMA application_id=0x4e4f5641;
                    CREATE TABLE novera_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;
                    CREATE TABLE generations(scope TEXT PRIMARY KEY, epoch INTEGER NOT NULL) STRICT;
                    CREATE TABLE exclusions(scope TEXT, source TEXT, PRIMARY KEY(scope,source)) STRICT;
                    CREATE TABLE pending(scope TEXT, source TEXT, fact TEXT, PRIMARY KEY(scope,source,fact)) STRICT;
                    CREATE TABLE observations(scope TEXT, source TEXT, task TEXT NOT NULL, PRIMARY KEY(scope,source)) STRICT;
                    CREATE TABLE memories(id INTEGER PRIMARY KEY, scope TEXT NOT NULL, fact TEXT NOT NULL,
                      revision INTEGER NOT NULL, body TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)),
                      UNIQUE(scope,id), UNIQUE(scope,fact,revision,body)) STRICT;
                    CREATE UNIQUE INDEX current_fact ON memories(scope,fact) WHERE active=1;
                    CREATE TABLE evidence(scope TEXT, source TEXT, memory INTEGER, PRIMARY KEY(scope,source,memory),
                      FOREIGN KEY(scope,source) REFERENCES observations(scope,source) ON DELETE CASCADE,
                      FOREIGN KEY(scope,memory) REFERENCES memories(scope,id) ON DELETE CASCADE) STRICT;
                    CREATE VIRTUAL TABLE memory_fts USING fts5(body);
                    CREATE TRIGGER index_active AFTER INSERT ON memories WHEN new.active=1 BEGIN
                      INSERT INTO memory_fts(rowid,body) VALUES(new.id,new.body); END;
                    CREATE TRIGGER deindex_old AFTER UPDATE OF active ON memories WHEN old.active=1 AND new.active=0 BEGIN
                      DELETE FROM memory_fts WHERE rowid=old.id; END;
                    CREATE TRIGGER deindex_deleted AFTER DELETE ON memories WHEN old.active=1 BEGIN
                      DELETE FROM memory_fts WHERE rowid=old.id; END;
                    CREATE TABLE projects(id TEXT PRIMARY KEY, host_project_id TEXT NOT NULL,
                      canonical_root TEXT NOT NULL, directory TEXT NOT NULL, created_at INTEGER NOT NULL,
                      UNIQUE(host_project_id, canonical_root, directory)) STRICT;
                    CREATE TABLE memory_meta(scope TEXT NOT NULL, fact TEXT NOT NULL,
                      kind TEXT NOT NULL CHECK(kind IN ('fact','preference','decision','procedure','note')),
                      origin TEXT NOT NULL CHECK(origin IN ('verified-project','explicit-user')),
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(scope, fact)) STRICT;
                    CREATE TABLE policy_revisions(scope TEXT PRIMARY KEY, revision INTEGER NOT NULL) STRICT;
                    CREATE TABLE disclosure_grants(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      purpose TEXT NOT NULL CHECK(purpose IN ('chat','reflection')),
                      destination TEXT NOT NULL, data_classes TEXT NOT NULL,
                      historical INTEGER NOT NULL CHECK(historical IN (0,1)),
                      created_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER) STRICT;
                    CREATE INDEX grants_lookup ON disclosure_grants(scope, purpose, destination, revoked_at);
                    CREATE TABLE checkpoints(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      worktree TEXT NOT NULL, session_id TEXT NOT NULL, revision INTEGER NOT NULL,
                      status TEXT NOT NULL CHECK(status IN ('open','interrupted','compacted','completed')),
                      goal TEXT NOT NULL, current_state TEXT NOT NULL, completed_work TEXT NOT NULL,
                      decisions TEXT NOT NULL, blockers TEXT NOT NULL, open_tasks TEXT NOT NULL,
                      next_steps TEXT NOT NULL, memory_refs TEXT NOT NULL, model_id TEXT,
                      resumed INTEGER NOT NULL DEFAULT 0 CHECK(resumed IN (0,1)),
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, session_id)) STRICT;
                    CREATE INDEX checkpoints_scope_worktree ON checkpoints(scope, worktree, status, updated_at);
                    CREATE TABLE import_cursors(scope TEXT PRIMARY KEY, worktree TEXT NOT NULL,
                      mode TEXT NOT NULL CHECK(mode IN ('recent','fresh','all')),
                      window_start INTEGER NOT NULL, window_end INTEGER NOT NULL, next_cursor TEXT,
                      status TEXT NOT NULL CHECK(status IN ('idle','running','paused','completed')),
                      processed_sessions INTEGER NOT NULL DEFAULT 0, skipped_sessions INTEGER NOT NULL DEFAULT 0,
                      imported_facts INTEGER NOT NULL DEFAULT 0, last_session_id TEXT, updated_at INTEGER NOT NULL) STRICT;
                    CREATE TABLE import_seen_sessions(scope TEXT NOT NULL, session_id TEXT NOT NULL,
                      outcome TEXT NOT NULL CHECK(outcome IN ('processed','skipped')),
                      processed_at INTEGER NOT NULL, PRIMARY KEY(scope, session_id)) STRICT;
                    CREATE TABLE learning_settings(scope TEXT PRIMARY KEY,
                      inference_mode TEXT NOT NULL CHECK(inference_mode IN ('auto','custom','local','offline')),
                      custom_model TEXT, paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
                      local_only_disclosure INTEGER NOT NULL DEFAULT 0 CHECK(local_only_disclosure IN (0,1)),
                      updated_at INTEGER NOT NULL) STRICT;
                    CREATE TABLE episodes(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      worktree TEXT NOT NULL, task_key TEXT NOT NULL, source TEXT NOT NULL,
                      category TEXT NOT NULL, situation TEXT NOT NULL, attempted TEXT NOT NULL,
                      failure_kind TEXT, recovery TEXT,
                      outcome TEXT NOT NULL CHECK(outcome IN ('failed','recovered','succeeded')),
                      verified INTEGER NOT NULL DEFAULT 0 CHECK(verified IN (0,1)),
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, source)) STRICT;
                    CREATE INDEX episodes_scope_task ON episodes(scope, task_key, created_at);
                    CREATE TABLE procedures(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      key TEXT NOT NULL, category TEXT NOT NULL, title TEXT NOT NULL,
                      guidance TEXT NOT NULL, trigger_terms TEXT NOT NULL, applicability TEXT NOT NULL,
                      status TEXT NOT NULL CHECK(status IN ('candidate','active','quarantined','invalidated','archived')),
                      confidence REAL NOT NULL CHECK(confidence >= 0.0 AND confidence <= 1.0),
                      verified_tasks INTEGER NOT NULL DEFAULT 0, reuse_successes INTEGER NOT NULL DEFAULT 0,
                      reuse_failures INTEGER NOT NULL DEFAULT 0, last_verified_at INTEGER NOT NULL,
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, key)) STRICT;
                    CREATE INDEX procedures_scope_status ON procedures(scope, status, updated_at);
                    CREATE TABLE procedure_evidence(scope TEXT NOT NULL, procedure_id TEXT NOT NULL,
                      source TEXT NOT NULL, task_key TEXT NOT NULL,
                      outcome TEXT NOT NULL CHECK(outcome IN ('verified','failed')),
                      created_at INTEGER NOT NULL, PRIMARY KEY(scope, procedure_id, source),
                      FOREIGN KEY(procedure_id) REFERENCES procedures(id) ON DELETE CASCADE) STRICT;
                    CREATE TABLE learning_jobs(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      work_key TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('reflect','retention')),
                      payload TEXT NOT NULL,
                      status TEXT NOT NULL CHECK(status IN ('queued','leased','deferred','completed','failed','cancelled')),
                      attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
                      lease_owner TEXT, lease_expires_at INTEGER, scope_generation INTEGER NOT NULL DEFAULT 0,
                      last_error_code TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                      UNIQUE(scope, work_key)) STRICT;
                    CREATE INDEX learning_jobs_claim ON learning_jobs(scope, status, lease_expires_at, created_at);
                    CREATE TABLE proactive_notices(scope TEXT NOT NULL, task_key TEXT NOT NULL,
                      notice_key TEXT NOT NULL, created_at INTEGER NOT NULL,
                      PRIMARY KEY(scope, task_key, notice_key)) STRICT;
                    INSERT INTO novera_migrations VALUES(1,123),(2,456),(3,789),(4,999),(5,1111);
                    PRAGMA user_version=5;''')
            server = launch(log)
            assert doctor(project) == expected
            stop(server)
            snapshot_v5, = db.parent.glob('novera.db.v5.*.db')
            assert snapshot_v5.stat().st_mode & 0o777 == 0o600
            with closing(sqlite3.connect(snapshot_v5)) as copy5:
                assert copy5.execute('PRAGMA integrity_check').fetchone() == ('ok',)
                assert copy5.execute('PRAGMA user_version').fetchone() == (5,)
                assert copy5.execute('SELECT * FROM novera_migrations').fetchall() == [(1, 123), (2, 456), (3, 789), (4, 999), (5, 1111)]
            with closing(sqlite3.connect(db)) as upgraded5:
                assert upgraded5.execute('PRAGMA user_version').fetchone() == (11,)
                tables6 = {r[0] for r in upgraded5.execute("SELECT name FROM sqlite_schema WHERE type='table'").fetchall()}
                assert {'skill_settings', 'skills', 'skill_versions', 'skill_evaluations', 'skill_companions'}.issubset(tables6)
            print('PASS: recoverable pre-upgrade v5->v10 snapshot')
            # Test v6 -> v7 upgrade snapshot
            for extra in db.parent.glob('novera.db*'):
                extra.unlink()
            db.touch(mode=0o600)
            with closing(sqlite3.connect(db)) as conn6:
                conn6.executescript('''PRAGMA journal_mode=WAL; PRAGMA application_id=0x4e4f5641;
                    CREATE TABLE novera_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;
                    CREATE TABLE generations(scope TEXT PRIMARY KEY, epoch INTEGER NOT NULL) STRICT;
                    CREATE TABLE exclusions(scope TEXT, source TEXT, PRIMARY KEY(scope,source)) STRICT;
                    CREATE TABLE pending(scope TEXT, source TEXT, fact TEXT, PRIMARY KEY(scope,source,fact)) STRICT;
                    CREATE TABLE observations(scope TEXT, source TEXT, task TEXT NOT NULL, PRIMARY KEY(scope,source)) STRICT;
                    CREATE TABLE memories(id INTEGER PRIMARY KEY, scope TEXT NOT NULL, fact TEXT NOT NULL,
                      revision INTEGER NOT NULL, body TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)),
                      UNIQUE(scope,id), UNIQUE(scope,fact,revision,body)) STRICT;
                    CREATE UNIQUE INDEX current_fact ON memories(scope,fact) WHERE active=1;
                    CREATE TABLE evidence(scope TEXT, source TEXT, memory INTEGER, PRIMARY KEY(scope,source,memory),
                      FOREIGN KEY(scope,source) REFERENCES observations(scope,source) ON DELETE CASCADE,
                      FOREIGN KEY(scope,memory) REFERENCES memories(scope,id) ON DELETE CASCADE) STRICT;
                    CREATE VIRTUAL TABLE memory_fts USING fts5(body);
                    CREATE TRIGGER index_active AFTER INSERT ON memories WHEN new.active=1 BEGIN
                      INSERT INTO memory_fts(rowid,body) VALUES(new.id,new.body); END;
                    CREATE TRIGGER deindex_old AFTER UPDATE OF active ON memories WHEN old.active=1 AND new.active=0 BEGIN
                      DELETE FROM memory_fts WHERE rowid=old.id; END;
                    CREATE TRIGGER deindex_deleted AFTER DELETE ON memories WHEN old.active=1 BEGIN
                      DELETE FROM memory_fts WHERE rowid=old.id; END;
                    CREATE TABLE projects(id TEXT PRIMARY KEY, host_project_id TEXT NOT NULL,
                      canonical_root TEXT NOT NULL, directory TEXT NOT NULL, created_at INTEGER NOT NULL,
                      UNIQUE(host_project_id, canonical_root, directory)) STRICT;
                    CREATE TABLE memory_meta(scope TEXT NOT NULL, fact TEXT NOT NULL,
                      kind TEXT NOT NULL CHECK(kind IN ('fact','preference','decision','procedure','note')),
                      origin TEXT NOT NULL CHECK(origin IN ('verified-project','explicit-user')),
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(scope, fact)) STRICT;
                    CREATE TABLE policy_revisions(scope TEXT PRIMARY KEY, revision INTEGER NOT NULL) STRICT;
                    CREATE TABLE disclosure_grants(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      purpose TEXT NOT NULL CHECK(purpose IN ('chat','reflection')),
                      destination TEXT NOT NULL, data_classes TEXT NOT NULL,
                      historical INTEGER NOT NULL CHECK(historical IN (0,1)),
                      created_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER) STRICT;
                    CREATE INDEX grants_lookup ON disclosure_grants(scope, purpose, destination, revoked_at);
                    CREATE TABLE checkpoints(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      worktree TEXT NOT NULL, session_id TEXT NOT NULL, revision INTEGER NOT NULL,
                      status TEXT NOT NULL CHECK(status IN ('open','interrupted','compacted','completed')),
                      goal TEXT NOT NULL, current_state TEXT NOT NULL, completed_work TEXT NOT NULL,
                      decisions TEXT NOT NULL, blockers TEXT NOT NULL, open_tasks TEXT NOT NULL,
                      next_steps TEXT NOT NULL, memory_refs TEXT NOT NULL, model_id TEXT,
                      resumed INTEGER NOT NULL DEFAULT 0 CHECK(resumed IN (0,1)),
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, session_id)) STRICT;
                    CREATE INDEX checkpoints_scope_worktree ON checkpoints(scope, worktree, status, updated_at);
                    CREATE TABLE import_cursors(scope TEXT PRIMARY KEY, worktree TEXT NOT NULL,
                      mode TEXT NOT NULL CHECK(mode IN ('recent','fresh','all')),
                      window_start INTEGER NOT NULL, window_end INTEGER NOT NULL, next_cursor TEXT,
                      status TEXT NOT NULL CHECK(status IN ('idle','running','paused','completed')),
                      processed_sessions INTEGER NOT NULL DEFAULT 0, skipped_sessions INTEGER NOT NULL DEFAULT 0,
                      imported_facts INTEGER NOT NULL DEFAULT 0, last_session_id TEXT, updated_at INTEGER NOT NULL) STRICT;
                    CREATE TABLE import_seen_sessions(scope TEXT NOT NULL, session_id TEXT NOT NULL,
                      outcome TEXT NOT NULL CHECK(outcome IN ('processed','skipped')),
                      processed_at INTEGER NOT NULL, PRIMARY KEY(scope, session_id)) STRICT;
                    CREATE TABLE learning_settings(scope TEXT PRIMARY KEY,
                      inference_mode TEXT NOT NULL CHECK(inference_mode IN ('auto','custom','local','offline')),
                      custom_model TEXT, paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
                      local_only_disclosure INTEGER NOT NULL DEFAULT 0 CHECK(local_only_disclosure IN (0,1)),
                      updated_at INTEGER NOT NULL) STRICT;
                    CREATE TABLE episodes(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      worktree TEXT NOT NULL, task_key TEXT NOT NULL, source TEXT NOT NULL,
                      category TEXT NOT NULL, situation TEXT NOT NULL, attempted TEXT NOT NULL,
                      failure_kind TEXT, recovery TEXT,
                      outcome TEXT NOT NULL CHECK(outcome IN ('failed','recovered','succeeded')),
                      verified INTEGER NOT NULL DEFAULT 0 CHECK(verified IN (0,1)),
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, source)) STRICT;
                    CREATE INDEX episodes_scope_task ON episodes(scope, task_key, created_at);
                    CREATE TABLE procedures(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      key TEXT NOT NULL, category TEXT NOT NULL, title TEXT NOT NULL,
                      guidance TEXT NOT NULL, trigger_terms TEXT NOT NULL, applicability TEXT NOT NULL,
                      status TEXT NOT NULL CHECK(status IN ('candidate','active','quarantined','invalidated','archived')),
                      confidence REAL NOT NULL CHECK(confidence >= 0.0 AND confidence <= 1.0),
                      verified_tasks INTEGER NOT NULL DEFAULT 0, reuse_successes INTEGER NOT NULL DEFAULT 0,
                      reuse_failures INTEGER NOT NULL DEFAULT 0, last_verified_at INTEGER NOT NULL,
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, key)) STRICT;
                    CREATE INDEX procedures_scope_status ON procedures(scope, status, updated_at);
                    CREATE TABLE procedure_evidence(scope TEXT NOT NULL, procedure_id TEXT NOT NULL,
                      source TEXT NOT NULL, task_key TEXT NOT NULL,
                      outcome TEXT NOT NULL CHECK(outcome IN ('verified','failed')),
                      created_at INTEGER NOT NULL, PRIMARY KEY(scope, procedure_id, source),
                      FOREIGN KEY(procedure_id) REFERENCES procedures(id) ON DELETE CASCADE) STRICT;
                    CREATE TABLE learning_jobs(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      work_key TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('reflect','retention')),
                      payload TEXT NOT NULL,
                      status TEXT NOT NULL CHECK(status IN ('queued','leased','deferred','completed','failed','cancelled')),
                      attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
                      lease_owner TEXT, lease_expires_at INTEGER, scope_generation INTEGER NOT NULL DEFAULT 0,
                      last_error_code TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                      UNIQUE(scope, work_key)) STRICT;
                    CREATE INDEX learning_jobs_claim ON learning_jobs(scope, status, lease_expires_at, created_at);
                    CREATE TABLE proactive_notices(scope TEXT NOT NULL, task_key TEXT NOT NULL,
                      notice_key TEXT NOT NULL, created_at INTEGER NOT NULL,
                      PRIMARY KEY(scope, task_key, notice_key)) STRICT;
                    CREATE TABLE skill_settings(scope TEXT PRIMARY KEY,
                      evolution_mode TEXT NOT NULL CHECK(evolution_mode IN ('automatic','semi-automatic','manual')),
                      updated_at INTEGER NOT NULL) STRICT;
                    CREATE TABLE skills(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      skill_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
                      status TEXT NOT NULL CHECK(status IN ('draft','active','disabled','archived')),
                      active_version INTEGER, source_procedure_id TEXT,
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, skill_id)) STRICT;
                    CREATE INDEX skills_scope_status ON skills(scope, status, updated_at);
                    CREATE TABLE skill_versions(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      skill_row_id TEXT NOT NULL, version INTEGER NOT NULL,
                      content TEXT NOT NULL, content_hash TEXT NOT NULL,
                      trigger_text TEXT NOT NULL, prerequisites TEXT NOT NULL,
                      workflow TEXT NOT NULL, exceptions TEXT NOT NULL, verification TEXT NOT NULL,
                      positive_examples TEXT NOT NULL, negative_examples TEXT NOT NULL,
                      evidence_refs TEXT NOT NULL, diff_summary TEXT NOT NULL,
                      status TEXT NOT NULL CHECK(status IN ('draft','active','superseded','rolled_back','disabled')),
                      created_at INTEGER NOT NULL, UNIQUE(scope, skill_row_id, version),
                      FOREIGN KEY(skill_row_id) REFERENCES skills(id) ON DELETE CASCADE) STRICT;
                    CREATE TABLE skill_evaluations(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      skill_row_id TEXT NOT NULL, version INTEGER NOT NULL,
                      source TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('passed','regressed')),
                      note TEXT NOT NULL, created_at INTEGER NOT NULL,
                      UNIQUE(scope, skill_row_id, version, source),
                      FOREIGN KEY(skill_row_id) REFERENCES skills(id) ON DELETE CASCADE) STRICT;
                    CREATE TABLE skill_companions(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      target_skill_id TEXT NOT NULL, target_fingerprint TEXT NOT NULL,
                      guidance TEXT NOT NULL, trigger_terms TEXT NOT NULL,
                      status TEXT NOT NULL CHECK(status IN ('active','needs_revalidation','suspended')),
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, target_skill_id)) STRICT;
                    INSERT INTO novera_migrations VALUES(1,123),(2,456),(3,789),(4,999),(5,1111),(6,2222);
                    PRAGMA user_version=6;''')
            server = launch(log)
            assert doctor(project) == expected
            stop(server)
            snapshot_v6, = db.parent.glob('novera.db.v6.*.db')
            assert snapshot_v6.stat().st_mode & 0o777 == 0o600
            with closing(sqlite3.connect(snapshot_v6)) as copy6:
                assert copy6.execute('PRAGMA integrity_check').fetchone() == ('ok',)
                assert copy6.execute('PRAGMA user_version').fetchone() == (6,)
                assert copy6.execute('SELECT * FROM novera_migrations').fetchall() == [(1, 123), (2, 456), (3, 789), (4, 999), (5, 1111), (6, 2222)]
            with closing(sqlite3.connect(db)) as upgraded6:
                assert upgraded6.execute('PRAGMA user_version').fetchone() == (11,)
                tables7 = {r[0] for r in upgraded6.execute("SELECT name FROM sqlite_schema WHERE type='table'").fetchall()}
                assert {'retrieval_metrics', 'novera_meta', 'scheduler_leases'}.issubset(tables7)
            print('PASS: recoverable pre-upgrade v6->v10 snapshot')
            # Test v7 -> v10 upgrade snapshot + explicit automatic skill_settings backfill
            for extra in db.parent.glob('novera.db*'):
                extra.unlink()
            db.touch(mode=0o600)
            with closing(sqlite3.connect(db)) as conn7:
                conn7.executescript('''PRAGMA journal_mode=WAL; PRAGMA application_id=0x4e4f5641;
                    CREATE TABLE novera_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;
                    CREATE TABLE generations(scope TEXT PRIMARY KEY, epoch INTEGER NOT NULL) STRICT;
                    CREATE TABLE exclusions(scope TEXT, source TEXT, PRIMARY KEY(scope,source)) STRICT;
                    CREATE TABLE pending(scope TEXT, source TEXT, fact TEXT, PRIMARY KEY(scope,source,fact)) STRICT;
                    CREATE TABLE observations(scope TEXT, source TEXT, task TEXT NOT NULL, PRIMARY KEY(scope,source)) STRICT;
                    CREATE TABLE memories(id INTEGER PRIMARY KEY, scope TEXT NOT NULL, fact TEXT NOT NULL,
                      revision INTEGER NOT NULL, body TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)),
                      UNIQUE(scope,id), UNIQUE(scope,fact,revision,body)) STRICT;
                    CREATE UNIQUE INDEX current_fact ON memories(scope,fact) WHERE active=1;
                    CREATE TABLE evidence(scope TEXT, source TEXT, memory INTEGER, PRIMARY KEY(scope,source,memory),
                      FOREIGN KEY(scope,source) REFERENCES observations(scope,source) ON DELETE CASCADE,
                      FOREIGN KEY(scope,memory) REFERENCES memories(scope,id) ON DELETE CASCADE) STRICT;
                    CREATE VIRTUAL TABLE memory_fts USING fts5(body);
                    CREATE TRIGGER index_active AFTER INSERT ON memories WHEN new.active=1 BEGIN
                      INSERT INTO memory_fts(rowid,body) VALUES(new.id,new.body); END;
                    CREATE TRIGGER deindex_old AFTER UPDATE OF active ON memories WHEN old.active=1 AND new.active=0 BEGIN
                      DELETE FROM memory_fts WHERE rowid=old.id; END;
                    CREATE TRIGGER deindex_deleted AFTER DELETE ON memories WHEN old.active=1 BEGIN
                      DELETE FROM memory_fts WHERE rowid=old.id; END;
                    CREATE TABLE projects(id TEXT PRIMARY KEY, host_project_id TEXT NOT NULL,
                      canonical_root TEXT NOT NULL, directory TEXT NOT NULL, created_at INTEGER NOT NULL,
                      UNIQUE(host_project_id, canonical_root, directory)) STRICT;
                    CREATE TABLE memory_meta(scope TEXT NOT NULL, fact TEXT NOT NULL,
                      kind TEXT NOT NULL CHECK(kind IN ('fact','preference','decision','procedure','note')),
                      origin TEXT NOT NULL CHECK(origin IN ('verified-project','explicit-user')),
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(scope, fact)) STRICT;
                    CREATE TABLE policy_revisions(scope TEXT PRIMARY KEY, revision INTEGER NOT NULL) STRICT;
                    CREATE TABLE disclosure_grants(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      purpose TEXT NOT NULL CHECK(purpose IN ('chat','reflection')),
                      destination TEXT NOT NULL, data_classes TEXT NOT NULL,
                      historical INTEGER NOT NULL CHECK(historical IN (0,1)),
                      created_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER) STRICT;
                    CREATE INDEX grants_lookup ON disclosure_grants(scope, purpose, destination, revoked_at);
                    CREATE TABLE checkpoints(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      worktree TEXT NOT NULL, session_id TEXT NOT NULL, revision INTEGER NOT NULL,
                      status TEXT NOT NULL CHECK(status IN ('open','interrupted','compacted','completed')),
                      goal TEXT NOT NULL, current_state TEXT NOT NULL, completed_work TEXT NOT NULL,
                      decisions TEXT NOT NULL, blockers TEXT NOT NULL, open_tasks TEXT NOT NULL,
                      next_steps TEXT NOT NULL, memory_refs TEXT NOT NULL, model_id TEXT,
                      resumed INTEGER NOT NULL DEFAULT 0 CHECK(resumed IN (0,1)),
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, session_id)) STRICT;
                    CREATE INDEX checkpoints_scope_worktree ON checkpoints(scope, worktree, status, updated_at);
                    CREATE TABLE import_cursors(scope TEXT PRIMARY KEY, worktree TEXT NOT NULL,
                      mode TEXT NOT NULL CHECK(mode IN ('recent','fresh','all')),
                      window_start INTEGER NOT NULL, window_end INTEGER NOT NULL, next_cursor TEXT,
                      status TEXT NOT NULL CHECK(status IN ('idle','running','paused','completed')),
                      processed_sessions INTEGER NOT NULL DEFAULT 0, skipped_sessions INTEGER NOT NULL DEFAULT 0,
                      imported_facts INTEGER NOT NULL DEFAULT 0, last_session_id TEXT, updated_at INTEGER NOT NULL) STRICT;
                    CREATE TABLE import_seen_sessions(scope TEXT NOT NULL, session_id TEXT NOT NULL,
                      outcome TEXT NOT NULL CHECK(outcome IN ('processed','skipped')),
                      processed_at INTEGER NOT NULL, PRIMARY KEY(scope, session_id)) STRICT;
                    CREATE TABLE learning_settings(scope TEXT PRIMARY KEY,
                      inference_mode TEXT NOT NULL CHECK(inference_mode IN ('auto','custom','local','offline')),
                      custom_model TEXT, paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
                      local_only_disclosure INTEGER NOT NULL DEFAULT 0 CHECK(local_only_disclosure IN (0,1)),
                      updated_at INTEGER NOT NULL) STRICT;
                    CREATE TABLE episodes(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      worktree TEXT NOT NULL, task_key TEXT NOT NULL, source TEXT NOT NULL,
                      category TEXT NOT NULL, situation TEXT NOT NULL, attempted TEXT NOT NULL,
                      failure_kind TEXT, recovery TEXT,
                      outcome TEXT NOT NULL CHECK(outcome IN ('failed','recovered','succeeded')),
                      verified INTEGER NOT NULL DEFAULT 0 CHECK(verified IN (0,1)),
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, source)) STRICT;
                    CREATE INDEX episodes_scope_task ON episodes(scope, task_key, created_at);
                    CREATE TABLE procedures(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      key TEXT NOT NULL, category TEXT NOT NULL, title TEXT NOT NULL,
                      guidance TEXT NOT NULL, trigger_terms TEXT NOT NULL, applicability TEXT NOT NULL,
                      status TEXT NOT NULL CHECK(status IN ('candidate','active','quarantined','invalidated','archived')),
                      confidence REAL NOT NULL CHECK(confidence >= 0.0 AND confidence <= 1.0),
                      verified_tasks INTEGER NOT NULL DEFAULT 0, reuse_successes INTEGER NOT NULL DEFAULT 0,
                      reuse_failures INTEGER NOT NULL DEFAULT 0, last_verified_at INTEGER NOT NULL,
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, key)) STRICT;
                    CREATE INDEX procedures_scope_status ON procedures(scope, status, updated_at);
                    CREATE TABLE procedure_evidence(scope TEXT NOT NULL, procedure_id TEXT NOT NULL,
                      source TEXT NOT NULL, task_key TEXT NOT NULL,
                      outcome TEXT NOT NULL CHECK(outcome IN ('verified','failed')),
                      created_at INTEGER NOT NULL, PRIMARY KEY(scope, procedure_id, source),
                      FOREIGN KEY(procedure_id) REFERENCES procedures(id) ON DELETE CASCADE) STRICT;
                    CREATE TABLE learning_jobs(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      work_key TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('reflect','retention')),
                      payload TEXT NOT NULL,
                      status TEXT NOT NULL CHECK(status IN ('queued','leased','deferred','completed','failed','cancelled')),
                      attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
                      lease_owner TEXT, lease_expires_at INTEGER, scope_generation INTEGER NOT NULL DEFAULT 0,
                      last_error_code TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                      UNIQUE(scope, work_key)) STRICT;
                    CREATE INDEX learning_jobs_claim ON learning_jobs(scope, status, lease_expires_at, created_at);
                    CREATE TABLE proactive_notices(scope TEXT NOT NULL, task_key TEXT NOT NULL,
                      notice_key TEXT NOT NULL, created_at INTEGER NOT NULL,
                      PRIMARY KEY(scope, task_key, notice_key)) STRICT;
                    CREATE TABLE skill_settings(scope TEXT PRIMARY KEY,
                      evolution_mode TEXT NOT NULL CHECK(evolution_mode IN ('automatic','semi-automatic','manual')),
                      updated_at INTEGER NOT NULL) STRICT;
                    CREATE TABLE skills(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      skill_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
                      status TEXT NOT NULL CHECK(status IN ('draft','active','disabled','archived')),
                      active_version INTEGER, source_procedure_id TEXT,
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, skill_id)) STRICT;
                    CREATE INDEX skills_scope_status ON skills(scope, status, updated_at);
                    CREATE TABLE skill_versions(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      skill_row_id TEXT NOT NULL, version INTEGER NOT NULL,
                      content TEXT NOT NULL, content_hash TEXT NOT NULL,
                      trigger_text TEXT NOT NULL, prerequisites TEXT NOT NULL,
                      workflow TEXT NOT NULL, exceptions TEXT NOT NULL, verification TEXT NOT NULL,
                      positive_examples TEXT NOT NULL, negative_examples TEXT NOT NULL,
                      evidence_refs TEXT NOT NULL, diff_summary TEXT NOT NULL,
                      status TEXT NOT NULL CHECK(status IN ('draft','active','superseded','rolled_back','disabled')),
                      created_at INTEGER NOT NULL, UNIQUE(scope, skill_row_id, version),
                      FOREIGN KEY(skill_row_id) REFERENCES skills(id) ON DELETE CASCADE) STRICT;
                    CREATE TABLE skill_evaluations(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      skill_row_id TEXT NOT NULL, version INTEGER NOT NULL,
                      source TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('passed','regressed')),
                      note TEXT NOT NULL, created_at INTEGER NOT NULL,
                      UNIQUE(scope, skill_row_id, version, source),
                      FOREIGN KEY(skill_row_id) REFERENCES skills(id) ON DELETE CASCADE) STRICT;
                    CREATE TABLE skill_companions(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      target_skill_id TEXT NOT NULL, target_fingerprint TEXT NOT NULL,
                      guidance TEXT NOT NULL, trigger_terms TEXT NOT NULL,
                      status TEXT NOT NULL CHECK(status IN ('active','needs_revalidation','suspended')),
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, target_skill_id)) STRICT;
                    CREATE TABLE retrieval_metrics(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
                      day_bucket TEXT NOT NULL, latency_ms INTEGER NOT NULL,
                      injected INTEGER NOT NULL CHECK(injected IN (0,1)),
                      skipped_slow INTEGER NOT NULL DEFAULT 0 CHECK(skipped_slow IN (0,1)),
                      estimated_tokens INTEGER NOT NULL DEFAULT 0,
                      item_count INTEGER NOT NULL DEFAULT 0,
                      has_handoff INTEGER NOT NULL DEFAULT 0 CHECK(has_handoff IN (0,1)),
                      has_suggestion INTEGER NOT NULL DEFAULT 0 CHECK(has_suggestion IN (0,1)),
                      has_graphify INTEGER NOT NULL DEFAULT 0 CHECK(has_graphify IN (0,1)),
                      created_at INTEGER NOT NULL) STRICT;
                    CREATE INDEX retrieval_metrics_scope_day ON retrieval_metrics(scope, day_bucket, created_at);
                    INSERT INTO projects(id, host_project_id, canonical_root, directory, created_at)
                      VALUES('11111111-1111-4111-8111-111111111111','legacy-proj','/tmp/legacy','/tmp/legacy',1000);
                    INSERT INTO novera_migrations VALUES(1,123),(2,456),(3,789),(4,999),(5,1111),(6,2222),(7,3333);
                    PRAGMA user_version=7;''')
            server = launch(log)
            assert doctor(project) == expected
            stop(server)
            snapshot_v7, = db.parent.glob('novera.db.v7.*.db')
            assert snapshot_v7.stat().st_mode & 0o777 == 0o600
            with closing(sqlite3.connect(snapshot_v7)) as copy7:
                assert copy7.execute('PRAGMA integrity_check').fetchone() == ('ok',)
                assert copy7.execute('PRAGMA user_version').fetchone() == (7,)
                assert copy7.execute('SELECT * FROM novera_migrations').fetchall() == [
                    (1, 123), (2, 456), (3, 789), (4, 999), (5, 1111), (6, 2222), (7, 3333)
                ]
            with closing(sqlite3.connect(db)) as upgraded7:
                assert upgraded7.execute('PRAGMA user_version').fetchone() == (11,)
                tables8 = {r[0] for r in upgraded7.execute("SELECT name FROM sqlite_schema WHERE type='table'").fetchall()}
                assert {'novera_meta', 'scheduler_leases'}.issubset(tables8)
                assert upgraded7.execute(
                    "SELECT evolution_mode FROM skill_settings WHERE scope='11111111-1111-4111-8111-111111111111'"
                ).fetchone() == ('automatic',)
            print('PASS: recoverable pre-upgrade v7->v10 snapshot and explicit skill_settings backfill')
            # Build a real historical database from the frozen first nine migrations.
            v9 = subprocess.check_output(['node', '--input-type=module', '-e',
                "import { MIGRATIONS } from './dist/storage/schema.js'; console.log(JSON.stringify(MIGRATIONS.slice(0,9)))"],
                cwd=repo, env=env, text=True)
            db.unlink()
            with closing(sqlite3.connect(db)) as old:
                db.chmod(0o600)
                old.executescript('PRAGMA application_id=0x4e4f5641; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;')
                for number, migration in enumerate(json.loads(v9), start=1):
                    old.executescript(migration)
                    old.execute('INSERT INTO novera_migrations VALUES(?,1000)', (number,))
                old.executescript("""PRAGMA user_version=9;
                    INSERT INTO memories VALUES(1,'global','f',1,'cedar',1);
                    INSERT INTO observations VALUES('global','source','task');
                    INSERT INTO evidence VALUES('global','source',1);
                    INSERT INTO restore_exclusions VALUES('global','excluded','f',1);""")
            server = launch(log)
            assert doctor(project) == expected
            stop(server)
            snapshot_v9, = db.parent.glob('novera.db.v9.*.db')
            assert snapshot_v9.stat().st_mode & 0o777 == 0o600
            for path, schema in [(snapshot_v9, 9), (db, 11)]:
                with closing(sqlite3.connect(path)) as conn:
                    assert conn.execute('PRAGMA user_version').fetchone() == (schema,)
                    assert conn.execute('PRAGMA integrity_check').fetchone() == ('ok',)
                    assert conn.execute('PRAGMA foreign_key_check').fetchall() == []
                    assert conn.execute('SELECT version FROM novera_migrations ORDER BY version').fetchall() == [(n,) for n in range(1, schema + 1)]
                    assert conn.execute("SELECT count(*) FROM sqlite_schema WHERE name='admission_events'").fetchone() == (int(schema >= 10),)
                    assert conn.execute("SELECT count(*) FROM memory_fts WHERE memory_fts MATCH 'cedar'").fetchone() == (1,)
                    assert conn.execute('SELECT * FROM evidence').fetchall() == [('global', 'source', 1)]
                    assert conn.execute('SELECT content_sha256 FROM restore_exclusions').fetchone() == ('excluded',)
            print('PASS: recoverable pre-upgrade v9->v10 snapshot with evidence, FTS and exclusions')
            check_canaries(home, trace, db)
            print('PASS: no synthetic markers in database files, trace, host log, logs or skills')
            if 'model' in trace.read_text():
                raise AssertionError('Unexpected model context hook')
            print('PASS: location reload and zero model context callbacks')
        except Exception:
            print(trace.read_text(), [s[-300:] for s in (home / 'log').read_text().splitlines() if 'plugin' in s.lower()][-12:])
            raise
        finally:
            stop(tui)
            stop(server)
            os.close(fd)
            os.close(slave)
