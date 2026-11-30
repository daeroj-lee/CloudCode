

def rebase_marker(root,name):

    value=pathlib.Path(git(root,["rev-parse","--git-path",name]).strip())

    return value if value.is_absolute() else root/value



def rebase_published(root,commits):

    if not git(root,["for-each-ref","--format=%(refname)","refs/remotes"]).strip(): raise ValueError("Publication status cannot be established: no refreshed remote branches")

    for commit in commits:

        if git(root,["for-each-ref","--contains="+commit["oid"],"--format=%(refname)","refs/remotes","refs/tags"]).strip(): raise ValueError("Rebase blocked: commits are reachable from a remote branch or tag")



def rebase_stamp(root):

    digest=hashlib.sha256(snapshot(root,None).encode()+git(root,["for-each-ref","--format=%(refname) %(objectname)","refs/remotes","refs/tags"]).encode())

    for name in ("rebase-merge/done","rebase-merge/git-rebase-todo","rebase-merge/orig-head","rebase-merge/head-name"):

        path=rebase_marker(root,name)

        if path.exists():digest.update(path.read_bytes())

    return digest.hexdigest()



def rebase_inspect(root,base):
    version=git(root,["--version"]).split()[2].split(".")
    if tuple(int(n) for n in version[:2])<(2,38):raise ValueError("Structured rebase requires Git 2.38 or newer")

    if not branch_valid(base):raise ValueError("Invalid rebase base")

    if any(rebase_marker(root,name).exists() for name in ("rebase-merge","rebase-apply","MERGE_HEAD")):raise ValueError("Finish or explicitly abort the active Git operation")

    if changed(root):raise ValueError("Commit or explicitly stash changes before rebase")

    branch=git(root,["symbolic-ref","--quiet","--short","HEAD"]).strip()

    if not branch_valid(branch):raise ValueError("Checkout a local branch")

    onto=git(root,["rev-parse","--verify",base+"^{commit}"]).strip();base=git(root,["merge-base",onto,"HEAD"]).strip()

    range=base+"..HEAD"

    if git(root,["rev-list","--min-parents=2",range]).strip():raise ValueError("Merge commits are excluded")

    commits=[dict(zip(("oid","title"),line.split("\0",1))) for line in git(root,["log","--reverse","--format=%H%x00%s",range]).splitlines() if "\0" in line]

    if not 1<=len(commits)<=50:raise ValueError("Choose a base covering 1–50 unpublished commits")

    for commit in commits:commit["title"]=commit["title"][:300]
    rebase_published(root,commits)

    return dict(root=str(root),base=base,onto=onto,branch=branch,head=git(root,["rev-parse","HEAD"]).strip(),commits=commits,snapshot=rebase_stamp(root))



def rebase_validate(steps,commits):
    if sum(len((s.get("message") or "").encode()) for s in steps)>32768:raise ValueError("Reword messages exceed 32 KiB plan budget")

    if not steps or len(steps)>50 or len(steps)!=len(commits) or sorted(s["oid"] for s in steps)!=sorted(c["oid"] for c in commits) or len(set(s["oid"] for s in steps))!=len(steps):raise ValueError("Include every commit exactly once; no drops")

    for i,step in enumerate(steps):

        if step["action"] not in ("pick","reword","squash","fixup") or (i==0 and step["action"] in ("squash","fixup")):raise ValueError("Invalid structured rebase action; no exec/drop")

        if step["action"]=="reword" and (not (step.get("message") or "").strip() or len(step["message"].encode())>8000 or "\0" in step["message"]):raise ValueError("Invalid reword message")



def rebase_directory(root,id):

    parent=common(root)/"cloudcode-rebases";parent.mkdir(exist_ok=True);parent=parent.resolve(strict=True);parent.relative_to(common(root))

    return parent/str(uuid.UUID(id))



REBASE_EDITOR=r"""import json,pathlib,subprocess,sys

mode,planfile,destination=sys.argv[1:];plan=json.loads(pathlib.Path(planfile).read_text());root=pathlib.Path(plan['root']);destination=pathlib.Path(destination)

def marker(name):

 value=pathlib.Path(subprocess.check_output(['git','-C',str(root),'rev-parse','--git-path',name],text=True).strip());return value if value.is_absolute() else root/value

expected=marker('rebase-merge/git-rebase-todo' if mode=='sequence' else 'COMMIT_EDITMSG')

if destination.resolve(strict=True)!=expected.resolve(strict=True):raise ValueError('Unexpected editor path')

if mode=='sequence':destination.write_text(''.join(s['action']+' '+s['oid']+'\n' for s in plan['steps']))

elif mode=='message':

 lines=[line for line in marker('rebase-merge/done').read_text().splitlines() if line and not line.startswith('#')];last=lines[-1].split()

 if last[0]=='reword':

  step=next(s for s in plan['steps'] if s['oid'].startswith(last[1]));destination.write_text(step['message'])

else:raise ValueError('Unknown editor mode')

"""



def rebase_load(root,id):

    path=rebase_directory(root,id)/"plan.json"

    if path.stat().st_size>131072:raise ValueError("Rebase plan exceeds limit")

    return json.loads(path.read_text())



def rebase_verify(root,plan,sequence=True):

    if git(root,["show-ref","--verify","--hash",plan["recoveryRef"]]).strip()!=plan["head"]:raise ValueError("Recovery reference changed")

    if rebase_marker(root,"rebase-merge/orig-head").read_text().strip()!=plan["head"] or rebase_marker(root,"rebase-merge/head-name").read_text().strip()!="refs/heads/"+plan["branch"]:raise ValueError("Another rebase owns this repository")



    if not sequence:return
    for name in ("rebase-merge/done","rebase-merge/git-rebase-todo"):
        for line in rebase_marker(root,name).read_text().splitlines():
            if not line.strip() or line.lstrip().startswith("#"):continue
            fields=line.split()
            if len(fields)<2 or fields[0] not in ("pick","reword","squash","fixup") or len(fields[1])<7 or not any(c["oid"].startswith(fields[1]) for c in plan["commits"]):raise ValueError("Unauthorized pending command/commit; no exec or drop allowed")

def rebase_run(root,id,args):

    import shlex

    directory=rebase_directory(root,id);editor=directory/"editor.py";editor.write_text(REBASE_EDITOR)

    env=environment();env.update(GIT_SEQUENCE_EDITOR=shlex.quote(sys.executable)+" "+shlex.quote(str(editor))+" sequence "+shlex.quote(str(directory/"plan.json")),GIT_EDITOR=shlex.quote(sys.executable)+" "+shlex.quote(str(editor))+" message "+shlex.quote(str(directory/"plan.json")))

    process=subprocess.Popen(["git","-c","core.hooksPath=/dev/null","-c","commit.gpgSign=false","-c","rebase.updateRefs=false","-c","rebase.autoSquash=false","-c","rebase.autoStash=false",*args],cwd=str(root),env=env,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True)

    saved={}
    def stop(*unused):
        try:os.killpg(process.pid,signal.SIGKILL)
        except ProcessLookupError:pass
        raise SystemExit(130)
    if os.name=="posix":
        for number in (signal.SIGHUP,signal.SIGTERM,signal.SIGINT):saved[number]=signal.signal(number,stop)
    try: code=process.wait(timeout=120)

    except subprocess.TimeoutExpired:

        if os.name=="posix":os.killpg(process.pid,signal.SIGKILL)
        else:process.kill()
        process.wait();raise ValueError("Rebase timed out; recovery reference and partial state preserved")
    finally:
        if process.poll() is None:
            if os.name=="posix":os.killpg(process.pid,signal.SIGKILL)
            else:process.kill()
            process.wait()
        for number,handler in saved.items():signal.signal(number,handler)

    active=rebase_marker(root,"rebase-merge").exists()

    conflicts=git(root,["diff","--name-only","--diff-filter=U"]).splitlines()
    return dict(status="completed" if code==0 else "conflicts" if active and conflicts else "interrupted" if active else "failed",output="Rebase completed" if code==0 else "Rebase stopped; inspect conflicts before continuing or aborting",conflictingPaths=conflicts,recoveryRef=rebase_load(root,id)["recoveryRef"])



def handle(data):

    root=pathlib.Path(data["root"]).resolve(strict=True);action=data["action"];id=str(uuid.UUID(data["id"]));value=data["data"]

    with repository_lock(common(root)):

        if action=="preview":return rebase_inspect(root,value["base"])

        if action=="apply":

            preview=value["preview"]

            if rebase_inspect(root,preview.get("onto",preview["base"]))!=preview:raise ValueError("Repository or refs changed after preview")

            rebase_validate(value["steps"],preview["commits"])

            directory=rebase_directory(root,id);directory.mkdir();recovery="refs/cloudcode/recovery/"+id

            git(root,["update-ref",recovery,preview["head"],"0"*len(preview["head"])]);plan=dict(preview,steps=value["steps"],recoveryRef=recovery);(directory/"plan.json").write_text(json.dumps(plan))

            return rebase_run(root,id,["rebase","--interactive","--no-autostash","--no-gpg-sign","--reapply-cherry-picks","--empty=keep","--keep-empty","--onto",preview.get("onto",preview["base"]),preview["base"]])

        if action in ("continue_preview","abort_preview","continue","abort"):

            plan=rebase_load(root,id);rebase_verify(root,plan,not action.startswith("abort"))

            if not action.startswith("abort"):rebase_published(root,plan["commits"])

            if action.endswith("_preview"):return dict(snapshot=rebase_stamp(root),plan=plan)

            if value["snapshot"]!=rebase_stamp(root):raise ValueError("Resolution or references changed after preview")

            result=rebase_run(root,id,["rebase","--continue" if action=="continue" else "--abort"])

            if action=="abort":result["status"]="aborted"

            return result

        raise ValueError("Unknown structured rebase operation")

