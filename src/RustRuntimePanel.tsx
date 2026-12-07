import { useCallback, useEffect, useRef, useState } from 'react';

import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

import {readTextAttachments,attachmentPrompt} from './native-text-attachments.mjs';
import {readImageAttachments} from './native-image-attachments.mjs';
import VirtualRows from './VirtualRows.jsx';
import NativeActivityTimeline from './NativeActivityTimeline';
import { recentCompanionMessages } from './native-companion-history';
import NativeAuthDialog from './NativeAuthDialog';
import NativeSshSetup, { readSshPreference, sshPreferenceKey, type SshBinding, type SshTarget } from './NativeSshSetup';
import NativeAutoroute from './NativeAutoroute';
import NativeWorkflow from './NativeWorkflow';
import NativeAgentContext from './NativeAgentContext';
import NativeRecoveredTasks from './NativeRecoveredTasks';
import AtMentionMenu, { type MentionItem } from "./AtMentionMenu";
import { activeAtMention, applyAtMention } from "./at-mentions.js";
import ModelPicker from './ModelPicker';
import NativeAttachmentMenu from './NativeAttachmentMenu';
import UnityModePicker, { isUnityProvider, modeForProvider, unityRoute, useAiModeDefault, type ModeChoice } from './UnityModePicker';

import type { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';

import { nativeRuntime as api, type NativeProvider, type NativeTarget, type NativeSession, type NativeRunSummary, type NativeEvent, type NativeActivity, type NativeSkillDraft, type AgentContextSelection, type ApprovalReview, type ContextStatus } from './desktop/native-runtime';

const blank = (): NativeProvider => ({ id: crypto.randomUUID(), name: 'Local Ollama', kind: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: '' });

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const readApprovalKey = 'cloudcode-auto-approve-workspace-reads';
const workspaceApprovalKey = 'cloudcode-auto-approve-all-workspace-actions';
const autoCompactionKey = 'cloudcode-auto-compaction';
const checkpointEnrichmentKey = 'cloudcode-checkpoint-enrichment';
const appPreferences = (globalThis as typeof globalThis & {
  cloudCodeStorage?: { getItem: (key: string) => string | null; setItem: (key: string, value: string) => Promise<void> };
});

function ApprovalCountdown({ expiresAt }: { expiresAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  return <span className="ml-2 text-xs text-amber-300">{seconds ? `${seconds}s remaining` : 'Expired'}</span>;
}

const terminalPalette = (element: HTMLElement) => {
  const styles = getComputedStyle(element);
  const token = (name: string) => styles.getPropertyValue(name).trim();
  return {
    background: token('--cc-bg-base'),
    foreground: token('--cc-text'),
    cursor: token('--cc-text'),
    selectionBackground: token('--cc-selection'),
    black: token('--cc-terminal-black'),
    brightBlack: token('--cc-text-muted'),
    red: token('--cc-danger-ink'),
    brightRed: token('--cc-danger-ink'),
    green: token('--cc-success-ink'),
    brightGreen: token('--cc-success-ink'),
    yellow: token('--cc-warning-ink'),
    brightYellow: token('--cc-warning-ink'),
    blue: token('--cc-accent-ink'),
    brightBlue: token('--cc-accent-ink'),
    magenta: token('--cc-terminal-magenta'),
    brightMagenta: token('--cc-terminal-magenta'),
    cyan: token('--cc-terminal-cyan'),
    brightCyan: token('--cc-terminal-cyan'),
    white: token('--cc-text'),
    brightWhite: token('--cc-text'),
  };
};

const label = (target: NativeTarget) => target.kind === 'local' ? 'Local PowerShell' : `SSH: ${target.alias} · ${target.root}`;

export default function RustRuntimePanel({ workspaceId, workspaceName, theme, chatId, terminalHost, repositoryDraft, onDraftConsumed, openSshSetup, onSshSetupOpened, onCreateSshWorkspace, localWorkspaces = [], onUseLocalWorkspace, approvalReview }: { workspaceId: string; workspaceName?: string; theme?: 'current' | 'dark' | 'light'; chatId?: string; terminalHost?: HTMLElement | null; repositoryDraft?: {text:string; providerId?:string}; onDraftConsumed?: () => void; openSshSetup?: boolean; onSshSetupOpened?: () => void; onCreateSshWorkspace?: (target: SshTarget) => void; localWorkspaces?: {id:string; name:string}[]; onUseLocalWorkspace?: (id:string, text:string, providerId:string) => Promise<void>; approvalReview?: ApprovalReview }) {

  const [otherChatActive, setOtherChatActive] = useState(false);
  const [agentContext,setAgentContext]=useState<AgentContextSelection|null>(null);
  const [composerMenu, setComposerMenu] = useState<'model' | 'agent' | 'skills' | 'plan' | 'more' | 'context' | null>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const menuTrigger = useRef<HTMLButtonElement | null>(null);
  const providerPanel = useRef<HTMLElement>(null);
  const [attachmentChips, setAttachmentChips] = useState<HTMLDivElement | null>(null);
  const toggleComposerMenu = (menu: NonNullable<typeof composerMenu>, button: HTMLButtonElement) => {
    menuTrigger.current = button;
    setComposerMenu(current => current === menu ? null : menu);
  };
  const configureFromComposer = () => {
    setComposerMenu(null);
    setConfigOpen(true);
    providerPanel.current?.scrollIntoView({ block: 'start' });
  };
  useEffect(() => {
    if (!composerMenu) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Element && !composerRef.current?.contains(event.target)
        && !event.target.closest('.model-picker-menu')) setComposerMenu(null);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [composerMenu]);
  useEffect(() => { setComposerMenu(null); setCompactionExpanded(false); setCheckpointOpen(false); }, [workspaceId, chatId]);
  useEffect(() => {
    const show = () => setComposerMenu('agent');
    window.addEventListener('cloudcode-open-agent-settings', show);
    return () => window.removeEventListener('cloudcode-open-agent-settings', show);
  }, []);
  useEffect(() => {
    if (composerMenu) composerRef.current?.querySelector<HTMLElement>('.native-composer-options')?.focus();
  }, [composerMenu]);
  const [configOpen, setConfigOpen] = useState(true);
  useEffect(() => {
    const openSettings = () => { setConfigOpen(true); providerPanel.current?.scrollIntoView({ block: 'start' }); };
    window.addEventListener('cloudcode-open-model-settings', openSettings);
    return () => window.removeEventListener('cloudcode-open-model-settings', openSettings);
  }, []);
  const [checking, setChecking] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);

  const closeAuth = useCallback(() => setAuthOpen(false), []);

  const [profiles, setProfiles] = useState<NativeProvider[]>([]), [profile, setProfile] = useState<NativeProvider>(blank), [key, setKey] = useState('');
  const [mode, setMode] = useState<ModeChoice>('default');
  const appMode = useAiModeDefault();

  const [models, setModels] = useState<string[]>([]), [ready, setReady] = useState(false), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false);

  const [composerCatalog, setComposerCatalog] = useState<{id: string; models: string[]; error?: string} | null>(null);
  useEffect(() => {
    if (composerMenu !== 'model' || !profiles.some(saved => saved.id === profile.id)
      || ['autoroute', 'claude', 'grok'].includes(profile.kind)) return;
    let current = true;
    void api.models(profile.id).then(items => {
      if (current) setComposerCatalog({id: profile.id, models: [...new Set(items)]});
    }).catch(error => {
      if (current) setComposerCatalog({id: profile.id, models: [], error: message(error)});
    });
    return () => { current = false; };
  }, [composerMenu, profile.id, profile.kind, profiles]);

  const [sessions, setSessions] = useState<NativeSession[]>([]), [sessionId, setSessionId] = useState('');
  const current = sessions.find(tab => tab.id === sessionId);

  const binding = (globalThis as typeof globalThis & { cloudCodeDesktop?: {
    remoteWorkspace?: (id: string) => SshBinding | null;
  } }).cloudCodeDesktop?.remoteWorkspace?.(workspaceId) || null;
  const [remoteRequested, setRemoteRequested] = useState(false);
  const remote = !!binding || remoteRequested || current?.target.kind === 'ssh';
  const [loadedScope, setLoadedScope] = useState('');
  const [sshSetup, setSshSetup] = useState(false);
  const [rememberedSsh, setRememberedSsh] = useState(() => readSshPreference(workspaceId));
  const [runs, setRuns] = useState<NativeRunSummary[]>([]), [runId, setRunId] = useState(''), [running, setRunning] = useState(false), [resumeId, setResumeId] = useState('');
  useEffect(() => {
    if (openSshSetup && !running) {
      setSshSetup(true);
      onSshSetupOpened?.();
    }
  }, [openSshSetup, onSshSetupOpened, running]);


  const [attachments,setAttachments]=useState<{name:string;content:string}[]>([]);
  const [images,setImages]=useState<{name:string;data:string}[]>([]);
  const [imageLoading,setImageLoading]=useState(false);
  const imageSelection=useRef(0);
  useEffect(()=>{imageSelection.current++;setImages([]);setImageLoading(false);return()=>{imageSelection.current++;};},[workspaceId,chatId]);
  const attachmentSelection=useRef(0);
  useEffect(()=>{attachmentSelection.current++;setAttachments([]);return()=>{attachmentSelection.current++;};},[workspaceId,chatId]);
  const [prompt, setPrompt] = useState(''), [plan, setPlan] = useState(true), [steering, setSteering] = useState(''), [command, setCommand] = useState('');
  const [autoApproveReads, setAutoApproveReads] = useState(() => {
    const value = appPreferences.cloudCodeStorage?.getItem(readApprovalKey);
    return value == null || value === 'true';
  });
  const [autoApproveWorkspace, setAutoApproveWorkspace] = useState(
    () => appPreferences.cloudCodeStorage?.getItem(workspaceApprovalKey) === 'true'
  );
  const [savingApprovalPreference, setSavingApprovalPreference] = useState(false);
  const [contextStatus, setContextStatus] = useState<ContextStatus | null>(null);
  const [compacting, setCompacting] = useState(false);
  const [compactionExpanded, setCompactionExpanded] = useState(false);
  const [checkpointOpen, setCheckpointOpen] = useState(false);
  const [autoCompact, setAutoCompact] = useState(() => {
    const value = appPreferences.cloudCodeStorage?.getItem(autoCompactionKey);
    return value == null || value !== 'false';
  });
  const [checkpointEnrichment, setCheckpointEnrichment] = useState(() => {
    const value = appPreferences.cloudCodeStorage?.getItem(checkpointEnrichmentKey);
    return value === 'true';
  });
  const targetContextRunId = runId || resumeId || runs[runs.length - 1]?.id || undefined;
  useEffect(() => {
    let alive = true;
    void api.contextStatus(workspaceId, chatId, targetContextRunId, profile.id).then(status => {
      if (alive) {
        setContextStatus(status);
        setAutoCompact(status.autoCompact);
      }
    }).catch(() => {});
    return () => { alive = false; };
  }, [workspaceId, chatId, targetContextRunId, profile.id, composerMenu, runs.length]);
  const toggleAutoCompaction = async (enabled: boolean) => {
    setSavingApprovalPreference(true);
    try {
      const storage = appPreferences.cloudCodeStorage;
      if (storage) await storage.setItem(autoCompactionKey, String(enabled));
      else await invoke('ide_setting_write', { key: autoCompactionKey, value: String(enabled) });
      setAutoCompact(enabled);
      setContextStatus(current => current ? { ...current, autoCompact: enabled } : current);
    } catch (error) {
      setNotice(message(error));
    } finally {
      setSavingApprovalPreference(false);
    }
  };
  const toggleCheckpointEnrichment = async (enabled: boolean) => {
    setSavingApprovalPreference(true);
    try {
      const storage = appPreferences.cloudCodeStorage;
      if (storage) await storage.setItem(checkpointEnrichmentKey, String(enabled));
      else await invoke('ide_setting_write', { key: checkpointEnrichmentKey, value: String(enabled) });
      setCheckpointEnrichment(enabled);
    } catch (error) {
      setNotice(message(error));
    } finally {
      setSavingApprovalPreference(false);
    }
  };
  const runCompact = async () => {
    setCompacting(true);
    try {
      const status = await api.compactConversation(workspaceId, chatId, targetContextRunId, profile.id);
      setContextStatus(status);
      setNotice('Earlier conversation compacted.');
    } catch (error) {
      setNotice(message(error));
    } finally {
      setCompacting(false);
    }
  };
  const changeApprovalPreference = async (key: string, enabled: boolean) => {
    setSavingApprovalPreference(true);
    try {
      const storage = appPreferences.cloudCodeStorage;
      if (storage) await storage.setItem(key, String(enabled));
      else await invoke('ide_setting_write', { key, value: String(enabled) });
      if (key === readApprovalKey) setAutoApproveReads(enabled);
      else setAutoApproveWorkspace(enabled);
    } catch (error) {
      setNotice(message(error));
    } finally {
      setSavingApprovalPreference(false);
    }
  };
  const selectImages = (files: File[]) => {
    const selection = ++imageSelection.current;
    setImageLoading(true);
    void readImageAttachments(files).then(items => {
      if (selection === imageSelection.current) setImages(items);
    }).catch(error => {
      if (selection === imageSelection.current) setNotice(message(error));
    }).finally(() => {
      if (selection === imageSelection.current) setImageLoading(false);
    });
  };
  const selectAttachments = (files: File[]) => {
    const selection = ++attachmentSelection.current;
    void readTextAttachments(files).then(items => {
      if (selection === attachmentSelection.current) setAttachments(items);
    }).catch(error => {
      if (selection === attachmentSelection.current) setNotice(message(error));
    });
  };

  const historyScope = workspaceId + ':' + (chatId || '');
  const [historyPosition, setHistoryPosition] = useState({ scope: historyScope, offset: 0 });
  const historyOffset = historyPosition.scope === historyScope ? historyPosition.offset : 0;
  const [historyRevision, refreshHistory] = useState(0);
  useEffect(() => {
    setHistoryPosition(current => current.scope === historyScope ? current : { scope: historyScope, offset: 0 });
  }, [historyScope]);
  const [activity, setActivity] = useState<NativeActivity|null>(null), [answer, setAnswer] = useState(''), [approval, setApproval] = useState<NativeEvent | null>(null);
  const approvalCard = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!approvalReview || approvalReview.expiresAt <= Date.now()) return;
    let alive = true;
    void api.active(workspaceId).then(active => {
      if (!alive) return;
      if (active?.runId !== approvalReview.runId || active.approval?.approvalId !== approvalReview.approvalId) {
        setNotice('This approval is no longer pending.');
        return;
      }
      activeRun.current = active.runId;
      setRunId(active.runId);
      setSessionId(active.sessionId);
      setActivity(active.activity || null);
      setRunning(true);
      setOtherChatActive(false);
      setApproval(active.approval);
    }).catch(error => { if (alive) setNotice(message(error)); });
    return () => { alive = false; };
  }, [approvalReview, workspaceId]);
  useEffect(() => {
    if (approvalReview && approval?.approvalId === approvalReview.approvalId && approval.runId === approvalReview.runId) {
      const frame = requestAnimationFrame(() => {
        approvalCard.current?.focus({ preventScroll: true });
        approvalCard.current?.scrollIntoView({ block: 'nearest' });
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [approvalReview, approval]);

  const historyScroll=useRef<HTMLElement>(null);
  const terminalRoot = useRef<HTMLDivElement>(null), terminal = useRef<Terminal | null>(null), selected = useRef('');

  const buffers = useRef(new Map<string, { chunks: Uint8Array[]; bytes: number }>()), activeRun = useRef('');

  const completedRuns=useRef(new Set<string>());
  const starting = useRef(false), queued = useRef<NativeEvent[]>([]), handleEvent = useRef<(event: NativeEvent) => void>(() => {});

  const sessionSnapshot = useRef<NativeSession[]>([]), closing = useRef(new Set<string>());

  useEffect(() => { sessionSnapshot.current = sessions; }, [sessions]);

  const mounted = useRef(true);

  const formatError = (error: unknown) => {
    const text = message(error);
    if (remote && /host key verification failed/i.test(text)) {
      return text + '\nVerify the server fingerprint in your SSH terminal before trusting the host.';
    }
    if (remote && /permission denied|batchmode/i.test(text)) {
      return text + '\nSSH agent tools cannot prompt for a password. Check that the correct key is available to OpenSSH.';
    }
    return text;
  };
  const perform = async (work: () => Promise<void>) => { setBusy(true); setNotice(''); try { await work(); } catch (error) { setNotice(formatError(error)); } finally { if (mounted.current) setBusy(false); } };

  useEffect(() => {

    mounted.current = true; let alive = true; let off: (() => void) | undefined;
    setPrompt('');
    setMode('default');

    void (async () => {

      const handle = (event: NativeEvent) => {

        if (event.runId && event.runId !== activeRun.current && starting.current) { queued.current.push(event); return; }

        if (!alive) return;

        if (event.sessionId && (event.kind === 'terminal-data' || event.kind === 'command-output')) {

          const data = event.bytes ? new Uint8Array(event.bytes) : new TextEncoder().encode(event.text || '');

          const cache = buffers.current.get(event.sessionId) || { chunks: [], bytes: 0 };

          cache.chunks.push(data); cache.bytes += data.byteLength;

          let truncated = false;

          while (cache.bytes > 1048576 && cache.chunks.length) { cache.bytes -= cache.chunks.shift()!.byteLength; truncated = true; }

          buffers.current.set(event.sessionId, cache);

          if (selected.current === event.sessionId) { if (truncated) { terminal.current?.reset(); terminal.current?.writeln('[Earlier output truncated]'); cache.chunks.forEach(chunk => terminal.current?.write(chunk)); } else terminal.current?.write(data); }

        }

        if (event.kind === 'terminal-exit') {

          setSessions(items => items.map(item => item.id === event.sessionId ? { ...item, exited: true } : item));

          const previous = sessionSnapshot.current.find(item => item.id === event.sessionId);

          if (selected.current === event.sessionId && previous?.target.kind === 'ssh' && !closing.current.has(previous.id)) {

            if (activeRun.current) void api.cancel(activeRun.current).catch(() => {});
            setRemoteRequested(true);
            setNotice('SSH disconnected. Reconnect to continue a remote task.');

          }

        }

        if (!event.runId) return;
        if(event.kind==='state'&&['completed','failed','cancelled'].includes(event.state||'')){completedRuns.current.add(event.runId);while(completedRuns.current.size>100)completedRuns.current.delete(completedRuns.current.values().next().value!);}

        if (event.runId !== activeRun.current) return;

        if (event.kind === 'route') setNotice(event.text || 'Switching selected model');

        if (event.kind === 'harness-continue') setAnswer('');
        if (event.kind === 'text') setAnswer(value => (value + (event.text || '')).slice(-65536));

        if (event.kind === 'approval') setApproval(event);

        if (event.kind === 'approval-closed') setApproval(null);
        if (event.kind === 'compaction' && event.status) setContextStatus(event.status);

        if(event.activity)setActivity(event.activity);

        if (event.kind === 'state' && ['completed', 'failed', 'cancelled'].includes(event.state || '')) { setRunning(false); setApproval(null); if (event.state === 'completed') { setResumeId(''); setMode('default'); } refreshHistory(value => value + 1); void api.records(workspaceId, chatId).then(value => { if (alive) setRuns(chatId ? value.filter(run => run.chatId === chatId) : value); }).catch(error => { if (alive) setNotice(message(error)); }); void api.contextStatus(workspaceId, chatId, event.runId || undefined, profile.id).then(status => { if (alive) setContextStatus(status); }).catch(() => {}); }

      };

      handleEvent.current = handle;

      off = await api.listen(handle);

      if (!alive) { off(); return; }

      const [saved, tabs, allHistory, state] = await Promise.all([api.providers(), api.terminals(workspaceId), api.records(workspaceId, chatId), api.active(workspaceId)]);

      if (!alive) return;

      const history = chatId ? allHistory.filter(run => run.chatId === chatId) : allHistory;
      setAnswer('');
      setActivity(null); setResumeId(''); setApproval(null); setRunning(false); setRunId(''); setOtherChatActive(false); activeRun.current = '';
      setProfiles(saved); if (saved.length) setProfile(saved[0]); setConfigOpen(open => open && !saved[0]?.model); setSessions(tabs); setSessionId((tabs.find(tab => tab.id === selected.current) || tabs.find(tab => !tab.exited && (binding ? tab.target.kind === 'ssh' : tab.target.kind === 'local')))?.id || ''); setRuns(history);
      setLoadedScope(`${workspaceId}:${chatId || ''}`);

      if (state && chatId && state.chatId !== chatId) { setOtherChatActive(true); setNotice('Another chat in this workspace has an active task. Return to that chat to steer, approve, or stop it.'); }
      if (state && (!chatId || state.chatId === chatId)) { activeRun.current = state.runId; setRunId(state.runId); setSessionId(state.sessionId); setRunning(true); setApproval(state.approval); setActivity(state.activity||history.find(run=>run.id===state.runId)?.activity||null); }

    })().catch(error => { if (alive) setNotice(message(error)); });

    return () => { alive = false; mounted.current = false; off?.(); };

  }, [workspaceId, chatId]);

  useEffect(() => {

    selected.current = sessionId;

    if (!terminalRoot.current || !sessionId) return;

    let cancelled = false;
    let dispose: (() => void) | undefined;
    void Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]).then(([{ Terminal }, { FitAddon }]) => {
      if (cancelled || !terminalRoot.current) return;
      const view = new Terminal({ fontSize: 12, scrollback: 5000, convertEol: true, theme: terminalPalette(terminalRoot.current) });

      const fit = new FitAddon(); view.loadAddon(fit); view.open(terminalRoot.current); terminal.current = view;

      buffers.current.get(sessionId)?.chunks.forEach(chunk => view.write(chunk));

      const input = view.onData(data => { void api.write(sessionId, data).catch(error => setNotice(message(error))); });

      const observer = new ResizeObserver(() => { if (!terminalRoot.current?.clientWidth || !terminalRoot.current.clientHeight) return; fit.fit(); void api.resize(sessionId, view.rows, view.cols).catch(() => {}); }); observer.observe(terminalRoot.current);

      const resize = view.onResize(size => { void api.resize(sessionId, size.rows, size.cols).catch(() => {}); });

      dispose = () => { observer.disconnect(); input.dispose(); resize.dispose(); view.dispose(); terminal.current = null; };
    }).catch(error => { if (!cancelled) setNotice(message(error)); });

    return () => { cancelled = true; dispose?.(); };

  }, [sessionId]);

  useEffect(() => {
    if (terminal.current && terminalRoot.current) {
      terminal.current.options.theme = terminalPalette(terminalRoot.current);
    }
  }, [theme]);

  const signInOnly = profile.kind === 'claude' || profile.kind === 'grok';
  const officialApi = profile.kind === 'claude-api' || profile.kind === 'grok-api';
  const cli = signInOnly || profile.kind === 'codex' || profile.kind === 'antigravity';

  const save = async () => { const secret = key; setKey(''); await api.saveProvider(profile, cli ? undefined : secret || undefined); setProfiles(await api.providers()); setReady(false); };

  const completedResume = runs.some(item => item.id === resumeId && item.status === 'completed');
  const resumeRun = runs.find(item => item.id === resumeId);
  const resumeProfile = resumeRun?.providerId && (unityRoute(modeForProvider(resumeRun.providerId)) || profiles.find(item => item.id === resumeRun.providerId));
  const route = unityRoute(mode === 'default' ? appMode : mode);
  const runProfile = resumeProfile || route || profile;
  const runSignInOnly = runProfile.kind === 'claude' || runProfile.kind === 'grok';
  const resumeTarget = resumeRun?.target;
  const targetMatches = !resumeTarget || JSON.stringify(resumeTarget) === JSON.stringify(current?.target || {kind:'local'});
  const resumePlan = resumeRun?.plan ?? plan;
  useEffect(() => { setReady(false); }, [runProfile.id,runProfile.model]);
  const latestRun = runs.at(-1);
  const stoppedRun = latestRun && ['failed', 'interrupted', 'cancelled'].includes(latestRun.status) ? latestRun : null;
  const needsTerminal = current?.exited || (remote && current?.target.kind !== 'ssh');
  const block = otherChatActive ? { text: 'Another chat in this workspace has an active task. Switch to that chat to manage it.' }
    : completedResume ? { text: 'This task is complete. Start a new task to continue.', action: 'new' }
    : resumeRun?.providerId && (!resumeProfile || (resumeRun.model !== resumeProfile.model && !isUnityProvider(resumeRun.providerId))) ? { text: 'Restore the saved provider and model before resuming this task.', action: 'model' }
    : !runProfile.model.trim() ? { text: 'Choose a model before sending.', action: 'model' }
    : !targetMatches ? { text: 'Select the original workspace execution target to resume.', action: 'terminal' }
    : needsTerminal ? { text: remote ? 'Open an SSH terminal to run a task on the remote host.' : 'The terminal disconnected. Open a new tab to continue.', action: 'terminal' }
    : imageLoading ? { text: 'Preparing attached images…' }
    : !resumePlan && !ready ? { text: 'Agent tools have not been verified for this model.', action: 'probe' }
    : null;
  const canSend = !runSignInOnly && !busy && !running && !savingApprovalPreference && !block;
  const unity = activity?.unity;
  const runProbe = () => void perform(async () => {
    setChecking(true);
    try {
      if (runProfile === profile) await save();
      const result = await api.probe(runProfile.id);
      setReady(result);
      setNotice(result ? 'Ready for agent tools.' : 'Chat only: model did not return a tool call. Use Plan Mode or select another model.');
    } finally { setChecking(false); }
  });
  const openTerminal = async (target: NativeTarget) => {
    const id = await api.open(workspaceId, target);
    setRemoteRequested(target.kind === 'ssh');
    setSessions(await api.terminals(workspaceId));
    setSessionId(id);
  };
  const openTerminalTab = () => void perform(() => openTerminal({ kind: 'local' }));
  const useLocalWorkspace = () => {
    setRemoteRequested(false);
    setSessionId(sessions.find(tab => !tab.exited && tab.target.kind === 'local')?.id || '');
    setNotice('New tasks will use this local workspace.');
  };
  const lastSshTarget = current?.target.kind === 'ssh' ? current.target
    : sessions.filter(tab => tab.target.kind === 'ssh').at(-1)?.target;
  const connectSsh = async (target: SshTarget, remember: boolean) => {
    setNotice('');
    await openTerminal(target);
    if (remember) {
      try {
        const storage = (globalThis as typeof globalThis & { cloudCodeStorage?: {
          setItem: (key: string, value: string) => Promise<void>;
        } }).cloudCodeStorage;
        const key = sshPreferenceKey(workspaceId), value = JSON.stringify(target);
        if (storage) await storage.setItem(key, value);
        else await invoke('ide_setting_write', { key, value });
        setRememberedSsh(target);
      } catch {
        setNotice('SSH terminal opened. CloudCode could not remember this destination.');
      }
    }
  };

  const [history,setHistory]=useState<Awaited<ReturnType<typeof api.history>>&{scope:string}>({messages:[],total:0,offset:0,scope:''});
  useEffect(()=>{let alive=true;void api.history(workspaceId,chatId,historyOffset).then(value=>{if(alive)setHistory({...value,scope:historyScope});}).catch(error=>{if(alive)setNotice(message(error));});return()=>{alive=false;};},[workspaceId,chatId,historyScope,historyOffset,historyRevision]);
  const agentPanel = useRef<HTMLElement>(null);
  const renderedChat = useRef(false);
  const canReclaimChat = !busy && !running && !otherChatActive && !approval
    && !prompt && !attachments.length && !images.length && !imageLoading;
  useEffect(() => {
    if (history.scope !== historyScope) return;
    if (history.total > 0) {
      renderedChat.current = true;
      return;
    }
    if (!renderedChat.current || !canReclaimChat || !/Windows/i.test(navigator.userAgent)) return;

    const listeners = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      timer = setTimeout(() => {
        if (!agentPanel.current?.checkVisibility() || document.querySelector('[role="dialog"]')) return;
        renderedChat.current = false;
        listeners.abort();
        void invoke('window_action', { action: 'reclaim_idle_chat' }).catch(() => {});
      }, 30_000);
    };
    for (const event of ['pointerdown', 'keydown', 'wheel', 'visibilitychange']) {
      document.addEventListener(event, schedule, { capture: true, passive: true, signal: listeners.signal });
    }
    schedule();
    return () => {
      listeners.abort();
      clearTimeout(timer);
    };
  }, [history.scope, history.total, historyScope, canReclaimChat]);
  const [reflection, setReflection] = useState<{runId: string; scope: string; draft?: NativeSkillDraft; error?: string} | null>(null);
  const [reflectionBusy, setReflectionBusy] = useState(false);
  const reflectionScope = workspaceId + ':' + (chatId || '');
  const currentReflection = reflection?.scope === reflectionScope ? reflection : null;
  const generateReflection = async () => {
    if (!currentReflection || reflectionBusy) return;
    setReflectionBusy(true);
    try {
      const draft = await api.distillSkill(workspaceId, chatId, currentReflection.runId);
      setReflection({...currentReflection, draft, error: undefined});
    } catch (error) {
      setReflection({...currentReflection, error: message(error)});
    } finally {
      setReflectionBusy(false);
    }
  };
  const saveReflection = async () => {
    if (!currentReflection?.draft || reflectionBusy) return;
    setReflectionBusy(true);
    try {
      await invoke('agent_skill_save', {draft: currentReflection.draft});
      window.dispatchEvent(new Event('cloudcode-skills-updated'));
      setNotice('Skill saved. Use @' + currentReflection.draft.tag.trim().replace(/^@/, '') + ' on a future task.');
      setReflection(null);
    } catch (error) {
      setReflection({...currentReflection, error: message(error)});
    } finally {
      setReflectionBusy(false);
    }
  };
  const [promptCursor, setPromptCursor] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [skillMentions, setSkillMentions] = useState<MentionItem[]>([]);
  const promptInput = useRef<HTMLTextAreaElement>(null);
  const mentionKeys = useRef<(event: React.KeyboardEvent<HTMLTextAreaElement>) => boolean>(() => false);
  const mention = running || mentionDismissed ? null : activeAtMention(prompt, promptCursor);
  const mentionOpen = Boolean(mention);
  useEffect(() => {
    if (!mentionOpen) return;
    let active = true;
    void invoke<{skills: {tag: string; description: string}[]; builtinSkills: {tag: string; description: string}[]}>('agent_context_catalog').then(catalog => {
      if (active) setSkillMentions([...catalog.builtinSkills, ...catalog.skills].map(skill => ({tag: skill.tag, label: 'Skill', category: 'Skills', description: skill.description})));
    }).catch(() => { if (active) setSkillMentions([]); });
    return () => { active = false; };
  }, [mentionOpen]);
  const conversation=history.scope===historyScope?history.messages:[];
  const latestRunMessage = historyOffset === 0 && runId
    ? conversation.filter(item => item.runId === runId).at(-1)
    : undefined;
  const streamingReply = latestRunMessage?.role === 'user' ? answer : '';
  const failedActionHistory = runs.slice().reverse().filter(item => !running || item.id !== runId).flatMap(item =>
    (item.failedActions || []).map(step => ({runId:item.id,prompt:item.promptPreview,step})));

  const selectResume = (id: string) => {
    setResumeId(id);
    const record = runs.find(run => run.id === id);
    if (!record?.target) return;
    const target = record.target;
    setRemoteRequested(target.kind === 'ssh');
    setSessionId(sessions.find(tab => !tab.exited && JSON.stringify(tab.target) === JSON.stringify(target))?.id || '');
    setPlan(record.plan);
  };

  useEffect(()=>()=>{void invoke('companion_publish',{context:null}).catch(()=>{});},[workspaceId,chatId]);
  useEffect(()=>{let alive=true;let off:(()=>void)|undefined;void listen<{workspaceId:string;chatId?:string;runId:string}>('native-companion-run',event=>{const value=event.payload;if(value.workspaceId!==workspaceId||value.chatId!==(chatId||null))return;activeRun.current=value.runId;setRunId(value.runId);setAnswer('');setActivity(null);setRunning(!completedRuns.current.has(value.runId));void Promise.all([api.active(workspaceId),api.records(workspaceId,chatId)]).then(async([active,records])=>{if(!alive||activeRun.current!==value.runId)return;let record=records.find(item=>item.id===value.runId);if(completedRuns.current.has(value.runId)&&record&&!['completed','failed','cancelled'].includes(record.status)){records=await api.records(workspaceId,chatId);record=records.find(item=>item.id===value.runId);}if(!alive||activeRun.current!==value.runId)return;const finished=completedRuns.current.has(value.runId)||Boolean(record&&['completed','failed','cancelled'].includes(record.status));setRunning(!finished&&active?.runId===value.runId);setApproval(finished?null:active?.approval||null);setRuns(records);refreshHistory(current=>current+1);}).catch(error=>{if(alive)setNotice(message(error));});}).then(value=>{if(alive)off=value;else value();});return()=>{alive=false;off?.();};},[workspaceId,chatId]);
  useEffect(()=>{const timer=setTimeout(()=>{void invoke('companion_publish',{context:{workspaceId,chatId:chatId||null,providerId:runProfile.id,agentContext:runs.find(item=>item.id===resumeId)?.context||agentContext,sessionId:sessionId||'00000000-0000-0000-0000-000000000000',workspaceName:workspaceName||workspaceId,provider:runProfile.name,model:runProfile.model,plan:resumePlan,busy:running,canSend,approval:Boolean(approval),messages:recentCompanionMessages(runs),streaming:answer.slice(-8000),status:running?'Working':'Ready',notice:notice.slice(0,1000)}}).catch(()=>{});},250);return()=>clearTimeout(timer);},[workspaceId,workspaceName,chatId,runProfile.id,runProfile.name,runProfile.model,sessionId,resumePlan,running,canSend,approval,answer,notice,runs,agentContext,resumeId]);
  const terminalView = <>

    <div className="flex flex-wrap gap-2">
      {!binding && <button type="button" disabled={busy || running} onClick={openTerminalTab}>+ New terminal tab</button>}
      <button type="button" className="cc-btn cc-btn-secondary" disabled={busy || running}
        onClick={() => setSshSetup(true)}>{binding ? 'Connect workspace over SSH' : 'Add SSH connection'}</button>
    </div>
    {sshSetup && <NativeSshSetup binding={binding}
      initial={lastSshTarget?.kind === 'ssh' ? lastSshTarget : rememberedSsh}
      close={() => setSshSetup(false)} connect={connectSsh} createWorkspace={onCreateSshWorkspace && (target => { setSshSetup(false); onCreateSshWorkspace(target); })} />}

    <div className="flex flex-wrap gap-2">{sessions.map(tab => <div key={tab.id} className="flex gap-1"><button disabled={running} aria-pressed={sessionId === tab.id} onClick={() => { setSessionId(tab.id); setRemoteRequested(tab.target.kind === 'ssh'); }}>{label(tab.target)}{tab.exited ? ' (disconnected)' : ''}</button><button aria-label="Close terminal tab" disabled={running} onClick={() => void perform(async () => { closing.current.add(tab.id); await api.close(tab.id); buffers.current.delete(tab.id); setSessions(items => items.filter(item => item.id !== tab.id)); if (sessionId === tab.id) setSessionId(''); })}>×</button></div>)}</div>

    <div ref={terminalRoot} className="h-52 min-h-40 shrink-0 rounded-lg bg-neutral-950 p-2 overflow-hidden" aria-label="Native interactive terminal" onPasteCapture={event => { const text = event.clipboardData.getData('text'); if (text.includes('\n') || text.includes('\r')) { event.preventDefault(); event.stopPropagation(); setCommand(text.replace(/\r\n?/g, '\n')); setNotice('Multiline paste is ready below. Review it before pressing Run.'); } }} />

    <div className="flex gap-2"><textarea aria-label="Review terminal command" rows={2} className="flex-1 bg-neutral-900 rounded-lg p-2 font-mono" value={command} onChange={event => setCommand(event.target.value)} /><button disabled={!current || current.exited || !command.trim()} onClick={() => void perform(async () => { await api.write(sessionId, command.replace(/\r\n?/g, '\n').replace(/\n/g, '\r') + '\r'); setCommand(''); })}>Run</button><button disabled={!current || current.exited} onClick={() => void api.write(sessionId, '\x03').catch(error => setNotice(message(error)))}>Ctrl+C</button></div>

    <p className="text-neutral-400">Agent host: {current ? label(current.target) : remote ? 'Connect the SSH terminal first' : 'Local workspace'}. Command results are saved in task activity; an open terminal also shows streamed output. SSH file tools require Python 3.</p>

  </>;

  useEffect(() => {
    if (!repositoryDraft || running || loadedScope !== `${workspaceId}:${chatId || ''}`) return;
    setPlan(true);
    if (repositoryDraft.providerId) {
      const nextMode = modeForProvider(repositoryDraft.providerId);
      setMode(nextMode);
      const model = profiles.find(item => item.id === repositoryDraft.providerId);
      if (model) setProfile(model);
    }
    setPrompt(value => value ? value + "\n\n" + repositoryDraft.text : repositoryDraft.text);
    onDraftConsumed?.();
  }, [repositoryDraft, running, loadedScope, workspaceId, chatId, profiles, onDraftConsumed]);

  const activeContext = runs.find(item => item.id === resumeId)?.context || agentContext;
  const fetchModels = async () => { setModels([]); await save(); const fetched = [...new Set(await api.models(profile.id))]; setModels(fetched); setComposerCatalog({id: profile.id, models: fetched}); setNotice(profile.kind === 'autoroute' ? 'Autoroute chooses a model from your connected providers. Select auto/coding or auto/offline.' : fetched.length ? `Loaded ${fetched.length} models. Choose one under Fetched models.` : 'No models were returned by this connection.'); };

  return <section ref={agentPanel} className="cc-native-controls cc-agent flex flex-col min-h-0 min-w-0 flex-1 gap-3" aria-label="Native agent and terminal">

    <div className="native-chat-scroll">
    <section ref={providerPanel} aria-label="AI provider and model" className="cc-provider-panel">
      <div className="flex flex-wrap items-center gap-3">
        <strong>{runProfile.name || 'No provider'}</strong>
        {runProfile === profile && (profile.kind === 'autoroute' || models.length > 0) ? <ModelPicker label="Active model"
          models={profile.kind === 'autoroute' ? ['auto/coding', 'auto/offline'] : models} value={profile.model}
          disabled={busy || checking || running} checks={ready ? { [profile.model]: { status: 'ready' } } : {}}
          onChange={model => { setProfile({ ...profile, model }); setReady(false); }} />
          : <span className="text-neutral-300">{runProfile.model || 'No model selected'}</span>}
        {running && unity && <span className="cc-badge text-xs" aria-live="polite">
          {unity.tier === 'Expert' ? 'Expert: Paid' : 'Worker: Local'} · {unity.paidTurnsUsed}/{unity.maxPaidTurns} Expert turns used
        </span>}
        <span className="text-xs text-neutral-400">{checking ? 'Checking tools…' : ready ? 'Tools ready' : plan ? 'Plan Mode' : 'Needs tool check'}</span>
        <button type="button" aria-controls="native-provider-setup" aria-expanded={configOpen} className="cc-btn cc-btn-secondary ml-auto"
          onClick={() => setConfigOpen(value => !value)}>{configOpen ? 'Hide setup' : 'Configure'}</button>
      </div>
      <div id="native-provider-setup" hidden={!configOpen} className="cc-provider-setup">

      <fieldset disabled={busy || checking || running} className="cc-provider-fields">

        <label>Saved connection<select className="block w-full bg-neutral-950 p-2" value={profiles.some(item => item.id === profile.id) ? profile.id : ''} onChange={event => { const value = profiles.find(item => item.id === event.target.value); setProfile(value || blank()); setKey(''); setModels([]); setReady(false); }}><option value="">New connection</option>{profiles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>

        <label>Provider<select className="block w-full bg-neutral-950 p-2" value={profile.kind} onChange={event => { setProfile({ id: crypto.randomUUID(), name: ({ codex: 'Codex (ChatGPT)', antigravity: 'Google Antigravity', claude: 'Claude Code CLI', grok: 'Grok Build CLI', 'claude-api': 'Claude Console API', 'grok-api': 'Grok API', ollama: 'Local Ollama', compatible: 'Compatible API', autoroute: 'Autoroute (connected providers)' } as Record<string, string>)[event.target.value], kind: event.target.value as NativeProvider['kind'], baseUrl: ['codex','antigravity','claude','grok','autoroute'].includes(event.target.value) ? '' : event.target.value === 'claude-api' ? 'https://api.anthropic.com/v1' : event.target.value === 'grok-api' ? 'https://api.x.ai/v1' : event.target.value === 'ollama' ? 'http://127.0.0.1:11434' : '', model: event.target.value === 'autoroute' ? 'auto/coding' : '' }); setKey(''); setModels([]); setReady(false); }}><option value="ollama">Ollama</option><option value="autoroute">Autoroute (connected providers)</option><option value="compatible">OpenAI-compatible API</option><option value="codex">Codex (ChatGPT)</option><option value="antigravity">Google Antigravity</option><option value="claude-api">Claude Console API</option><option value="grok-api">Grok API</option><option value="claude">Claude Code CLI (sign-in only)</option><option value="grok">Grok Build CLI (sign-in only)</option></select></label>

        <label>Name<input className="block w-full bg-neutral-950 p-2" value={profile.name} onChange={event => { setProfile({ ...profile, name: event.target.value }); setReady(false); }} /></label>

        {!cli && !officialApi && profile.kind !== 'autoroute' && <label>Base URL<input className="block w-full bg-neutral-950 p-2 font-mono" placeholder="https://your-provider.example/v1" value={profile.baseUrl} onChange={event => { setProfile({ ...profile, baseUrl: event.target.value }); setModels([]); setReady(false); }} /></label>}

        {!cli && profile.kind !== 'autoroute' && <label>{officialApi ? 'Provider API key (stored in Windows Credential Manager)' : 'API key (optional; stored in Windows Credential Manager)'}<input type="password" autoComplete="off" className="block w-full bg-neutral-950 p-2" value={key} onChange={event => setKey(event.target.value)} /></label>}

        {!signInOnly && (profile.kind === 'autoroute' ? <label>Model<select aria-label="Model" className="block w-full bg-neutral-950 p-2" value={profile.model || 'auto/coding'} onChange={event => { setProfile({ ...profile, model: event.target.value }); setReady(false); }}>
          <option value="auto/coding">auto/coding</option><option value="auto/offline">auto/offline</option>
        </select></label> : <>
          <label>Model<input aria-label="Model" className="block w-full bg-neutral-950 p-2" value={profile.model} onChange={event => { setProfile({ ...profile, model: event.target.value }); setReady(false); }} /></label>
          {models.length > 0 && <label>Fetched models<select aria-label="Fetched models" className="block w-full bg-neutral-950 p-2" value={models.includes(profile.model) ? profile.model : ''} onChange={event => { if (event.target.value) { setProfile({ ...profile, model: event.target.value }); setReady(false); } }}>
            <option value="">Choose a fetched model</option>{models.map(model => <option key={model} value={model}>{model}</option>)}
          </select></label>}
        </>)}

      </fieldset>

      {signInOnly && <p className="text-xs text-neutral-400">Browser sign-in is for the official CLI. Choose the corresponding API provider for CloudCode chat and model discovery.</p>}
      <div className="mt-3 flex flex-wrap items-center gap-2">{cli && <button type="button" className="cc-btn cc-btn-primary" disabled={busy} onClick={() => void perform(async () => { await save(); setAuthOpen(true); })}>Sign in with {profile.kind === 'codex' ? 'ChatGPT' : profile.kind === 'claude' ? 'Claude' : profile.kind === 'grok' ? 'Grok' : 'Google'}</button>}<button className="cc-btn cc-btn-secondary" disabled={busy} onClick={() => void perform(save)}>Save connection</button><button className="cc-btn cc-btn-secondary" disabled={busy || signInOnly} onClick={() => void perform(fetchModels)}>Fetch models</button><button type="button" className="cc-btn cc-btn-primary" disabled={busy || runSignInOnly || !runProfile.model} onClick={runProbe}>Check agent tools</button>{checking && <button className="cc-btn cc-btn-danger" onClick={() => void api.cancelProbe(runProfile.id).catch(error => setNotice(message(error)))}>Cancel model check</button>}{ready && <span className="cc-tools-ready">Ready for agent tools</span>}</div>

      {runProfile.kind === 'autoroute' && <NativeAutoroute profiles={profiles} changed={() => setReady(false)} />}
      </div>
    </section>

    {authOpen && <NativeAuthDialog provider={profile} close={closeAuth} />}
    {currentReflection && <section className="cc-dialog rounded-xl p-3 grid gap-2" role="region" aria-label="Distill into a skill">
      <strong>{currentReflection.draft ? 'Review skill draft' : 'Distill into a @skill'}</strong>
      {!currentReflection.draft ? <p>A single Expert request uses a short, redacted set of task observations. It may use paid quota.</p> : <>
        <label>Skill tag<input className="block w-full" maxLength={32} value={currentReflection.draft.tag} disabled={reflectionBusy} onChange={event => setReflection({...currentReflection, draft: {...currentReflection.draft!, tag: event.target.value}})} /></label>
        <label>Instructions<textarea className="block w-full" rows={5} maxLength={4000} value={currentReflection.draft.prompt} disabled={reflectionBusy} onChange={event => setReflection({...currentReflection, draft: {...currentReflection.draft!, prompt: event.target.value}})} /></label>
      </>}
      {currentReflection.error && <p role="alert">{currentReflection.error}</p>}
      <div className="flex gap-2">
        <button className="cc-btn cc-btn-primary" disabled={reflectionBusy || (currentReflection.draft && (!currentReflection.draft.tag.trim() || !currentReflection.draft.prompt.trim()))} onClick={() => void (currentReflection.draft ? saveReflection() : generateReflection())}>{reflectionBusy ? 'Working…' : currentReflection.draft ? 'Save skill' : 'Ask Expert'}</button>
        <button className="cc-btn cc-btn-secondary" disabled={reflectionBusy} onClick={() => setReflection(null)}>Close</button>
      </div>
    </section>}

    <NativeRecoveredTasks workspaceId={workspaceId} disabled={busy||running} review={text=>{setPlan(true);setPrompt(value=>value?value+"\n\n"+text:text);}}/>

    {notice && <p role="alert" className="text-amber-300 whitespace-pre-wrap">{notice}</p>}
    {!running && !otherChatActive && stoppedRun && !resumeId && <div className="flex flex-wrap items-center gap-2">
      <button type="button" className="cc-btn cc-btn-secondary" disabled={busy} onClick={() => {
        selectResume(stoppedRun.id);
        promptInput.current?.focus();
      }}>Resume last task</button>
      <small>Review the activity, then enter what to do next.</small>
    </div>}

    {terminalHost ? createPortal(terminalView, terminalHost) : terminalView}

    {conversation.length > 0 && <section ref={historyScroll} aria-label="Conversation history" className="max-h-80 overflow-auto space-y-2">
      {history.total > historyOffset + 100 && <button onClick={() => setHistoryPosition({ scope: historyScope, offset: historyOffset + 100 })}>Load older messages</button>}
      {failedActionHistory.length > 0 && <details className="native-past-activity" aria-label="Failed actions">
        <summary>Failed actions · {failedActionHistory.length}</summary>
        {failedActionHistory.map(({runId,prompt,step}) => <details key={`${runId}:${step.id}`}>
          <summary>{step.title}</summary>
          {prompt && <small>{prompt}</small>}
          <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-words">{step.result || 'No result was recorded.'}</pre>
        </details>)}
      </details>}
      <VirtualRows deferOffscreen height={320} overscan={240} key={`${workspaceId}:${chatId}:${historyOffset}`}
        scrollRef={historyScroll} stickToBottom={historyOffset===0} items={conversation} estimate={120}
        getKey={(message:(typeof conversation)[number])=>`${message.runId}:${message.index}`}
        render={(message:(typeof conversation)[number],index:number) => <>
          <article aria-label={message.role === 'assistant' && historyOffset === 0 && index === conversation.length - 1 ? 'Agent response' : undefined}
            className={`rounded-xl border border-white/5 p-3 whitespace-pre-wrap ${message.role === 'user' ? 'bg-neutral-800' : 'bg-neutral-900/50'}`}>
            <small className="block text-neutral-400">{message.role === 'user' ? 'You' : 'Assistant'}</small>
            {message.content}
            {message.imageAttachments?.map(image=><small className="block" key={image.id}>Attached image: {image.name}</small>)}
          </article>
          {message.pullRequestDraft && <details className="native-past-activity mt-2">
            <summary>Pull request draft · unpublished</summary>
            <strong>{message.pullRequestDraft.title}</strong>
            <div className="whitespace-pre-wrap break-words">{message.pullRequestDraft.body}</div>
          </details>}
          {message.activity && <div className="mt-2" role="group" aria-label="Saved task activity">
            <NativeActivityTimeline activity={message.activity} onDistill={message.canDistill
              ? () => setReflection({runId: message.runId, scope: reflectionScope})
              : undefined} />
          </div>}
          {streamingReply && message === latestRunMessage && <article className="mt-2 whitespace-pre-wrap rounded-xl border border-white/5 p-3" aria-label="Agent response">
            <small className="block text-neutral-400">Assistant</small>{streamingReply}
          </article>}
        </>} />
      {historyOffset > 0 && <button onClick={() => setHistoryPosition({ scope: historyScope, offset: 0 })}>Latest messages</button>}
      {contextStatus?.compacted && contextStatus.checkpoint && (
        <div className="native-compaction-banner rounded-lg border border-white/10 px-3 py-1.5 text-xs">
          <button
            type="button"
            className="cc-btn cc-btn-secondary text-xs"
            aria-expanded={compactionExpanded}
            onClick={() => setCompactionExpanded(value => !value)}
          >
            Earlier conversation compacted · View summary
          </button>
          {compactionExpanded && (
            <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap text-xs">{contextStatus.checkpoint.summary}</pre>
          )}
        </div>
      )}
    </section>}
    {activity&&running&&<NativeActivityTimeline key={runId} activity={activity} live onStop={()=>void api.cancel(runId).catch(error=>setNotice(message(error)))}/>}
    </div>
    <div className="native-chat-footer" ref={composerRef} onKeyDown={event => {
      if (event.key === 'Escape' && composerMenu && !event.defaultPrevented && !event.nativeEvent.isComposing) {
        setComposerMenu(null); (menuTrigger.current?.checkVisibility() ? menuTrigger.current : promptInput.current)?.focus();
      }
    }}>
    {approval && <section ref={approvalCard} tabIndex={-1} role="dialog" aria-label="Agent action approval" className="cc-approval rounded-xl p-3">{approval.tool === 'unity_escalate' ? <><strong>Ask an Expert?</strong><p>{String(approval.arguments?.reason || 'The Worker needs help.')}</p><p>{Array.isArray(approval.arguments?.models) ? approval.arguments.models.join(' → ') : null}</p><small>The selected Expert receives the task context and may use paid quota.</small></> : <strong>Approve {approval.tool} on {approval.tool?.startsWith('mcp_') ? 'connected MCP server (desktop connection)' : approval.target ? label(approval.target) : 'workspace'}?</strong>}{typeof approval.expiresAt === 'number' && <ApprovalCountdown key={approval.approvalId} expiresAt={approval.expiresAt} />}{approval.tool !== 'unity_escalate' && <pre className="max-h-48 overflow-auto whitespace-pre-wrap">{JSON.stringify(approval.arguments, null, 2)}</pre>}<div className="mt-3 flex flex-wrap gap-2"><button className="cc-btn cc-btn-primary" onClick={() => void api.approve(runId, approval.approvalId!, true).catch(error => setNotice(message(error)))}>Approve</button><button className="cc-btn cc-btn-secondary" onClick={() => void api.approve(runId, approval.approvalId!, false).catch(error => setNotice(message(error)))}>Reject</button></div></section>}

    {!running && block && <div id="native-send-block-reason" role="status" className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-400/25 p-2 text-sm text-amber-200">
      <span>{block.text}</span>
      {block.action === 'model' && <button className="cc-btn cc-btn-secondary" type="button" onClick={configureFromComposer}>Configure model</button>}
      {block.action === 'probe' && <>
        <button type="button" className="cc-btn cc-btn-primary" disabled={busy || checking} onClick={runProbe}>Check agent tools</button>
        <button className="cc-btn cc-btn-secondary" type="button" onClick={() => setPlan(true)}>Switch to Plan Mode</button>
      </>}
      {block.action === 'terminal' && <button type="button" disabled={busy} onClick={remote ? () => setSshSetup(true) : openTerminalTab}>{remote ? 'Set up SSH connection' : 'Open local terminal'}</button>}
      {block.action === 'terminal' && !resumeId && (!binding
        ? <button className="cc-btn cc-btn-secondary" type="button" disabled={busy} onClick={useLocalWorkspace}>Use local workspace</button>
        : onUseLocalWorkspace && localWorkspaces.length > 0 && <select aria-label="Use local workspace" value="" disabled={busy || imageLoading || !!attachments.length || !!images.length} onChange={event => {
          const id = event.target.value;
          if (id) void perform(() => onUseLocalWorkspace(id, prompt, runProfile.id));
        }}><option value="">Use local workspace…</option>{localWorkspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}</select>)}
      {block.action === 'terminal' && binding && !resumeId && (!!attachments.length || !!images.length || imageLoading) && <small>Remove attachments before moving this draft to another workspace.</small>}
      {block.action === 'new' && <button className="cc-btn cc-btn-secondary" type="button" onClick={() => { setResumeId(''); setAnswer(''); }}>Start new task</button>}
    </div>}
    <div className="native-chat-composer relative" data-native-attachment-drop onDrop={event => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      if (running || busy) return;
      const files = Array.from(event.dataTransfer.files);
      const pictures = files.filter(file => file.type.startsWith('image/'));
      const textFiles = files.filter(file => !file.type.startsWith('image/'));
      if (pictures.length && !imageLoading) selectImages(pictures);
      if (textFiles.length) selectAttachments(textFiles);
    }}>
    {mention && <AtMentionMenu items={skillMentions} query={mention.query} registerKeyHandler={handler => { mentionKeys.current = handler; }} onClose={() => setMentionDismissed(true)} onSelect={item => {
      const next = applyAtMention(prompt, mention, item.tag);
      setPrompt(next.value);
      setPromptCursor(next.cursor);
      requestAnimationFrame(() => { promptInput.current?.focus(); promptInput.current?.setSelectionRange(next.cursor, next.cursor); });
    }} />}
    {running && <input aria-label="Steering direction" className="native-chat-draft" placeholder="Give the agent a new direction" value={steering} onChange={event => setSteering(event.target.value)} />}
    <textarea hidden={running} ref={promptInput} aria-label="Native agent prompt" placeholder="Ask about this workspace or describe a change" aria-describedby={!running && block ? 'native-send-block-reason' : undefined} className="native-chat-draft" rows={2} value={prompt} disabled={running} onChange={event => { setPrompt(event.target.value); setPromptCursor(event.target.selectionStart); setMentionDismissed(false); }} onSelect={event => setPromptCursor(event.currentTarget.selectionStart)} onKeyDown={event => { if (mention) mentionKeys.current(event); }} />
    <div ref={setAttachmentChips} className="native-composer-chips" />
    <div id="native-composer-options" tabIndex={-1} className="native-composer-options" hidden={!composerMenu}>
      {composerMenu === 'model' && <>
        <UnityModePicker value={mode} change={setMode} disabled={running||busy||checking||Boolean(resumeId)}/>
        {route ? <><small>Uses the local Workers and Expert settings from Autoroute.</small><button type="button" onClick={configureFromComposer}>Configure Unity routing</button></> : <>
        <label>Saved AI provider<select aria-label="Saved AI provider" value={profile.id} disabled={running || busy || checking || Boolean(resumeId)} onChange={event => {
          const next = profiles.find(item => item.id === event.target.value);
          if (next) { setProfile(next); setKey(''); setModels([]); setReady(false); }
        }}>{!profiles.some(item => item.id === profile.id) && <option value={profile.id}>{profile.name}</option>}
          {profiles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <ModelPicker label="Composer model" models={profile.kind === 'autoroute' ? ['auto/coding', 'auto/offline'] : Array.from(new Set([profile.model, ...models, ...(composerCatalog?.id === profile.id ? composerCatalog.models : [])].filter(Boolean)))}
          value={profile.model} disabled={running || busy || checking || Boolean(resumeId)} onChange={model => { setProfile({ ...profile, model }); setReady(false); }} />
        {composerCatalog?.id === profile.id && composerCatalog.error && <small role="status">Could not load models. {composerCatalog.error}</small>}
        {signInOnly && <small>Use the corresponding API connection for chat.</small>}
        <div className="native-composer-shortcuts">
          <button type="button" disabled={running || busy || checking || signInOnly} onClick={() => { void perform(fetchModels); }}>Fetch models</button>
          <button type="button" onClick={configureFromComposer}>Configure connection</button>
        </div>
        </>}
      </>}
      <div hidden={composerMenu !== 'agent' && composerMenu !== 'skills'}>
        {composerMenu === 'agent' && <NativeWorkflow key={workspaceId} workspaceId={workspaceId} profiles={profiles} disabled={busy || running} />}
<NativeAgentContext compactSection={composerMenu === 'skills' ? 'skills' : 'agent'} value={runs.find(item=>item.id===resumeId)?.context||agentContext} changed={setAgentContext} privacyChanged={()=>setReady(false)} disabled={busy||running||Boolean(resumeId)}/>
      </div>
      <div hidden={composerMenu !== 'plan'}>
        <label><input type="checkbox" checked={resumePlan} disabled={running||Boolean(resumeId)} onChange={event => setPlan(event.target.checked)} /> Plan Mode (read only)</label>
      </div>
      <div hidden={composerMenu !== 'more'}>
        <div className="native-composer-shortcuts native-overflow-controls">
          {(['agent', 'skills', 'plan'] as const).map(menu => <button key={menu} type="button" onClick={() => setComposerMenu(menu)}>{menu === 'agent' ? 'Agent' : menu === 'skills' ? 'Skills' : 'Plan'}</button>)}
        </div>
      <label title="Automatically approve ordinary workspace reads in Act Mode">
        <input type="checkbox" checked={autoApproveReads || autoApproveWorkspace} disabled={savingApprovalPreference || autoApproveWorkspace}
          onChange={event => void changeApprovalPreference(readApprovalKey, event.target.checked)} /> Auto-approve workspace reads
      </label>
      <label title="In Act Mode, skip approval for workspace reads, file edits, commands, and tests. Commands run with your account’s permissions.">
        <input type="checkbox" checked={autoApproveWorkspace} disabled={savingApprovalPreference}
          onChange={event => void changeApprovalPreference(workspaceApprovalKey, event.target.checked)} /> Auto-approve all workspace actions
      </label>
      <select aria-label="Resume task" disabled={running} value={resumeId} onChange={event => selectResume(event.target.value)}><option value="">New task</option>{runs.slice(-100).map(run => <option key={run.id} value={run.id}>{run.status} · {run.promptPreview}</option>)}</select>
      </div>
      {composerMenu === 'context' && <div className="native-composer-context space-y-2 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong>
            {contextStatus
              ? `${contextStatus.estimated ? 'Estimated ' : ''}${contextStatus.percent}% (${contextStatus.usedTokens.toLocaleString()} / ${contextStatus.budgetTokens.toLocaleString()} tokens)`
              : 'Estimated 0%'}
          </strong>
          <small>Auto-compacts at ~{contextStatus?.thresholdPercent ?? 75}%, keeping the latest 6 turns.</small>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="cc-btn cc-btn-secondary"
            disabled={compacting || running || !runs.length}
            onClick={() => void runCompact()}
          >
            {compacting ? 'Compacting…' : 'Compact conversation'}
          </button>
          <button
            type="button"
            className="cc-btn cc-btn-secondary"
            disabled={!contextStatus?.checkpoint}
            aria-expanded={checkpointOpen}
            onClick={() => setCheckpointOpen(value => !value)}
          >
            View checkpoint
          </button>
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={autoCompact}
              disabled={savingApprovalPreference}
              onChange={event => void toggleAutoCompaction(event.target.checked)}
            />
            Automatic compaction
          </label>
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={checkpointEnrichment}
              disabled={savingApprovalPreference}
              onChange={event => void toggleCheckpointEnrichment(event.target.checked)}
            />
            Checkpoint enrichment
          </label>
        </div>
        {checkpointOpen && contextStatus?.checkpoint && (
          <div className="max-h-60 space-y-1 overflow-auto rounded-lg border border-white/10 p-2">
            <div><strong>Objective:</strong> {contextStatus.checkpoint.objective || '—'}</div>
            <div><strong>Models:</strong> {contextStatus.checkpoint.chosenModels.join(', ') || '—'}</div>
            {contextStatus.checkpoint.workflowStage && <div><strong>Workflow:</strong> {contextStatus.checkpoint.workflowStage}</div>}
            <div><strong>Workspace:</strong> {contextStatus.checkpoint.workspace} · {contextStatus.checkpoint.target}</div>
            {contextStatus.checkpoint.unpublishedPrDraft && <div><strong>Unpublished PR draft:</strong> {contextStatus.checkpoint.unpublishedPrDraft}</div>}
            {contextStatus.checkpoint.completedActions.length > 0 && <div><strong>Completed:</strong> {contextStatus.checkpoint.completedActions.join('; ')}</div>}
            {contextStatus.checkpoint.failures.length > 0 && <div><strong>Failures:</strong> {contextStatus.checkpoint.failures.join('; ')}</div>}
            {contextStatus.checkpoint.verifiedTestResults.length > 0 && <div><strong>Verified tests:</strong> {contextStatus.checkpoint.verifiedTestResults.join('; ')}</div>}
            {contextStatus.checkpoint.outstandingWork.length > 0 && <div><strong>Outstanding:</strong> {contextStatus.checkpoint.outstandingWork.join('; ')}</div>}
            {contextStatus.checkpoint.blockers.length > 0 && <div><strong>Blockers:</strong> {contextStatus.checkpoint.blockers.join('; ')}</div>}
            {contextStatus.checkpoint.privateContext && <div><small>Private context: kept local, not sent to cloud models without permission.</small></div>}
          </div>
        )}
      </div>}
    </div>
    <div className="native-composer-toolbar">
    <NativeAttachmentMenu key={historyScope} chipHost={attachmentChips} onOpen={() => setComposerMenu(null)} disabled={running || busy} imageLoading={imageLoading} images={images} files={attachments}
      onImages={selectImages} onFiles={selectAttachments}
      removeImage={index => setImages(items => items.filter((_, i) => i !== index))}
      removeFile={index => setAttachments(items => items.filter((_, i) => i !== index))} />
      {([
        ['model', (isUnityProvider(runProfile.id) ? runProfile.name : runProfile.model) || 'Model'],
        ['agent', (activeContext?.agent || 'Agent').replace(/^agency-/, '').replaceAll('-', ' ')],
        ['skills', activeContext?.skills.length ? `Skills ${activeContext.skills.length}` : 'Skills'],
        ['plan', plan ? 'Plan' : 'Act'],
        ['more', 'More'],
        ['context', contextStatus ? `${contextStatus.estimated ? 'Est. ' : ''}${contextStatus.percent}%` : 'Est. 0%'],
      ] as const).map(([menu, label]) => <button key={menu} type="button"
        className={`cc-btn cc-btn-secondary native-composer-trigger native-composer-${menu}`}
        aria-label={menu === 'model' ? `Model: ${label}` : menu === 'agent' ? `Agent: ${label}` : menu === 'context' ? `Context usage: ${label}` : label}
        title={label} aria-expanded={composerMenu === menu} aria-controls="native-composer-options"
        onClick={event => toggleComposerMenu(menu, event.currentTarget)}><span>{label}</span><span aria-hidden="true">⌄</span></button>)}
    {running ? <div className="native-composer-run"><button disabled={!steering.trim()} onClick={() => void perform(async () => { await api.steer(runId, steering); setSteering(''); setNotice('Direction queued. Generation stops now; an active command finishes before the next step.'); })}>Steer</button><button className="cc-btn cc-btn-primary" onClick={() => void api.cancel(runId).catch(error => setNotice(message(error)))}>Stop</button></div> : <button className="cc-btn cc-btn-primary native-composer-send" disabled={!canSend || !prompt.trim()} onClick={() => void perform(async () => {  setComposerMenu(null); setAnswer(''); setActivity(null); starting.current = true; setRunning(true); try { const persisted=profiles.find(item=>item.id===profile.id);if(!resumeId&&runProfile===profile&&(!persisted||JSON.stringify(persisted)!==JSON.stringify(profile)||key))await save(); const id = await api.start(workspaceId, sessionId||'00000000-0000-0000-0000-000000000000', runProfile.id, attachmentPrompt(prompt,attachments), resumePlan, resumeId, chatId, images, resumeId?undefined:agentContext||undefined); setPrompt(''); setPromptCursor(0); imageSelection.current++;setImages([]);attachmentSelection.current++;setAttachments([]); activeRun.current = id; setRunId(id); setHistoryPosition({ scope: historyScope, offset: 0 }); refreshHistory(value => value + 1); starting.current = false; queued.current.splice(0).filter(event => event.runId === id).forEach(event => handleEvent.current(event)); } catch (error) { starting.current = false; queued.current = []; setRunning(false); throw error; } })}>{completedResume ? 'Completed — choose New task' : resumeId ? 'Resume explicitly' : 'Send task'}</button>}

    </div>
    </div>
    </div>
  </section>;

}

