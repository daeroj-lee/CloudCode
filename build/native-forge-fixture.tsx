import ActivityTimeline from '../src/ActivityTimeline';
import {createRoot} from 'react-dom/client';
import NativeRepositories from '../src/NativeRepositories';
import NativeGitConnections from '../src/NativeGitConnections';
createRoot(document.getElementById('root')!).render(<><section aria-label="Saved activity fixture"><ActivityTimeline record={{durationMs:120000,state:'completed',steps:[{id:'safe',kind:'tool',title:'<img src=x onerror=alert(1)>',status:'done',durationMs:1000,result:'Bounded result'}]}}/></section>{location.search.includes('auth')?<NativeGitConnections/>:<NativeRepositories workspaceId="fixture-workspace" onOpened={async workspace=>{document.body.dataset.openedWorkspace=workspace.id;}}/>}</>);
