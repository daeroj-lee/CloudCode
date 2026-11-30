import importlib.util, json, pathlib, tempfile, unittest, uuid
spec=importlib.util.spec_from_file_location('migration',pathlib.Path(__file__).with_name('migrate-legacy-data.py'));m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class FakeCredentials:
    instances=[]
    def __init__(self,target):self.saved=[];self.rolled=False;self.instances.append(self)
    def put(self,identity,secret):self.saved.append((identity,secret))
    def rollback(self):self.rolled=True
class MigrationTests(unittest.TestCase):
    def setup_data(self,root):
        source=root/'old';target=root/'native';source.mkdir();target.mkdir()
        m.write(source/'workspace-storage.json',{'cloudcode-workspaces-v1':json.dumps([{'id':'default','name':'Project','kind':'local','path':''},{'id':'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee','name':'Remote','kind':'ssh','host':'mini','path':'~/project'}]),'cloudcode-workspace-files-v2':json.dumps({'workspaces':{'default':{'files':[{'name':'src/main.txt','content':'Original file'}]}}})})
        m.write(source/'workspaces/default/chats.json',[{'id':'main','title':'Old topic'}]);m.write(source/'workspaces/default/chats/main.json',{'messages':[{'role':'user','content':'Old prompt'},{'role':'assistant','content':'Old answer'}]})
        existing={'id':str(uuid.uuid4()),'name':'Signed in Codex','kind':'codex','baseUrl':'','model':'selected'};m.write(target/'providers.json',[existing]);m.write(target/'profile.json',{'schemaVersion':1,'workspaces':[],'preferences':{}})
        return source,target,existing
    def test_merge_is_idempotent_and_preserves_accounts_and_originals(self):
        with tempfile.TemporaryDirectory() as directory:
            source,target,existing=self.setup_data(pathlib.Path(directory));before=m.inventory(source)
            report=m.migrate(source,target,lambda _: {'providers':[{'service':'groq','key':'PRIVATE_TEST_SECRET'}],'unavailable':[]},FakeCredentials)
            self.assertEqual(report['messages'],2);self.assertEqual(report['workspaces'],2);self.assertEqual(m.inventory(source),before)
            self.assertIn(existing,m.load(target/'providers.json'));self.assertEqual(m.migrate(source,target)['status'],'already imported')
            marker=m.load(target/'legacy-import.json');wid=marker['workspaceMap']['default'];self.assertEqual((target/'imported-workspaces'/wid/'src/main.txt').read_text(),'Original file')
            run=m.load(next((target/'runs').glob('*.json')));self.assertEqual(run['status'],'completed');self.assertEqual(run['messages'][2]['content'],'Old answer')
            self.assertEqual(len(marker['sshWorkspaces']),1)
            self.assertFalse(any(b'PRIVATE_TEST_SECRET' in p.read_bytes() for p in target.rglob('*') if p.is_file()))
    def test_failure_rolls_back_new_keys_and_preserves_native_profile(self):
        with tempfile.TemporaryDirectory() as directory:
            source,target,_=self.setup_data(pathlib.Path(directory));before=m.inventory(target)
            (source/'memory').mkdir();(source/'memory/bad.md').write_text('bad')
            with self.assertRaises(ValueError):m.migrate(source,target,lambda _: {'providers':[{'service':'groq','key':'PRIVATE_TEST_SECRET'}],'unavailable':[]},FakeCredentials)
            self.assertTrue(FakeCredentials.instances[-1].rolled);self.assertEqual(m.inventory(target),before)
    def test_unsafe_files_do_not_escape_staging(self):
        with tempfile.TemporaryDirectory() as directory:
            source,target,_=self.setup_data(pathlib.Path(directory));settings=m.load(source/'workspace-storage.json');settings['cloudcode-workspace-files-v2']=json.dumps({'workspaces':{'default':{'files':[{'name':'../escape','content':'bad'}]}}});m.write(source/'workspace-storage.json',settings)
            with self.assertRaises(ValueError):m.migrate(source,target,lambda _: {'providers':[],'unavailable':[]},FakeCredentials)
            self.assertFalse((pathlib.Path(directory)/'escape').exists())
    def test_sqlite_backup_preserves_wal_commits(self):
        with tempfile.TemporaryDirectory() as directory:
            root=pathlib.Path(directory);source=root/'source.sqlite';destination=root/'copy.sqlite'
            connection=m.sqlite3.connect(source);connection.execute('pragma journal_mode=wal');connection.execute('create table sample(value integer)');connection.execute('insert into sample values (42)');connection.commit()
            m.copy_tree(source,destination,sqlite=True)
            with m.closing(m.sqlite3.connect(destination)) as copy:self.assertEqual(copy.execute('select value from sample').fetchone()[0],42)
            connection.close()
if __name__=='__main__':unittest.main()
