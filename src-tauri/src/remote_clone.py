import json
import os
import pathlib
import re
import selectors
import signal
import subprocess
import sys
import time

LIMIT = 16000

def execute(args, cwd, env, deadline=120):
    child = subprocess.Popen(args, cwd=str(cwd), env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    def stop(*unused):
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    previous = {}
    for number in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        previous[number] = signal.signal(number, lambda *args: (stop(), sys.exit(130)))
    selector = selectors.DefaultSelector()
    selector.register(child.stdout, selectors.EVENT_READ)
    selector.register(child.stderr, selectors.EVENT_READ)
    output = bytearray()
    end = time.monotonic() + deadline
    try:
        while selector.get_map():
            if time.monotonic() >= end:
                raise ValueError("Remote Git timed out. Partial files were preserved.")
            for key, unused in selector.select(0.1):
                data = os.read(key.fileobj.fileno(), 4096)
                if data:
                    if key.fileobj is child.stdout:
                        output.extend(data[:max(0, LIMIT - len(output))])
                else:
                    selector.unregister(key.fileobj)
        if child.wait(timeout=2):
            raise ValueError("Remote Git failed. Check the remote SSH key, repository permission, branch, and trusted forge host key. Local tokens were not forwarded.")
        return output.decode("utf-8", errors="replace").strip()
    finally:
        stop()
        child.wait(timeout=2)
        selector.close()
        for number, handler in previous.items():
            signal.signal(number, handler)

def clone(request):
    root = pathlib.Path(request["root"])
    if not root.is_absolute():
        raise ValueError("An absolute remote parent folder is required.")
    root = root.resolve(strict=True)
    if not root.is_dir():
        raise ValueError("Remote parent is not a directory.")
    host, repo, branch, folder = (request[key] for key in ("host", "repository", "branch", "folder"))
    if not re.fullmatch(r"[a-z0-9][a-z0-9.-]*", host) or ".." in host:
        raise ValueError("Invalid forge hostname.")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+", repo) or any(part in (".", "..") for part in repo.split("/")):
        raise ValueError("Invalid repository.")
    if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}", branch) or ".." in branch or "//" in branch or branch.endswith(("/", ".", ".lock")):
        raise ValueError("Invalid branch.")
    if not re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_.-]{0,79}", folder) or folder.endswith("."):
        raise ValueError("Invalid folder name.")
    destination = root / folder
    if destination.exists() or destination.is_symlink():
        raise ValueError("Destination exists. Choose a new folder; existing files were preserved.")
    env = {key: value for key, value in os.environ.items() if not key.startswith(("GIT_", "GH_", "GLAB_")) and key not in ("GITHUB_TOKEN", "GITLAB_TOKEN")}
    env.update(GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0", GIT_ASKPASS="", SSH_ASKPASS="", GIT_LFS_SKIP_SMUDGE="1", GIT_SSH_COMMAND="ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ForwardAgent=no -o ForwardX11=no -o PermitLocalCommand=no")
    version = execute(["git", "--version"], root, env, 15)
    match = re.search(r"git version (\d+)\.(\d+)", version)
    if not match or tuple(map(int, match.groups())) < (2, 20):
        raise ValueError("Remote Git 2.20 or newer is required.")
    git = ["git", "-c", "credential.helper=", "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "protocol.ssh.allow=always"]
    url = "git@" + host + ":" + repo + ".git"
    # Git runs outside any user repository to prevent local URL-rewrite rules.
    import tempfile
    with tempfile.TemporaryDirectory(prefix="cloudcode-git-") as operation:
        env["GIT_CEILING_DIRECTORIES"] = str(pathlib.Path(operation).parent)
        refs = execute(git + ["ls-remote", "--exit-code", "--heads", url, "refs/heads/" + branch], operation, env, 30)
        if not refs:
            raise ValueError("Remote branch is unavailable.")
        destination.mkdir()
        execute(git + ["clone", "--no-checkout", "--single-branch", "--branch", branch, "--", url, str(destination)], operation, env, 240)
        if destination.is_symlink() or destination.resolve().parent != root:
            raise ValueError("Remote destination changed. Checkout was blocked.")
        execute(git + ["-C", str(destination), "reset", "--hard", "HEAD"], operation, env, 30)
    return {"path": str(destination.resolve()), "branch": branch}

if __name__ == "__main__":
    try:
        request = json.loads(sys.stdin.buffer.read(16384))
        print(json.dumps(clone(request)), flush=True)
    except ValueError as error:
        print(json.dumps({"error": str(error)}), flush=True)
        sys.exit(1)
    except Exception:
        print(json.dumps({"error": "Remote cloning failed. Check Python 3, Git, disk space and remote SSH keys. Existing and partial files were preserved."}), flush=True)
        sys.exit(1)
