import {createRoot} from 'react-dom/client';
import NativeSourceControl from '../src/NativeSourceControl';
if(location.search.includes('ssh'))Object.assign(globalThis,{cloudCodeDesktop:{remoteWorkspace:()=>({host:'mini',path:'/project'})}});
createRoot(document.getElementById('root')!).render(<NativeSourceControl workspaceId="source-workspace" onOpened={async workspace=>{document.body.dataset.openedWorkspace=workspace.id;}} onRemoved={id=>{document.body.dataset.removedWorkspace=id;}}/>);
