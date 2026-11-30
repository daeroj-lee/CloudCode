import contextlib
import hashlib
import json
import os
import pathlib
import re
import signal
import subprocess
import sys
import threading
import time
import uuid

NOTICE = "[OUTPUT TRUNCATED: DO NOT ASSUME MISSING CODE WAS DELETED. USE PAGINATION TO VIEW REST.]"
READS = {"status", "diff", "log", "branches", "worktrees", "stash_list", "review"}
ACTIONS = READS | {"stage", "unstage", "commit", "identity", "branch", "checkout", "fetch", "pull", "push", "stash_save", "stash_apply", "abort", "worktree", "worktree_verify", "worktree_cleanup", "publication_refresh"}

def validate(request):
    if request.get("action") not in ACTIONS:
        raise ValueError("Unsupported Git operation")
    if request["action"] in ("stage", "unstage", "diff"):
        file = request.get("file", "")
        if not file or len(file) > 1024 or file.startswith(("/", "-")) or "\\" in file or ":" in file or any(ord(c)<32 for c in file) or any(p in ("", ".", "..") or p.lower()==".git" for p in file.split("/")) or file.startswith(".cloudcode/worktrees"):
            raise ValueError("Invalid repository-relative file")
    if request["action"] in ("branch", "checkout") and not branch_valid(request.get("branch", "")):
        raise ValueError("Invalid branch")
    start, end = request.get("lineStart") or 1, request.get("lineEnd") or (request.get("lineStart") or 1)+199
    if start < 1 or end < start or end-start >= 250:
        raise ValueError("Diff pages must contain 1–250 rendered patch lines")
    for key in ("message", "name", "email", "file", "branch"):
        value = request.get(key)
        if value is not None and (not isinstance(value, str) or len(value.encode())>8192 or "\0" in value):
            raise ValueError("Request field exceeds its limit")
    if request.get("base") and not branch_valid(request["base"]): raise ValueError("Invalid base branch or commit")
    if request["action"]=="worktree" and request.get("branch") and not branch_valid(request["branch"]): raise ValueError("Invalid task branch")
    if request["action"]=="commit" and not (request.get("message") or "").strip():
        raise ValueError("A commit message is required")
    if request["action"]=="identity" and (not request.get("name") or not request.get("email") or "@" not in request["email"] or any(ord(c)<32 for c in request["name"]+request["email"])):
        raise ValueError("A repository-specific name and email are required")
    if request["action"] in ("worktree", "worktree_verify", "worktree_cleanup"):
        uuid.UUID(request.get("taskId", ""))

def branch_valid(value):
    return bool(re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}",value)) and ".." not in value and "//" not in value and not value.endswith((".","/",".lock")) and value!="HEAD"

def environment():
    result = {k:v for k,v in os.environ.items() if not k.startswith(("GIT_","GH_","GLAB_")) and k not in ("GITHUB_TOKEN","GITLAB_TOKEN")}
    result.update(GIT_TERMINAL_PROMPT="0",GIT_ASKPASS="",SSH_ASKPASS="",GIT_CONFIG_NOSYSTEM="1",GIT_CONFIG_GLOBAL="/dev/null",GIT_LFS_SKIP_SMUDGE="1",GIT_SSH_COMMAND="ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ForwardAgent=no -o ForwardX11=no -o PermitLocalCommand=no")
    return result

def raw(root,args,seconds=120):
    process = subprocess.Popen(["git","--literal-pathspecs","-c","core.fsmonitor=false","-c","core.hooksPath=/dev/null"]+args,cwd=str(root),env=environment(),stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True)
    def kill():
        try:
            if os.name=="posix": os.killpg(process.pid,signal.SIGKILL)
            else: process.kill()
        except ProcessLookupError: pass
    saved = {}
    if os.name=="posix":
        for number in (signal.SIGHUP,signal.SIGTERM,signal.SIGINT):
            saved[number] = signal.signal(number,lambda *unused:(kill(),sys.exit(130)))
    outputs = [bytearray(),bytearray()]
    oversized = [False]
    def drain(pipe,index,limit):
        while True:
            chunk=pipe.read(8192)
            if not chunk: return
            remaining=max(0,limit-len(outputs[index]))
            outputs[index].extend(chunk[:remaining])
            if index==0 and len(chunk)>remaining: oversized[0]=True
    threads=[threading.Thread(target=drain,args=(pipe,i,8*1024*1024 if i==0 else 65536),daemon=True) for i,pipe in enumerate((process.stdout,process.stderr))]
    for worker in threads: worker.start()
    try:
        try: code=process.wait(timeout=seconds)
        except subprocess.TimeoutExpired:
            kill(); process.wait(timeout=2)
            raise ValueError("Remote Git timed out; inspect the state before retrying")
        for worker in threads: worker.join(timeout=2)
        if any(t.is_alive() for t in threads): raise ValueError("Remote Git output did not close")
        if oversized[0]: raise ValueError("Git output exceeds 8 MiB; narrow the request to one file")
        return code,bytes(outputs[0]),bytes(outputs[1])
    finally:
        kill()
        for worker in threads: worker.join(timeout=2)
        process.stdout.close();process.stderr.close()
        for number,handler in saved.items(): signal.signal(number,handler)

def git(root,args):
    code,out,err=raw(root,args)
    if code:
        lower=err.decode("utf-8",errors="replace").lower()
        if "authentication" in lower or "permission denied" in lower:
            raise ValueError("Remote SSH-key authentication failed; local profile tokens were not forwarded")
        if "non-fast-forward" in lower or "not possible to fast-forward" in lower or "fetch first" in lower:
            raise ValueError("Branches have diverged. Fast-forward-only operation rejected; no force push or auto-stash occurred")
        conflict_code,conflicts,_=raw(root,["diff","--name-only","--diff-filter=U"],15)
        if not conflict_code and conflicts.strip(): raise ValueError("Git confirmed conflicts in: "+conflicts.decode(errors="replace")[:1000])
        raise ValueError("Remote Git failed. Check branch, permissions, identity and repository state; files and recovery state were preserved")
    return out.decode("utf-8")

def optional(root,args,default=""):
    code,out,unused=raw(root,args)
    return out.decode("utf-8").strip() if code==0 else default

def common(root):
    path=pathlib.Path(git(root,["rev-parse","--git-common-dir"]).strip())
    return (path if path.is_absolute() else root/path).resolve(strict=True)

def changed(root):
    parts=iter(git(root,["status","--porcelain=v1","-z","--untracked-files=all"]).split("\0"))
    entries=[]
    for value in parts:
        if not value: continue
        if len(value)<4: raise ValueError("Invalid Git status")
        entries.append(dict(path=value[3:],index=value[0],worktree=value[1],original=next(parts,None) if "R" in value[:2] or "C" in value[:2] else None))
        if len(entries)>10000: raise ValueError("More than 10,000 changed files; narrow the change set")
    return entries

def snapshot(root,binding):
    value=hashlib.sha256()
    value.update(optional(root,["rev-parse","--verify","HEAD"],"unborn").encode())
    value.update(json.dumps(binding,sort_keys=True).encode())
    for key in ("user.name","user.email"): value.update(optional(root,["config","--get",key]).encode())
    config=common(root)/"config"
    if config.is_file(): value.update(config.read_bytes())
    status=changed(root);value.update(json.dumps(status,sort_keys=True).encode())
    index=pathlib.Path(git(root,["rev-parse","--git-path","index"]).strip());index=index if index.is_absolute() else root/index
    if index.is_file(): value.update(index.read_bytes())
    total=0
    for entry in status:
        file=root/entry["path"]
        if file.is_symlink(): value.update(os.readlink(file).encode())
        elif file.is_file():
            file.resolve(strict=True).relative_to(root)
            total+=file.stat().st_size
            if total>1024*1024*1024: raise ValueError("Approval snapshot exceeds 1 GiB of changed files")
            with file.open("rb") as stream:
                for chunk in iter(lambda:stream.read(65536),b""): value.update(chunk)
    return value.hexdigest()

@contextlib.contextmanager
def repository_lock(directory,shared=False):
    with (directory/"cloudcode-operation.lock").open("a+b") as stream:
        if os.name=="posix":
            import fcntl
            try: fcntl.flock(stream,(fcntl.LOCK_SH if shared else fcntl.LOCK_EX)|fcntl.LOCK_NB)
            except BlockingIOError: raise ValueError("Another CloudCode operation is active in this repository")
            try: yield
            finally: fcntl.flock(stream,fcntl.LOCK_UN)
        else:
            yield

def managed(root,request):
    parent=root/".cloudcode/worktrees"
    parent.mkdir(parents=True,exist_ok=True)
    parent=parent.resolve(strict=True);parent.relative_to(root)
    return parent/str(uuid.UUID(request["taskId"]))

def verify_tree(root,request):
    expected=pathlib.Path(request["managedRoot"]).resolve(strict=True)
    parent=(root/".cloudcode/worktrees").resolve(strict=True)
    parent.relative_to(root)
    if expected.parent!=parent: raise ValueError("Managed worktree directory changed")
    if expected.name!=request["taskId"]: raise ValueError("Managed worktree path does not match its task ID")
    if common(expected)!=common(root) or optional(expected,["symbolic-ref","--quiet","--short","HEAD"])!=request["managedBranch"]:
        raise ValueError("Worktree branch/common directory changed; inspect recovery state")
    registered=git(root,["worktree","list","--porcelain"])
    if not any(pathlib.Path(line[9:]).resolve()==expected for line in registered.splitlines() if line.startswith("worktree ")): raise ValueError("Worktree is no longer registered; it was not recreated")
    return expected

def state_snapshot(root,target,binding,request):
    result=snapshot(target,binding)
    if request.get("base"): result+=git(root,["rev-parse","--verify",request["base"]+"^{commit}"]).strip()
    return hashlib.sha256(result.encode()).hexdigest()

def handle(data):
    request=data["request"];validate(request)
    root=pathlib.Path(data["root"])
    if not root.is_absolute(): raise ValueError("Choose an absolute SSH repository root")
    root=root.resolve(strict=True)
    if not root.is_dir(): raise ValueError("Remote repository is unavailable")
    directory=common(root)
    context=pathlib.Path(data.get("contextRoot",str(root))).resolve(strict=True)
    if common(context)!=directory: raise ValueError("Worktree repository binding changed")
    with repository_lock(directory,shared=request["action"] in READS):
        action=request["action"];phase=data.get("phase","read");binding=data.get("binding")
        state=optional(root,["symbolic-ref","--quiet","--short","HEAD"])
        snapshot_root=root
        if action in ("worktree_verify","worktree_cleanup"):
            snapshot_root=verify_tree(root,request)
        if phase=="preview":
            return dict(snapshot=state_snapshot(root,snapshot_root,binding,request) if action not in READS else "read-only",head=optional(root,["rev-parse","--verify","HEAD"],"unborn"),branch=state,root=str(root),common=str(directory),dirty=bool(changed(root)),baseCommit=optional(root,["rev-parse","--verify",(request.get("base") or "HEAD")+"^{commit}"]),authorName=optional(root,["config","--get","user.name"]),authorEmail=optional(root,["config","--get","user.email"]))
        if phase=="execute":
            if request.get("expectedSnapshot") and request["expectedSnapshot"]!=snapshot(root,binding):raise ValueError("Changes no longer match the reviewed task snapshot")
            if data.get("snapshot")!=state_snapshot(root,snapshot_root,binding,request): raise ValueError("Repository changed after preview. Review and approve again")
        elif action not in READS: raise ValueError("Mutation requires a backend-approved preview")
        if action=="status":
            return dict(output="Remote status refreshed",files=changed(root),branch=state,head=optional(root,["rev-parse","--verify","HEAD"],"unborn"),aheadBehind=optional(root,["rev-list","--left-right","--count","HEAD...@{upstream}"]),identity=dict(name=optional(root,["config","--get","user.name"]),email=optional(root,["config","--get","user.email"])))
        if action in ("log","branches","stash_list"):
            args={"log":["log","-20","--format=%h %s"],"branches":["branch","--format=%(refname:short)"],"stash_list":["stash","list","--format=%H %gd %s"]}[action]
            return dict(output=git(root,args))
        if action=="review":
            base=request.get("base")
            if not base: raise ValueError("Task base commit is required")
            paths=list(dict.fromkeys([p for p in git(root,["diff","--no-renames","--name-only","-z",base,"--"]).split("\0") if p]+[entry["path"] for entry in changed(root)]))
            if len(paths)>1000: raise ValueError("Task changed more than 1,000 files")
            return dict(output="Task review refreshed",paths=paths,head=optional(root,["rev-parse","HEAD"]),branch=state,snapshot=snapshot(root,binding),files=changed(root))
        if action=="diff":
            file=root/request["file"]
            if file.exists() and not file.is_symlink(): file.resolve(strict=True).relative_to(root)
            args=["diff"]+(["--cached"] if request.get("staged") else [])+["--no-ext-diff","--no-textconv","--",request["file"]]
            size=file.stat().st_size if file.is_file() else 0
            index=optional(root,["ls-files","--stage","--",request["file"]]).split()
            if len(index)>1 and re.fullmatch(r"[a-f0-9]{40,64}",index[1]): size=max(size,int(optional(root,["cat-file","-s",index[1]],"0")))
            if size>2*1024*1024:
                return dict(output="Large file changed ("+str(size)+" bytes in index or working tree). Patch omitted; inspect the file in the editor.",largeFile=True,binary=False)
            untracked=not request.get("staged") and any(entry["path"]==request["file"] and entry["index"]=="?" for entry in changed(root))
            if untracked: args=["diff","--no-index","--no-ext-diff","--no-textconv","--","/dev/null",request["file"]]
            if request.get("base") and not untracked: args.insert(args.index("--"),request["base"])
            code,out,err=raw(root,args)
            if code and not (untracked and code==1): raise ValueError("Cannot render this patch; inspect the file in the editor")
            patch=out.decode("utf-8");digest=hashlib.sha256(patch.encode()).hexdigest()
            if request.get("snapshot") and request["snapshot"]!=digest: raise ValueError("Diff changed between pages; refresh it")
            start=request.get("lineStart") or 1;end=request.get("lineEnd") or start+199;lines=patch.splitlines();end=min(end,len(lines));more=end<len(lines)
            return dict(output="\n".join(lines[start-1:end])+("\n"+NOTICE if more else ""),snapshot=digest,lineStart=start,lineEnd=end,totalLines=len(lines),nextLine=end+1 if more else None,binary="Binary files " in patch)
        if action in ("stage","unstage"):
            file=root/request["file"]
            if file.is_dir(): raise ValueError("Choose a file, not a directory")
            if file.exists() and not file.is_symlink(): file.resolve(strict=True).relative_to(root)
            if action=="stage": git(root,["add","--",request["file"]])
            elif optional(root,["rev-parse","--verify","HEAD"],"unborn")=="unborn": git(root,["rm","--cached","--",request["file"]])
            else: git(root,["reset","HEAD","--",request["file"]])
        elif action=="identity":
            git(root,["config","--local","user.name",request["name"]]);git(root,["config","--local","user.email",request["email"]])
        elif action=="commit":
            if not optional(root,["config","--get","user.name"]) or not optional(root,["config","--get","user.email"]): raise ValueError("Set repository-specific Git name and email before committing")
            git(root,["commit","--no-gpg-sign","-m",request["message"]])
        elif action in ("branch","checkout"):
            if changed(root): raise ValueError("Dirty working tree; commit or explicitly stash before changing branches")
            git(root,["checkout"]+(["-b"] if action=="branch" else [])+[request["branch"]])
        elif action in ("fetch","pull","push","publication_refresh"):
            if not binding: raise ValueError("Bind this remote workspace to its exact connection first")
            host,repo=binding["forgeHost"],binding["repository"]
            if not re.fullmatch(r"[a-z0-9][a-z0-9.-]*",host) or ".." in host or not re.fullmatch(r"[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+",repo) or any(p in (".","..") for p in repo.split("/")): raise ValueError("Invalid remote binding")
            url="git@"+host+":"+repo+".git"
            if optional(root,["config","--get","remote.origin.url"])!=url: raise ValueError("Remote origin changed; network operation blocked")
            code,overrides,unused=raw(root,["config","--local","--includes","--name-only","--get-regexp",r"^(url\.|http\.|credential\.|include|core\.sshcommand)"])
            if code==0 and overrides: raise ValueError("Repository credential/transport overrides are configured; fallback was blocked")
            if action!="publication_refresh" and not branch_valid(state): raise ValueError("Checkout a branch before network operations")
            if action=="pull" and changed(root): raise ValueError("Dirty working tree; fast-forward pull blocked")
            prefix=["-c","protocol.allow=never","-c","protocol.ssh.allow=always"]
            if action=="publication_refresh": args=["fetch","--no-recurse-submodules",url,"refs/heads/*:refs/remotes/origin/*","refs/tags/*:refs/tags/*"]
            elif action=="fetch": args=["fetch","--no-tags","--no-recurse-submodules",url,"refs/heads/"+state+":refs/remotes/origin/"+state]
            elif action=="pull": args=["pull","--ff-only","--no-rebase","--no-autostash","--no-tags","--no-recurse-submodules",url,state]
            else: args=["push","--porcelain",url,"HEAD:refs/heads/"+state]
            git(root,prefix+args)
        elif action=="stash_save": git(root,["stash","push","--include-untracked","-m",request.get("message") or "CloudCode saved work"])
        elif action=="stash_apply":
            oid=request.get("branch","")
            if not re.fullmatch(r"[a-f0-9]{40}",oid) or oid not in git(root,["stash","list","--format=%H"]).splitlines(): raise ValueError("Selected stash is unavailable")
            if changed(root): raise ValueError("Dirty working tree; stash apply blocked")
            git(root,["stash","apply",oid])
        elif action=="abort":
            def marker(name):
                path=pathlib.Path(git(root,["rev-parse","--git-path",name]).strip());return (path if path.is_absolute() else root/path).exists()
            if marker("MERGE_HEAD"): git(root,["merge","--abort"])
            elif marker("rebase-merge") or marker("rebase-apply"): git(root,["rebase","--abort"])
            else: raise ValueError("No merge or rebase is active; nothing was aborted")
        elif action=="worktree":
            git_directory=pathlib.Path(git(root,["rev-parse","--git-dir"]).strip());git_directory=(git_directory if git_directory.is_absolute() else root/git_directory).resolve(strict=True)
            if git_directory!=directory: raise ValueError("Create new worktrees from the primary repository workspace")
            base=optional(root,["rev-parse","--verify",(request.get("base") or "HEAD")+"^{commit}"],"unborn")
            if base=="unborn": raise ValueError("Create an initial commit before provisioning a worktree")
            path=managed(root,request)
            if path.exists() or path.is_symlink(): raise ValueError("Worktree destination exists; no files were overwritten")
            info=directory/"info";info.mkdir(exist_ok=True);info.resolve().relative_to(directory)
            exclude=info/"exclude"
            if exclude.is_symlink(): raise ValueError("Git exclude file cannot be a link")
            contents=exclude.read_text() if exclude.exists() else ""
            if "/.cloudcode/worktrees/" not in contents.splitlines(): exclude.write_text(contents+"\n/.cloudcode/worktrees/\n")
            branch=request.get("branch") or "cloudcode/task-"+request["taskId"][:8]
            git(root,["worktree","add","-b",branch,str(path),base])
            return dict(output="Remote isolated worktree prepared",path=str(path.resolve()),branch=branch,baseCommit=base,common=str(directory),root=str(root))
        elif action in ("worktree_verify","worktree_cleanup"):
            path=verify_tree(root,request)
            if action=="worktree_cleanup":
                registered=git(root,["worktree","list","--porcelain"])
                for line in registered.splitlines():
                    if line.startswith("worktree "):
                        nested=pathlib.Path(line[9:]).resolve()
                        if nested!=path and path in nested.parents: raise ValueError("A nested registered worktree blocks cleanup")
                if changed(path): raise ValueError("Worktree has uncommitted files; cleanup blocked")
                if git(path,["ls-files","--others","--ignored","--exclude-standard","-z"]): raise ValueError("Worktree contains ignored files; preserve them before cleanup")
                git(root,["worktree","remove",str(path)])
                return dict(output="Remote clean worktree removed; branch retained")
            return dict(output="Remote worktree verified; no commands were replayed",path=str(path),branch=request["managedBranch"],common=str(directory))
        else: raise ValueError("Unsupported remote operation")
        return dict(output=action+" completed on the selected SSH host")

if __name__=="__main__":
    try: print(json.dumps(handle(json.loads(sys.stdin.buffer.read(65536)))),flush=True)
    except (ValueError,KeyError,FileNotFoundError) as error:
        print(json.dumps({"error":str(error)}),flush=True);sys.exit(1)
    except Exception:
        print(json.dumps({"error":"Remote Git operation failed. Existing files and worktrees were preserved; inspect the state before retrying."}),flush=True);sys.exit(1)
