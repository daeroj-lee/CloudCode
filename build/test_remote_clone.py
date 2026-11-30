import importlib.util
import pathlib
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("remote_clone", pathlib.Path(__file__).resolve().parents[1] / "src-tauri/src/remote_clone.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

class RemoteCloneTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.request = dict(root=self.temp.name, host="github.com", repository="company/project", branch="main", folder="clone")
    def executor(self, args, cwd, env, deadline=120):
        self.assertEqual(env["GIT_TERMINAL_PROMPT"], "0")
        self.assertNotIn("GH_TOKEN", env)
        if "--version" in args:
            return "git version 2.55.0"
        if "ls-remote" in args:
            self.assertIn("git@github.com:company/project.git", args)
            return "abc refs/heads/main"
        if "clone" in args:
            self.assertIn("--no-checkout", args)
            return ""
        return ""
    def test_clone_uses_structured_arguments_and_remote_keys(self):
        with patch.object(module, "execute", side_effect=self.executor):
            result = module.clone(self.request)
        self.assertEqual(result["path"], str((pathlib.Path(self.temp.name) / "clone").resolve()))
    def test_existing_directory_and_symlink_are_not_overwritten(self):
        path = pathlib.Path(self.temp.name) / "clone"
        path.mkdir()
        (path / "evidence").write_text("keep")
        with patch.object(module, "execute") as run, self.assertRaises(ValueError):
            module.clone(self.request)
        run.assert_not_called()
        self.assertEqual((path / "evidence").read_text(), "keep")
    def test_injections_are_rejected_before_git(self):
        for key, value in [("folder", "../escape"), ("branch", "main;touch bad"), ("repository", "../project"), ("host", "bad;host")]:
            with patch.object(module, "execute") as run, self.assertRaises(ValueError):
                module.clone(dict(self.request, **{key:value}))
            run.assert_not_called()
    def test_failure_retains_partial_destination(self):
        def execute(args, cwd, env, deadline=120):
            if "clone" in args:
                raise ValueError("failed")
            return self.executor(args, cwd, env, deadline)
        with patch.object(module, "execute", side_effect=execute), self.assertRaises(ValueError):
            module.clone(self.request)
        self.assertTrue((pathlib.Path(self.temp.name) / "clone").is_dir())

if __name__ == "__main__":
    unittest.main()
