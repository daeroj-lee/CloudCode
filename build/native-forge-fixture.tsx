import ActivityTimeline from '../src/ActivityTimeline';
import {createRoot} from 'react-dom/client';
import {useState} from 'react';
import NativeRepositories from '../src/NativeRepositories';
import NativeGitConnections from '../src/NativeGitConnections';
import RustRuntimePanel from '../src/RustRuntimePanel';

function IssueWorkspaceFixture() {
  const [workspaceId, setWorkspaceId] = useState('remote-workspace');
  const [draft, setDraft] = useState<{text:string; providerId:string} | undefined>({text:'Review issue #1 in Work/Services.',providerId:'gemma-fixture'});
  return <RustRuntimePanel key={workspaceId} workspaceId={workspaceId} repositoryDraft={draft}
    onDraftConsumed={() => setDraft(undefined)} localWorkspaces={[{id:'local-workspace',name:'Local project'}]}
    onUseLocalWorkspace={async (id,text,providerId) => { setWorkspaceId(id); setDraft({text,providerId}); }} />;
}

const fixture = new URLSearchParams(location.search);
Object.defineProperty(globalThis, 'cloudCodeStorage', {value:{getItem:(key:string)=>sessionStorage.getItem(key),setItem:async(key:string,value:string)=>sessionStorage.setItem(key,value)}});
if (fixture.has('workspace')) Object.defineProperty(globalThis, 'cloudCodeDesktop', {value:{remoteWorkspace:(id:string) => id === 'remote-workspace' ? {host:'mini',path:'/project'} : null}});
createRoot(document.getElementById('root')!).render(fixture.has('workspace') ? <IssueWorkspaceFixture/> : <><section aria-label="Saved activity fixture"><ActivityTimeline record={{durationMs:120000,state:'completed',steps:[{id:'safe',kind:'tool',title:'<img src=x onerror=alert(1)>',status:'done',durationMs:1000,result:'Bounded result'}]}}/></section>{fixture.has('auth')?<NativeGitConnections/>:<NativeRepositories workspaceId="fixture-workspace" onOpened={async workspace=>{document.body.dataset.openedWorkspace=workspace.id;}}/>}</>);
