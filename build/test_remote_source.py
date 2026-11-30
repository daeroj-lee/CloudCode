import importlib.util
import pathlib
import tempfile
import unittest
import uuid
from unittest.mock import patch

spec=importlib.util.spec_from_file_location("remote_source", pathlib.Path(__file__).resolve().parents[1]/"src-tauri/src/remote_source.py")
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

class RemoteSourceTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=pathlib.Path(self.temp.name).resolve()/"repository with spaces";self.root.mkdir()
        m.git(self.root,["init","--initial-branch=main"])
        m.git(self.root,["config","user.name","Fixture"]);m.git(self.root,["config","user.email","fixture@example.invalid"])
        (self.root/"file.txt").write_text("original\n")
        m.git(self.root,["add","file.txt"]);m.git(self.root,["commit","-m","Initial"])
    def read(self,action,**args):
        return m.handle(dict(root=str(self.root),request=dict(action=action,**args),phase="read"))
    def run_action(self,action,**args):
        data=dict(root=str(self.root),request=dict(action=action,**args),phase="preview")
        preview=m.handle(data);data.update(phase="execute",snapshot=preview["snapshot"])
        return m.handle(data)
    def test_status_stage_commit_and_primary_tree_isolation(self):
        (self.root/"new.txt").write_text("new\n")
        self.assertIn("+new",self.read("diff",file="new.txt")["output"])
        self.run_action("stage",file="new.txt");self.run_action("commit",message="Second")
        self.assertEqual(self.read("status")["files"],[])
    def test_approval_state_changes_are_rejected(self):
        (self.root/"file.txt").write_text("one")
        data=dict(root=str(self.root),request=dict(action="stage",file="file.txt"),phase="preview")
        preview=m.handle(data);(self.root/"file.txt").write_text("two")
        data.update(phase="execute",snapshot=preview["snapshot"])
        with self.assertRaisesRegex(ValueError,"changed after preview"):m.handle(data)
    def test_diff_pagination_binary_and_large_file(self):
        (self.root/"file.txt").write_text("".join("line"+str(n)+"\n" for n in range(600)))
        first=self.read("diff",file="file.txt",lineStart=1,lineEnd=100)
        self.assertIn(m.NOTICE,first["output"])
        self.assertEqual(self.read("diff",file="file.txt",lineStart=101,lineEnd=200,snapshot=first["snapshot"])["lineStart"],101)
        (self.root/"file.txt").write_text("different")
        with self.assertRaisesRegex(ValueError,"changed between pages"):self.read("diff",file="file.txt",snapshot=first["snapshot"])
        (self.root/"binary.dat").write_bytes(b"\x00\xff\x01")
        self.assertTrue(self.read("diff",file="binary.dat")["binary"])
        (self.root/"large.txt").write_bytes(b"x"*(3*1024*1024))
        self.assertTrue(self.read("diff",file="large.txt")["largeFile"])
    def test_dirty_checkout_and_stash_retained(self):
        (self.root/"file.txt").write_text("dirty")
        with self.assertRaisesRegex(ValueError,"Dirty"):self.run_action("checkout",branch="main")
        self.run_action("stash_save",message="Preserve")
        oid=self.read("stash_list")["output"].split()[0]
        self.run_action("stash_apply",branch=oid)
        self.assertIn(oid,self.read("stash_list")["output"])
    def test_worktree_registration_recovery_and_cleanup(self):
        task=str(uuid.uuid4());result=self.run_action("worktree",taskId=task)
        path=pathlib.Path(result["path"])
        self.assertEqual(self.read("status")["files"],[])
        args=dict(taskId=task,managedRoot=str(path),managedBranch=result["branch"])
        self.run_action("worktree_verify",**args)
        (path/"file.txt").write_text("isolated")
        self.assertEqual((self.root/"file.txt").read_text(),"original\n")
        with self.assertRaisesRegex(ValueError,"uncommitted"):self.run_action("worktree_cleanup",**args)
        (path/"file.txt").write_text("original\n")
        self.run_action("worktree_cleanup",**args)
        self.assertFalse(path.exists());self.assertIn(result["branch"],m.git(self.root,["branch","--list"]))
        with self.assertRaises(FileNotFoundError):self.run_action("worktree_verify",**args)
    def test_cleanup_preserves_ignored_files(self):
        task=str(uuid.uuid4());result=self.run_action("worktree",taskId=task);path=pathlib.Path(result["path"])
        exclude=m.common(path)/"info/exclude";exclude.write_text(exclude.read_text()+"\nprivate.tmp\n");(path/"private.tmp").write_text("preserve")
        with self.assertRaisesRegex(ValueError,"ignored files"):self.run_action("worktree_cleanup",taskId=task,managedRoot=str(path),managedBranch=result["branch"])
        self.assertEqual((path/"private.tmp").read_text(),"preserve")
    def test_unapproved_injection_and_profile_unbound_network_rejected(self):
        with self.assertRaisesRegex(ValueError,"approved"):self.read("commit",message="unsafe")
        for file in ("../outside",".git/config","--all",".cloudcode/worktrees/task"):
            with self.assertRaises(ValueError):self.read("diff",file=file)
        with self.assertRaisesRegex(ValueError,"exact connection"):self.run_action("fetch")
        with patch.dict(m.os.environ,{"GH_TOKEN":"fake","GIT_ASKPASS":"bad"}):
            env=m.environment();self.assertNotIn("GH_TOKEN",env);self.assertEqual(env["GIT_ASKPASS"],"")
    def test_remote_network_uses_fixed_origin_and_safe_flags(self):
        binding=dict(forgeHost="github.com",repository="company/repository")
        m.git(self.root,["remote","add","origin","git@github.com:company/repository.git"])
        real=m.git;commands=[]
        def git(root,args):
            if "fetch" in args or "pull" in args or "push" in args:commands.append(args);return ""
            return real(root,args)
        with patch.object(m,"git",side_effect=git):
            for action in ("fetch","pull","push"):
                data=dict(root=str(self.root),binding=binding,request=dict(action=action),phase="preview")
                preview=m.handle(data);data.update(phase="execute",snapshot=preview["snapshot"]);m.handle(data)
        self.assertEqual(len(commands),3)
        self.assertIn("--ff-only",commands[1]);self.assertTrue(all(not any(a.startswith("--force") for a in args) for args in commands))
        m.git(self.root,["remote","set-url","origin","git@github.com:other/repository.git"])
        data=dict(root=str(self.root),binding=binding,request=dict(action="fetch"),phase="preview")
        preview=m.handle(data);data.update(phase="execute",snapshot=preview["snapshot"])
        with self.assertRaisesRegex(ValueError,"origin changed"):m.handle(data)

if __name__=="__main__":unittest.main()
