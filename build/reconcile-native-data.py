"""Offline additive reconciliation. Originals and native edits are retained; diagnostics contain counts only."""
import argparse,datetime,hashlib,importlib.util,json,os,pathlib,re,shutil,subprocess,uuid
spec=importlib.util.spec_from_file_location('legacy',pathlib.Path(__file__).with_name('migrate-legacy-data.py'));legacy=importlib.util.module_from_spec(spec);spec.loader.exec_module(legacy)
load=legacy.load
write=legacy.write

def fingerprint(value):return hashlib.sha256(json.dumps(value,sort_keys=True,ensure_ascii=False,separators=(',',':')).encode()).hexdigest()
def closed():
    result=subprocess.run(['powershell.exe','-NoProfile','-NonInteractive','-Command',"@(Get-Process -Name 'CloudCode Local','cloudcode-rust-preview' -ErrorAction SilentlyContinue).Count"],capture_output=True,text=True,check=True)
    if result.stdout.strip()!='0':raise ValueError('Close CloudCode and Rust Preview before reconciliation; no data changed')
def context(settings,current,source):
    known={p.parent.name for p in (pathlib.Path(__file__).resolve().parent.parent/'agents').glob('agency-*/SKILL.md')}
    selected=settings.get('cloudcode-selected-agent-v1','agency-general-assistant')
    if selected not in known:raise ValueError('Legacy agent selection is unavailable; originals preserved')
    result=current or {'defaults':{'agent':selected,'skills':[],'web':False},'skills':[]}
    raw=legacy.unpack(settings,'cloudcode-custom-skills-v1',[])
    if not isinstance(raw,list) or len(raw)>32:raise ValueError('Invalid legacy skills; originals preserved')
    for item in raw:
        tag=str(item.get('tag','')).strip().lstrip('@');prompt=item.get('prompt','')
        if not isinstance(prompt,str):raise ValueError('Invalid legacy skill instructions')
        prompt=prompt.strip()
        if not re.fullmatch('[A-Za-z][A-Za-z0-9-]{1,31}',tag) or not isinstance(prompt,str) or not prompt or len(prompt.encode())>16384 or tag.lower()=='doublecheck' or tag.lower().startswith('agent-'):raise ValueError('Unsupported legacy skill; originals preserved')
        identity=item.get('id') or legacy.stable(source,'skill',tag.lower())
        if not re.fullmatch('[a-fA-F0-9-]{8,64}',identity):identity=legacy.stable(source,'skill',tag.lower())
        old=next((s for s in result['skills'] if s['id']==identity),None)
        if old:continue
        if any(s['tag'].lower()==tag.lower() for s in result['skills']):raise ValueError('Legacy/native skill tags conflict; resolve without overwriting either')
        result['skills'].append({'id':identity,'tag':tag,'prompt':prompt,'revision':1})
    if len(result['skills'])>32:raise ValueError('Combined custom skills exceed the native limit')
    return result

def safe_evidence(value,depth=0):
    if depth>8:return '[bounded]'
    if isinstance(value,dict):return {str(k):safe_evidence(v,depth+1) for k,v in value.items() if not any(word in str(k).lower() for word in ['token','secret','password','credential','api_key','apikey'])}
    if isinstance(value,list):return [safe_evidence(v,depth+1) for v in value[:32]]
    if isinstance(value,str):
        text=value[:16384]
        text=re.sub(r'(?i)(bearer\s+)[A-Za-z0-9._~+/-]+',r'\1[redacted]',text)
        text=re.sub(r'\b(?:gh[pousr]_|github_pat_|glpat-|gsk_|sk-)[A-Za-z0-9_-]{12,}','[redacted]',text)
        text=re.sub(r'(?i)(https?://)[^/\s@]+@',r'\1[redacted]@',text)
        return text
    return value if value is None or isinstance(value,(bool,int,float)) else str(value)[:256]

def source_inventory(root):
    result={};budget=[0,0]
    def visit(path,sqlite=False):
        if path.is_symlink() or path.is_junction():raise ValueError('Linked migration data; originals preserved')
        if path.is_dir():
            for child in path.iterdir():
                if sqlite and (child.name.lower() in legacy.EXCLUDE or child.name.endswith(('-wal','-shm','-journal','.log'))):continue
                visit(child,sqlite)
        else:
            budget[0]+=1;budget[1]+=path.stat().st_size
            if budget[0]>20000 or budget[1]>1024*1024*1024:raise ValueError('Migration data exceeds its bounded snapshot limit')
            result[str(path.relative_to(root))]=legacy.digest(path)
    for name in legacy.SELECTED:
        path=root/name
        if path.exists():visit(path,name=='autoroute')
    return result

def reconcile(source,target,secret_export=legacy.export_credentials,credential_factory=legacy.Credentials):
    source=pathlib.Path(source).resolve();target=pathlib.Path(target).resolve()
    if source==target or source.is_relative_to(target) or target.is_relative_to(source):raise ValueError('Migration paths overlap')
    if not (target/'legacy-import.json').is_file():raise ValueError('Complete the initial legacy import first')
    before=legacy.inventory(target);source_before=source_inventory(source)
    stamp=datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')+'-'+uuid.uuid4().hex[:8]
    backup=target.parent/'reconciliation-backups'/stamp;backup.mkdir(parents=True)
    snapshot=backup/'electron-source';snapshot.mkdir()
    for name in legacy.SELECTED:
        if (source/name).exists():legacy.copy_tree(source/name,snapshot/name,sqlite=name=='autoroute')
    legacy.copy_tree(target,backup/'native-before')
    fresh=backup/'fresh-import';stage=target.parent/('reconcile-stage-'+stamp)
    existing_provider_ids={p['id'] for p in load(target/'providers.json',[])};keys=None;swapped=False
    class DeltaCredentials:
        def __init__(self,_):
            nonlocal keys
            self.inner=credential_factory(target);keys=self
        def put(self,identity,secret):
            if identity not in existing_provider_ids:self.inner.put(identity,secret)
        def rollback(self):self.inner.rollback()
    counts={'workspacesAdded':0,'recoveredChats':0,'recoveredFiles':0,'providersAdded':0,'memoriesAdded':0,'legacyTasks':0}
    try:
        legacy.migrate(snapshot,fresh,secret_export,DeltaCredentials,identity_source=source)
        legacy.copy_tree(target,stage)
        imported=load(fresh/'legacy-import.json');profile=load(stage/'profile.json');newprofile=load(fresh/'profile.json')
        known={w['id'] for w in profile['workspaces']};mapping=imported['workspaceMap']
        for w in newprofile['workspaces']:
            if w['id'] not in known:
                copy=dict(w);path=pathlib.Path(w['root'])
                if path.is_relative_to(fresh):copy['root']=str(target/path.relative_to(fresh))
                profile['workspaces'].append(copy);known.add(w['id']);counts['workspacesAdded']+=1
        # Existing edited reference files are never replaced by a legacy copy.
        for folder in ['imported-workspaces','legacy-attachments']:
            for file in (fresh/folder).rglob('*') if (fresh/folder).exists() else []:
                if not file.is_file():continue
                relative=file.relative_to(fresh);destination=stage/relative
                if destination.exists() and legacy.digest(destination)!=legacy.digest(file):
                    wid=relative.parts[1];digest=legacy.digest(file);recovery=pathlib.Path('recovered-legacy')/wid/digest[:16]
                    destination=stage/recovery/pathlib.Path(*relative.parts[2:]);rid=legacy.stable(source,'recovered-files',wid,digest)
                    if rid not in known:profile['workspaces'].append({'id':rid,'name':'Recovered legacy files','root':str(target/recovery)});known.add(rid);counts['workspacesAdded']+=1
                    counts['recoveredFiles']+=1
                if not destination.exists():destination.parent.mkdir(parents=True,exist_ok=True);shutil.copy2(file,destination)
        fresh_runs={}
        for file in (fresh/'runs').glob('*.json'):
            r=load(file);fresh_runs.setdefault((r['workspaceId'],r['chatId']),[]).append(r)
        for file in (fresh/'chats').rglob('*.json'):
            chat=load(file);wid=chat['workspaceId'];cid=chat['id'];destination=stage/'chats'/wid/(cid+'.json');runs=sorted(fresh_runs.get((wid,cid),[]),key=lambda r:(r['createdAt'],r['id']))
            differences=destination.exists() and (load(destination)['title']!=chat['title'] or any(not (stage/'runs'/(r['id']+'.json')).exists() or load(stage/'runs'/(r['id']+'.json')).get('messages')!=r['messages'] for r in runs))
            if differences:
                digest=fingerprint({'title':chat['title'],'messages':[r['messages'] for r in runs]});recovered_id=legacy.stable(source,'recovered-chat',cid,digest)
                chat={**chat,'id':recovered_id,'title':legacy.title('Recovered: '+chat['title'])};destination=stage/'chats'/wid/(recovered_id+'.json');counts['recoveredChats']+=int(not destination.exists())
                runs=[{**r,'id':legacy.stable(source,'recovered-run',r['id'],digest),'chatId':recovered_id} for r in runs]
            if not destination.exists():write(destination,chat)
            for run in runs:
                destination=stage/'runs'/(run['id']+'.json')
                if not destination.exists():write(destination,run)
        providers=load(stage/'providers.json',[])
        for provider in load(fresh/'providers.json',[]):
            if provider['id'] not in existing_provider_ids:providers.append(provider);existing_provider_ids.add(provider['id']);counts['providersAdded']+=1
        memories=load(stage/'memory.json',[]);memory_ids={v['id'] for v in memories}
        for memory in load(fresh/'memory.json',[]):
            if memory['id'] in memory_ids:
                original=next(v for v in memories if v['id']==memory['id'])
                if all(original.get(k)==memory.get(k) for k in ['topic','content','scope','workspaceId','location']):continue
                memory={**memory,'id':legacy.stable(source,'recovered-memory',memory['id'],fingerprint({k:memory.get(k) for k in ['topic','content','scope','workspaceId','location']})),'topic':('Recovered: '+memory['topic'])[:64]}
            if memory['id'] not in memory_ids:memories.append(memory);memory_ids.add(memory['id']);counts['memoriesAdded']+=1
        settings=load(snapshot/'workspace-storage.json',{})
        write(stage/'agent-context.json',context(settings,load(stage/'agent-context.json'),source))
        # Recover only allowlisted task metadata. No stored approvals are replayed.
        tasks=load(stage/'recovered-tasks.json',[]);task_ids={v['id'] for v in tasks}
        for file in (snapshot/'issue-tasks').rglob('*.json'):
            raw=load(file);records=raw if isinstance(raw,list) else raw.get('tasks',[raw]) if isinstance(raw,dict) else []
            if isinstance(records,dict):records=list(records.values())
            for task in records:
                if not isinstance(task,dict):raise ValueError('Invalid legacy task archive')
                identity=str(task.get('id') or file.stem);rid=legacy.stable(source,'legacy-task',identity);workspace=mapping.get(str(task.get('workspaceId','')))
                safe={k:safe_evidence(task[k]) for k in ['title','issueNumber','branch','baseBranch','baseCommit','worktreePath','executionHost','provider','hostname','connectionProfileId','repository','state','summary'] if k in task}
                if len(json.dumps(safe).encode())>131072:raise ValueError('Legacy task evidence exceeds 128 KiB')
                item={'id':rid,'workspaceId':workspace,'legacyId':identity,'state':'RequiresReview','evidence':safe,'note':'Legacy evidence only. No commands or approvals replayed. Inspect the registered worktree and explicitly select the account, host and model before continuing.'}
                if rid not in task_ids:tasks.append(item);task_ids.add(rid)
                counts['legacyTasks']+=1
        if len(json.dumps(tasks).encode())>4*1024*1024:raise ValueError('Recovered tasks exceed 4 MiB')
        write(stage/'recovered-tasks.json',tasks)
        write(stage/'profile.json',profile);write(stage/'providers.json',providers);write(stage/'memory.json',memories)
        previous=load(stage/'legacy-import.json');previous['workspaceMap'].update(mapping);previous.setdefault('sshWorkspaces',{}).update(imported.get('sshWorkspaces',{}));write(stage/'legacy-import.json',previous)
        # Keep a complete source snapshot for recovery, including settings not interpreted by native services.
        legacy.copy_tree(snapshot,stage/'reconciled-legacy-archive')
        report={'schemaVersion':1,'createdAt':stamp,'counts':counts,'sourceFingerprint':fingerprint(source_before),'backup':str(backup),'nativeEditsPreserved':True,'approvalsReplayed':False}
        write(stage/'reconciliation.json',report)
        if legacy.inventory(target)!=before or source_inventory(source)!=source_before:raise ValueError('An application changed data during reconciliation; no profile replaced')
        os.replace(target,backup/'native-original')
        try:os.replace(stage,target);swapped=True
        except BaseException:os.replace(backup/'native-original',target);raise
        return {'status':'reconciled',**report}
    finally:
        if not swapped:
            if keys:keys.rollback()
            if stage.exists():shutil.rmtree(stage)
if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--execute',action='store_true');args=parser.parse_args()
    if not args.execute:parser.error('Close both apps and use --execute. Originals and native edits are retained.')
    try:
        closed();base=pathlib.Path(os.environ['APPDATA']);print(json.dumps(reconcile(base/'cloudcode-local-companion',base/'org.cloudcode.rust.preview/profile-v1')))
    except Exception as error:print(json.dumps({'status':'failed','reason':str(error) if isinstance(error,ValueError) else type(error).__name__}));raise SystemExit(1)
