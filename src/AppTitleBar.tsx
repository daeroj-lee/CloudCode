import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Columns2,
  Cpu,
  FileCode,
  MessageSquare,
  Minus,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Search,
  Square,
  X,
} from 'lucide-react';
import { filterSearchItems } from './titlebar-search.js';

type MenuName = 'file' | 'edit' | 'view' | 'panels';
type SearchScope = 'conversations' | 'files' | 'all';
type SearchChatItem = { id: string; title: string; updatedAt?: number; createdAt?: number; active?: boolean };
type SearchFileItem = { id: string; name: string; path?: string };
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
  leftPanelVisible?: boolean;
  rightPanelVisible?: boolean;
  allPanelsVisible?: boolean;
  onToggleLeftPanel?: () => void;
  onToggleRightPanel?: () => void;
  onToggleOverallPanels?: () => void;
  searchChats?: SearchChatItem[];
  searchFiles?: SearchFileItem[];
  onSelectSearchChat?: (id: string) => void;
  onSelectSearchFile?: (id: string) => void;
};

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
const mod = isMac ? 'Cmd' : 'Ctrl';

export default function AppTitleBar(props: Props) {
  const [openMenu, setOpenMenu] = useState<MenuName | ''>('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchScope, setSearchScope] = useState<SearchScope>('conversations');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const searchResults = useMemo(
    () =>
      filterSearchItems({
        chats: props.searchChats || [],
        files: props.searchFiles || [],
        scope: searchScope,
        query: searchQuery,
      }),
    [props.searchChats, props.searchFiles, searchScope, searchQuery],
  );

  useEffect(() => {
    setSelectedIndex(0);
  }, [searchQuery, searchScope, searchOpen]);

  useEffect(() => {
    const close = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) {
        setOpenMenu('');
        setSearchOpen(false);
      }
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setOpenMenu('');
        setSearchOpen(value => !value);
      } else if (event.key === 'Escape' && searchOpen) {
        setSearchOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [searchOpen]);

  useEffect(() => {
    if (searchOpen) {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [searchOpen]);

  const run = (action: () => void) => { setOpenMenu(''); action(); };
  const openResult = (item: { kind: string; id: string }) => {
    setSearchOpen(false);
    setSearchQuery('');
    if (item.kind === 'chat') props.onSelectSearchChat?.(item.id);
    else props.onSelectSearchFile?.(item.id);
  };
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
    <div className="titlebar-actions">
      {props.onToggleLeftPanel && (
        <button
          type="button"
          className={`titlebar-icon-btn ${props.leftPanelVisible ? 'active' : ''}`}
          aria-label={props.leftPanelVisible ? 'Hide left sidebar' : 'Show left sidebar'}
          aria-pressed={Boolean(props.leftPanelVisible)}
          title={props.leftPanelVisible ? 'Hide left sidebar' : 'Show left sidebar'}
          onClick={props.onToggleLeftPanel}
        >
          {props.leftPanelVisible ? <PanelLeftClose /> : <PanelLeftOpen />}
        </button>
      )}
      <button
        type="button"
        className={`titlebar-icon-btn ${searchOpen ? 'active' : ''}`}
        aria-label={`Search conversations and files (${mod}+K)`}
        aria-expanded={searchOpen}
        title={`Search conversations and files (${mod}+K)`}
        onClick={() => {
          setOpenMenu('');
          setSearchOpen(value => !value);
        }}
      >
        <Search />
      </button>
    </div>
    <div className="titlebar-title" data-tauri-drag-region={props.nativeWindowAction ? true : undefined}><span>{props.workspaceName}</span><small>{props.workspaceMode}</small></div>
    <div className="titlebar-drag-space" data-tauri-drag-region={props.nativeWindowAction ? true : undefined} />
    <div className="titlebar-actions titlebar-actions-right">
      {props.onToggleOverallPanels && (
        <button
          type="button"
          className={`titlebar-icon-btn ${props.allPanelsVisible ? 'active' : ''}`}
          aria-label={props.allPanelsVisible ? 'Focus center workspace' : 'Show all panels'}
          aria-pressed={Boolean(props.allPanelsVisible)}
          title={props.allPanelsVisible ? 'Focus center workspace' : 'Show all panels'}
          onClick={props.onToggleOverallPanels}
        >
          <Columns2 />
        </button>
      )}
      {props.onToggleRightPanel && (
        <button
          type="button"
          className={`titlebar-icon-btn ${props.rightPanelVisible ? 'active' : ''}`}
          aria-label={props.rightPanelVisible ? 'Hide right sidebar' : 'Show right sidebar'}
          aria-pressed={Boolean(props.rightPanelVisible)}
          title={props.rightPanelVisible ? 'Hide right sidebar' : 'Show right sidebar'}
          onClick={props.onToggleRightPanel}
        >
          {props.rightPanelVisible ? <PanelRightClose /> : <PanelRightOpen />}
        </button>
      )}
    </div>
    {props.nativeWindowAction && !isMac && <div className="titlebar-window-controls"><button aria-label="Minimize" onClick={() => props.nativeWindowAction?.('minimize')}><Minus /></button><button aria-label="Maximize" onClick={() => props.nativeWindowAction?.('toggle_maximize')}><Square /></button><button className="close" aria-label="Close preview" onClick={() => props.nativeWindowAction?.('close')}><X /></button></div>}
    {searchOpen && (
      <div className="titlebar-search-popover" role="dialog" aria-label="Search conversations and files">
        <div className="titlebar-search-header">
          <select
            aria-label="Search scope"
            className="titlebar-search-scope"
            value={searchScope}
            onChange={event => setSearchScope(event.target.value as SearchScope)}
          >
            <option value="conversations">Conversations</option>
            <option value="files">Files</option>
            <option value="all">All</option>
          </select>
          <input
            ref={searchInputRef}
            type="search"
            className="titlebar-search-input"
            aria-label="Search conversations and files"
            placeholder={searchScope === 'files' ? 'Search files in workspace...' : searchScope === 'all' ? 'Search conversations and files...' : 'Search for conversations...'}
            value={searchQuery}
            onChange={event => setSearchQuery(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                setSelectedIndex(i => Math.min(i + 1, Math.max(0, searchResults.length - 1)));
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                setSelectedIndex(i => Math.max(0, i - 1));
              } else if (event.key === 'Enter' && searchResults[selectedIndex]) {
                event.preventDefault();
                openResult(searchResults[selectedIndex]);
              }
            }}
          />
          {searchQuery && (
            <button type="button" className="titlebar-icon-btn" aria-label="Clear search" onClick={() => setSearchQuery('')}>
              <X />
            </button>
          )}
        </div>
        <div className="titlebar-search-results" role="listbox">
          {searchResults.length === 0 ? (
            <div className="titlebar-search-empty">No matching {searchScope === 'files' ? 'files' : 'conversations'} found.</div>
          ) : (
            searchResults.map((entry, idx) => (
              <button
                key={`${entry.kind}:${entry.id}`}
                type="button"
                role="option"
                aria-selected={idx === selectedIndex}
                className={`titlebar-search-item ${idx === selectedIndex ? 'selected' : ''}`}
                onClick={() => openResult(entry)}
              >
                {entry.kind === 'chat' ? <MessageSquare /> : <FileCode />}
                <span className="titlebar-search-item-title">{entry.title}</span>
                {entry.subtitle && <small className="titlebar-search-item-sub">{entry.subtitle}</small>}
                {entry.age && <span className="titlebar-search-item-age">{entry.age}</span>}
              </button>
            ))
          )}
        </div>
      </div>
    )}
  </div>;
}
