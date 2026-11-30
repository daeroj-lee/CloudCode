import { createRoot } from 'react-dom/client';
import CloudCodeIDE from './CloudCodeIDE.jsx';
import DuckCompanion from './DuckCompanion.jsx';
import './styles.css';
createRoot(document.getElementById('root')).render(new URLSearchParams(location.search).get('companion') === 'duck' && globalThis.cloudCodePet ? <DuckCompanion /> : <CloudCodeIDE />);
