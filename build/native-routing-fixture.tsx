import React from 'react';
import { createRoot } from 'react-dom/client';
import NativeAutoroute from '../src/NativeAutoroute';
import NativeWorkflow from '../src/NativeWorkflow';
import '../src/styles.css';

const profiles = [
  { id: 'fast', name: 'Laptop Worker', kind: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'small' },
  { id: 'mini', name: 'Mini Worker', kind: 'ollama', baseUrl: 'http://100.64.0.10:11434', model: 'large' },
  { id: 'expert', name: 'Cloud Expert', kind: 'compatible', baseUrl: 'https://example.invalid/v1', model: 'expert' },
];
createRoot(document.getElementById('root')!).render(<><NativeAutoroute profiles={profiles} changed={() => {}} /><NativeWorkflow workspaceId="workspace-fixture" profiles={profiles} /></>);
