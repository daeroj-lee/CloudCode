import hashlib,json,pathlib,subprocess,sys,tempfile,unittest
RUNNER=pathlib.Path(__file__).resolve().parents[1]/'src-tauri/src/remote_ide.py'
class RemoteIdeTests(unittest.TestCase):
 def setUp(self):
  self.temp=tempfile.TemporaryDirectory();self.root=pathlib.Path(self.temp.name);(self.root/'file.txt').write_text('original',encoding='utf-8')
 def tearDown(self): self.temp.cleanup()
 def call(self,operation,path='',**values):
  result=subprocess.run([sys.executable,str(RUNNER)],input=json.dumps(dict(root=str(self.root),operation=operation,path=path,**values)),text=True,capture_output=True,encoding='utf-8')
  return result,json.loads(result.stdout) if result.returncode==0 else None
 def test_read_write_and_conflict_preserve_draft_target(self):
  result,file=self.call('read','file.txt');self.assertEqual(result.returncode,0,result.stderr)
  result,saved=self.call('write','file.txt',content='edited',expected=file['fingerprint']);self.assertEqual(result.returncode,0,result.stderr);self.assertEqual(saved['content'],'edited')
  result,_=self.call('write','file.txt',content='stale',expected=file['fingerprint']);self.assertNotEqual(result.returncode,0);self.assertEqual((self.root/'file.txt').read_text(),'edited')
 def test_escape_and_binary_rejected(self):
  for path in ['../outside','/outside','folder/../../outside','bad\\file']:
   result,_=self.call('read',path);self.assertNotEqual(result.returncode,0)
  (self.root/'binary').write_bytes(b'zero\x00byte');result,_=self.call('read','binary');self.assertNotEqual(result.returncode,0)
 def test_tree_excludes_build_recursion_and_bounds_entries(self):
  (self.root/'node_modules').mkdir();(self.root/'node_modules/hidden').write_text('ignored');(self.root/'nested').mkdir();(self.root/'nested/visible').write_text('visible')
  result,tree=self.call('tree');self.assertEqual(result.returncode,0,result.stderr);paths=[e['path'] for e in tree['entries']];self.assertIn('nested/visible',paths);self.assertNotIn('node_modules/hidden',paths)
 def test_missing_parent_and_large_files_preserved(self):
  result,_=self.call('write','missing/file',content='data',expected='missing');self.assertNotEqual(result.returncode,0)
  (self.root/'large').write_bytes(b'a'*(2*1024*1024+1));result,_=self.call('read','large');self.assertNotEqual(result.returncode,0)
if __name__=='__main__':unittest.main()
