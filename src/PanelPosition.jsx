import { appStorage } from './storage.js';

export const defaultLayout = { explorer: 'left', editor: 'center', assistant: 'right', terminal: 'bottom' };
const positions = ['left', 'center', 'right', 'bottom'];

export function loadLayout() {
  try {
    const saved = JSON.parse(appStorage.getItem('cloudcode-panel-layout-v1'));
    if (saved && Object.keys(defaultLayout).every(id => positions.includes(saved[id]))
      && new Set(Object.keys(defaultLayout).map(id => saved[id])).size === positions.length) {
      return Object.fromEntries(Object.keys(defaultLayout).map(id => [id, saved[id]]));
    }
  } catch { /* Use the default layout when browser storage is unavailable. */ }
  return { ...defaultLayout };
}

export default function PanelPosition({ name, position, onMove }) {
  return (
    <select
      aria-label={`${name} position`}
      title={`Move ${name}; swaps with the panel in that position`}
      value={position}
      onChange={event => onMove(event.target.value)}
      className="panel-position"
    >
      {positions.map(value => <option key={value} value={value}>{value[0].toUpperCase() + value.slice(1)}</option>)}
    </select>
  );
}
