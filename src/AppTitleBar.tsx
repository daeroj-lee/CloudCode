import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Cpu, Minus, Square, X } from 'lucide-react';

type MenuName = 'file' | 'edit' | 'view' | 'panels';
type Props = {
  workspaceName: string;
  workspaceMode: string;
  theme: string;
  panels: Array<{ id: string; name: string; visible: boolean }>;
  desktop: boolean;
  nativeWindowAction?: (action: 'minimize' | 'toggle_maximize' | 'close') => void;
  onNewWindow: () => void;
  onEdit: (command: string) => void;
  onSettings: () => void;
  onCompanion?: () => void;
  onPanelSettings: () => void;
  onTheme: (theme: string) => void;
  onPanelVisible: (id: string, visible: boolean) => void;
  onShowAllPanels: () => void;
  onResetPanels: () => void;
};

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
const mod = isMac ? 'Cmd' : 'Ctrl';

export default function AppTitleBar(props: Props) {
  const [openMenu, setOpenMenu] = useState<MenuName | ''>('');
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) setOpenMenu(''); };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, []);
  const run = (action: () => void) => { setOpenMenu(''); action(); };
  const menuButton = (id: MenuName, label: string) => <button className={`titlebar-menu-button ${openMenu === id ? 'active' : ''}`} onClick={() => setOpenMenu(openMenu === id ? '' : id)} aria-haspopup="menu" aria-expanded={openMenu === id}>{label}<ChevronDown /></button>;
  const item = (label: string, action: () => void, shortcut = '', checked?: boolean) => <button role="menuitem" onClick={() => run(action)}><span className="titlebar-menu-check">{checked && <Check />}</span><span>{label}</span>{shortcut && <kbd>{shortcut}</kbd>}</button>;

  return <div ref={root} className={`app-titlebar h-9 ${props.desktop ? (isMac ? 'desktop macos' : 'desktop') : ''}`}>
    <div className="titlebar-brand"><Cpu /><span>{props.nativeWindowAction ? 'CloudCode' : 'CloudCode'}</span></div>
    <div className="titlebar-menus">
      <div>{menuButton('file', 'File')}{openMenu === 'file' && <div className="titlebar-menu" role="menu">{!props.nativeWindowAction && item('New Window', props.onNewWindow, `${mod}+Shift+N`)}<div className="titlebar-menu-separator" />{item('Settings', props.onSettings, `${mod}+,`)}</div>}</div>
      <div>{menuButton('edit', 'Edit')}{openMenu === 'edit' && <div className="titlebar-menu" role="menu">{item('Undo', () => props.onEdit('undo'), `${mod}+Z`)}{item('Redo', () => props.onEdit('redo'), `${mod}+Y`)}<div className="titlebar-menu-separator" />{item('Cut', () => props.onEdit('cut'), `${mod}+X`)}{item('Copy', () => props.onEdit('copy'), `${mod}+C`)}{item('Paste', () => props.onEdit('paste'), `${mod}+V`)}{item('Select All', () => props.onEdit('selectAll'), `${mod}+A`)}</div>}</div>
      <div>{menuButton('view', 'View')}{openMenu === 'view' && <div className="titlebar-menu" role="menu">{item('Settings', props.onSettings, `${mod}+,`)}{props.desktop && props.onCompanion && item('Desktop companion', props.onCompanion)}<div className="titlebar-menu-separator" />{item('Graphite theme', () => props.onTheme('current'), '', props.theme === 'current')}{item('Dark theme', () => props.onTheme('dark'), '', props.theme === 'dark')}{item('Light theme', () => props.onTheme('light'), '', props.theme === 'light')}</div>}</div>
      <div>{menuButton('panels', 'Panels')}{openMenu === 'panels' && <div className="titlebar-menu wide" role="menu">{item('Panel settings', props.onPanelSettings, `${mod}+Shift+P`)}<div className="titlebar-menu-separator" />{props.panels.map(panel => <React.Fragment key={panel.id}>{item(panel.name, () => props.onPanelVisible(panel.id, !panel.visible), '', panel.visible)}</React.Fragment>)}<div className="titlebar-menu-separator" />{item('Show all panels', props.onShowAllPanels)}{item('Reset panel layout', props.onResetPanels)}</div>}</div>
    </div>
    <div className="titlebar-title" data-tauri-drag-region={props.nativeWindowAction ? true : undefined}><span>{props.workspaceName}</span><small>{props.workspaceMode}</small></div>
    <div className="titlebar-drag-space" data-tauri-drag-region={props.nativeWindowAction ? true : undefined} />{props.nativeWindowAction && !isMac && <div className="titlebar-window-controls"><button aria-label="Minimize" onClick={() => props.nativeWindowAction?.('minimize')}><Minus /></button><button aria-label="Maximize" onClick={() => props.nativeWindowAction?.('toggle_maximize')}><Square /></button><button className="close" aria-label="Close preview" onClick={() => props.nativeWindowAction?.('close')}><X /></button></div>}
  </div>;
}
