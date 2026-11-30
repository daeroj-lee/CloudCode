import importlib.util,json,pathlib,tempfile,unittest
spec=importlib.util.spec_from_file_location('reconcile',pathlib.Path(__file__).with_name('reconcile-native-data.py'));m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class Keys:
 instances=[]
 def __init__(self,target):self.created=[];self.rolled=False;self.instances.append(self)
 def put(self,identity,secret):self.created.append(identity)
 def rollback(self):self.rolled=True
class Tests(unittest.TestCase):
 def fixture(self,base):
  old=base/'old';native=base/'native';old.mkdir();native.mkdir()
  m.write(old/'workspace-storage.json',{'cloudcode-workspaces-v1':json.dumps([{'id':'default','name':'Project','kind':'local','path':''}]),'cloudcode-workspace-files-v2':json.dumps({'workspaces':{'default':{'files':[{'name':'a.txt','content':'source file'}]}}}),'cloudcode-selected-agent-v1':'agency-code-reviewer','cloudcode-custom-skills-v1':json.dumps([{'tag':'review','prompt':'Original review'}])})
  m.write(old/'workspaces/default/chats.json',[{'id':'main','title':'Old chat'}]);m.write(old/'workspaces/default/chats/main.json',{'messages':[{'role':'user','content':'Old question'}]})
  m.write(old/'issue-tasks/task.json',{'id':'12345678-1234-4123-8123-123456789abc','workspaceId':'default','branch':'cloudcode/issue-7-old','executionHost':'mini','token':'NEVER EXPOSE THIS'})
  m.legacy.migrate(old,native,lambda _: {'providers':[],'unavailable':[]},Keys)
  return old,native
 def test_additive_reconciliation_preserves_edits_and_is_repeatable(self):
  with tempfile.TemporaryDirectory() as d:
   old,native=self.fixture(pathlib.Path(d));report=m.load(native/'legacy-import.json');wid=report['workspaceMap']['default'];(native/'imported-workspaces'/wid/'a.txt').write_text('native edited',encoding='utf-8')
   m.write(old/'workspaces/default/chats/main.json',{'messages':[{'role':'user','content':'Changed legacy question'}]});before=m.legacy.inventory(old)
   m.reconcile(old,native,lambda _:{'providers':[],'unavailable':[]},Keys)
   self.assertEqual((native/'imported-workspaces'/wid/'a.txt').read_text(),'native edited');self.assertEqual(m.legacy.inventory(old),before)
   self.assertEqual(m.load(native/'agent-context.json')['defaults']['agent'],'agency-code-reviewer');self.assertEqual(m.load(native/'agent-context.json')['skills'][0]['tag'],'review')
   self.assertNotIn('NEVER EXPOSE THIS',json.dumps(m.load(native/'recovered-tasks.json')))
   self.assertTrue(any('Recovered:' in m.load(p)['title'] for p in (native/'chats'/wid).glob('*.json')))
   counts=(len(list((native/'runs').glob('*.json'))),len(list((native/'chats'/wid).glob('*.json'))),len(m.load(native/'profile.json')['workspaces']))
   m.reconcile(old,native,lambda _:{'providers':[],'unavailable':[]},Keys)
   self.assertEqual(counts,(len(list((native/'runs').glob('*.json'))),len(list((native/'chats'/wid).glob('*.json'))),len(m.load(native/'profile.json')['workspaces'])))
 def test_failure_preserves_profile_and_rolls_back_only_new_keys(self):
  with tempfile.TemporaryDirectory() as d:
   old,native=self.fixture(pathlib.Path(d));settings=m.load(old/'workspace-storage.json');settings['cloudcode-custom-skills-v1']=json.dumps([{'tag':'bad tag','prompt':'invalid'}]);m.write(old/'workspace-storage.json',settings);before=m.legacy.inventory(native)
   with self.assertRaises(ValueError):m.reconcile(old,native,lambda _:{'providers':[{'service':'groq','key':'fixture-only'}],'unavailable':[]},Keys)
   self.assertEqual(before,m.legacy.inventory(native));self.assertTrue(Keys.instances[-1].rolled)
 def test_native_custom_skill_and_defaults_are_not_overwritten(self):
  with tempfile.TemporaryDirectory() as d:
   old,native=self.fixture(pathlib.Path(d));m.reconcile(old,native,lambda _:{'providers':[],'unavailable':[]},Keys);config=m.load(native/'agent-context.json');config['skills'][0]['prompt']='Native edited';config['defaults']['agent']='agency-secops';m.write(native/'agent-context.json',config)
   m.reconcile(old,native,lambda _:{'providers':[],'unavailable':[]},Keys);self.assertEqual(config,m.load(native/'agent-context.json'))
if __name__=='__main__':unittest.main()
