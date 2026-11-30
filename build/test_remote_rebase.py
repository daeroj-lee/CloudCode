import importlib.util,pathlib,tempfile,unittest,uuid
root=pathlib.Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('remote_rebase',root/'src-tauri/src/remote_source.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);exec((root/'src-tauri/src/remote_rebase.py').read_text(encoding='utf-8'),m.__dict__)
class RebaseTests(unittest.TestCase):
 def setUp(self):
  self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup);self.root=pathlib.Path(self.temp.name).resolve();m.git(self.root,['init','--initial-branch=main']);m.git(self.root,['config','user.name','Fixture']);m.git(self.root,['config','user.email','fixture@example.invalid']);self.commit('base','base','Base');self.base=m.git(self.root,['rev-parse','HEAD']).strip();m.git(self.root,['update-ref','refs/remotes/origin/main',self.base]);m.git(self.root,['checkout','-b','feature'])
  for i in range(3):self.commit('file'+str(i),'value'+str(i),'Commit '+str(i))
 def commit(self,path,value,title):
  (self.root/path).write_text(value);m.git(self.root,['add','--',path]);m.git(self.root,['commit','--no-gpg-sign','-m',title])
 def rpc(self,action,data,id):return m.handle(dict(root=str(self.root),action=action,id=id,data=data))
 def test_reorder_reword_fixup_and_recovery_reference(self):
  id=str(uuid.uuid4());preview=self.rpc('preview',dict(base=self.base),id);steps=[dict(oid=c['oid'],action='pick',message=None) for c in preview['commits']];steps[0],steps[1]=steps[1],steps[0];steps[1].update(action='reword',message='Reviewed title');steps[2]['action']='fixup';result=self.rpc('apply',dict(preview=preview,steps=steps),id);self.assertEqual(result['status'],'completed');self.assertIn('Reviewed title',m.git(self.root,['log','--format=%s']));self.assertEqual(m.git(self.root,['rev-parse',result['recoveryRef']]).strip(),preview['head'])
 def test_rejects_published_commits_and_injected_plan(self):
  preview=m.rebase_inspect(self.root,self.base);steps=[dict(oid=c['oid'],action='pick') for c in preview['commits']];steps[0]['action']='exec'
  with self.assertRaises(ValueError):m.rebase_validate(steps,preview['commits'])
  m.git(self.root,['update-ref','refs/remotes/origin/published',preview['head']])
  with self.assertRaisesRegex(ValueError,'reachable'):m.rebase_inspect(self.root,self.base)
 def test_stale_preview_leaves_branch_unchanged(self):
  id=str(uuid.uuid4());preview=m.rebase_inspect(self.root,self.base);self.commit('new','new','New');head=m.git(self.root,['rev-parse','HEAD'])
  with self.assertRaisesRegex(ValueError,'changed'):self.rpc('apply',dict(preview=preview,steps=[]),id)
  self.assertEqual(m.git(self.root,['rev-parse','HEAD']),head)
if __name__=='__main__':unittest.main()
