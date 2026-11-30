import {createRoot} from 'react-dom/client';
import NativeIssueTasks from '../src/NativeIssueTasks';
import NativeRebase from '../src/NativeRebase';
createRoot(document.getElementById('root')!).render(<><NativeIssueTasks workspaceId="workspace" connectionId="work" repository="Work/fixture" issueNumber={7} defaultBranch="main"/><NativeRebase workspaceId="workspace" sessionId={null} enabled={true} onChanged={async()=>{}}/></>);
