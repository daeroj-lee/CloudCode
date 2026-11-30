import { useEffect, useState } from 'react';
import { ArrowRight, Bot, Download, FolderGit2, FolderKanban, Image, KeyRound, Network, Plus, Server, Settings2, Sparkles, Trash2, X } from 'lucide-react';
import { appStorage } from './storage.js';
import { createPortForwardingRule, createSshProfile, normalizeSshProfile, normalizeSshProfiles } from './ssh-profile-settings.js';
import MemorySettings from './MemorySettings';
import DuckSettings from './DuckSettings.jsx';
import GitSignInDialog, { type GitSignInState } from './GitSignInDialog';
import { builtinSkills, isBuiltinSkillTag } from '../server/builtin-skills.mjs';

type ForwardingRule = { id: string; remoteHost: string; remotePort: number | string; localPort: number | string };
type SshProfile = {
  id: string;
  name: string;
  hostAlias: string;
  hostname: string;
  username: string;
  authMethod: 'config' | 'key' | 'password';
  identityFile: string;
  portForwarding: ForwardingRule[];
};
type CustomSkill = { id: string; tag: string; prompt: string; description?: string };
type CandidateUpdate = { available: boolean; installedVersion: string; installedBuildId?: string; alreadyInstalled?: boolean; manifestPath?: string; buildId?: string; version?: string; createdAt?: string; route?: string; checks?: string[]; error?: string };
type ComfyTunnelState = { state: string; error?: string; alias?: string; localPort?: number; remotePort?: number };
type ComfySettings = { enabled: boolean; url: string; connectionMode: 'local' | 'ssh'; sshProfileId: string; localPort: number; remotePort: number; tunnel?: ComfyTunnelState };
type ForgeProvider = 'github' | 'gitlab';
type ForgeConnectionState = { provider: ForgeProvider; host: string; authenticated: boolean; account?: string; error?: string };

type Props = {
  open: boolean;
  onClose: () => void;
  sshAliases: Array<{ id: string; name?: string }>;
  activeWorkspace?: { id?: string; name?: string; kind?: string; path?: string };
  onSaved?: (message: string) => void;
};

const storageKey = 'cloudcode-ssh-profiles-v1';
const skillsStorageKey = 'cloudcode-custom-skills-v1';
const desktop = (globalThis as typeof globalThis & { cloudCodeDesktop?: {
  comfySettings?: () => ComfySettings;
  saveComfySettings?: (value: ComfySettings) => ComfySettings;
  testComfyConnection?: (value: ComfySettings) => Promise<{ connected: boolean; url: string; tunnel?: ComfyTunnelState }>;
  onComfyTunnelState?: (callback: (state: ComfyTunnelState) => void) => () => void;
  saveSshProfiles?: (values: SshProfile[]) => Promise<{ profiles: SshProfile[]; aliases: string[] }>;
  candidateUpdate?: () => Promise<CandidateUpdate>;
  updateState?: () => Promise<CandidateUpdate>;
  promoteVerifiedUpdate?: () => Promise<{ accepted: boolean; buildId: string }>;
  gitRuntimeStatus?: () => Promise<{ git: { version: string; supported: boolean }; github: { installed: boolean; version: string }; gitlab: { installed: boolean; version: string } }>;
  installGitRuntime?: (provider: ForgeProvider) => Promise<{ installed: boolean; version: string }>;
  startGitAuth?: (connection: { provider: ForgeProvider; host: string; profile: string }) => Promise<ForgeConnectionState>;
  cancelGitAuth?: () => Promise<void>;
  openGitAuth?: (sessionId: string) => Promise<void>;
  listGitProfiles?: (connection: { provider: ForgeProvider; host: string }) => Promise<string[]>;
  onGitAuthProgress?: (callback: (value: GitSignInState) => void) => () => void;
  saveGitToken?: (value: { provider: ForgeProvider; host: string; token: string; profile?: string }) => Promise<ForgeConnectionState>;
  gitConnectionStatus?: (connection: { provider: ForgeProvider; host: string; profile?: string }) => Promise<ForgeConnectionState>;
  disconnectGit?: (connection: { provider: ForgeProvider; host: string; profile?: string }) => Promise<ForgeConnectionState>;
} }).cloudCodeDesktop;

function loadProfiles(): SshProfile[] {
  try { return normalizeSshProfiles(JSON.parse(appStorage.getItem(storageKey) || '[]')) as SshProfile[]; }
  catch { return []; }
}

function loadSkills(): CustomSkill[] {
  try {
    const saved = JSON.parse(appStorage.getItem(skillsStorageKey) || '[]');
    if (!Array.isArray(saved)) return [];
    const seen = new Set<string>();
    return saved.flatMap(item => {
      const tag = typeof item?.tag === 'string' ? item.tag.trim().replace(/^@/, '') : '';
      const prompt = typeof item?.prompt === 'string' ? item.prompt.trim() : '';
      const key = tag.toLowerCase();
      if (!/^[A-Za-z][A-Za-z0-9-]{1,31}$/.test(tag) || !prompt || seen.has(key) || isBuiltinSkillTag(key)) return [];
      seen.add(key);
      return [{ id: typeof item.id === 'string' && item.id ? item.id : crypto.randomUUID(), tag, prompt }];
    }).slice(0, 32);
  } catch { return []; }
}

const inputClass = 'w-full rounded-lg border border-white/10 bg-neutral-950 px-2.5 py-1.5 text-xs text-neutral-100 outline-none transition placeholder:text-neutral-600 focus:border-blue-500/70 focus:ring-2 focus:ring-blue-500/15';
const labelClass = 'grid gap-1.5 text-xs font-medium text-neutral-300';

export default function SettingsPanel({ open, onClose, sshAliases, activeWorkspace, onSaved }: Props) {
  const [section, setSection] = useState<'models' | 'workspace' | 'git' | 'ssh' | 'memory' | 'skills' | 'comfy' | 'duck' | 'updates'>('models');
  const [profiles, setProfiles] = useState<SshProfile[]>(loadProfiles);
  const [selectedId, setSelectedId] = useState(() => profiles[0]?.id || '');
  const [draft, setDraft] = useState<SshProfile>(() => profiles[0] || createSshProfile(sshAliases[0]?.id || ''));
  const [notice, setNotice] = useState('');
  const [comfy, setComfy] = useState(() => {
    try {
      const saved = desktop?.comfySettings?.();
      return { enabled: false, url: 'http://127.0.0.1:8188', sshProfileId: '', localPort: 8188, remotePort: 8188, ...saved,
        connectionMode: saved?.connectionMode === 'ssh' ? 'ssh' as const : 'local' as const };
    }
    catch { return { enabled: false, url: 'http://127.0.0.1:8188', connectionMode: 'local' as const, sshProfileId: '', localPort: 8188, remotePort: 8188 }; }
  });
  const [comfyStatus, setComfyStatus] = useState<{ state: 'idle' | 'testing' | 'connected' | 'failed'; message: string }>({ state: 'idle', message: '' });
  const [skills, setSkills] = useState<CustomSkill[]>(loadSkills);
  const [skillDraft, setSkillDraft] = useState<CustomSkill>({ id: '', tag: '', prompt: '' });
  const [skillNotice, setSkillNotice] = useState('');
  const [update, setUpdate] = useState<CandidateUpdate | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateNotice, setUpdateNotice] = useState('');
  const [gitRuntime, setGitRuntime] = useState<{ git: { version: string; supported: boolean }; github: { installed: boolean; version: string }; gitlab: { installed: boolean; version: string } } | null>(null);
  const [forgeHosts, setForgeHosts] = useState<Record<ForgeProvider, string>>({ github: 'github.com', gitlab: 'gitlab.com' });
  const [forgeStates, setForgeStates] = useState<Partial<Record<ForgeProvider, ForgeConnectionState>>>({});
  const [forgeTokens, setForgeTokens] = useState<Record<ForgeProvider, string>>({ github: '', gitlab: '' });
  const [forgeProfileNames, setForgeProfileNames] = useState<Record<ForgeProvider, string>>({ github: 'Personal', gitlab: 'Default' });
  useEffect(() => {
    const openGit = (event: Event) => {
      const connection = (event as CustomEvent).detail;
      setSection('git');
      if (connection?.provider === 'github' || connection?.provider === 'gitlab') {
        const provider = connection.provider as ForgeProvider;
        if (typeof connection.host === 'string') setForgeHosts(current => ({ ...current, [provider]: connection.host }));
        if (typeof connection.profile === 'string') setForgeProfileNames(current => ({ ...current, [provider]: connection.profile }));
      }
    };
    window.addEventListener('cloudcode-open-git-connections', openGit);
    return () => window.removeEventListener('cloudcode-open-git-connections', openGit);
  }, []);
  const [savedForgeProfiles, setSavedForgeProfiles] = useState<Record<ForgeProvider, string[]>>({ github: ['Personal', 'Work', 'Default'], gitlab: ['Default'] });
  const [gitSignIn, setGitSignIn] = useState<GitSignInState | null>(null);
  const [gitNotice, setGitNotice] = useState('');
  useEffect(() => desktop?.onGitAuthProgress?.(value => {
    setGitSignIn(current => current && current.provider === value.provider && current.host === value.host && current.profile === value.profile && (current.state === 'starting' || current.state === 'waiting') ? value : current);
  }), []);
  useEffect(() => () => { void desktop?.cancelGitAuth?.(); }, []);
  useEffect(() => { if (!open) void desktop?.cancelGitAuth?.(); }, [open]);
  const [gitBusy, setGitBusy] = useState('');
  useEffect(() => {
    if (!open || profiles.length || draft.hostname || !sshAliases[0]?.id) return;
    setDraft(createSshProfile(sshAliases[0].id) as SshProfile);
  }, [open, profiles.length, draft.hostname, sshAliases]);
  useEffect(() => {
    if (!open || section !== 'updates' || !desktop?.updateState) return;
    let active = true, pending = false;
    const check = async () => {
      if (pending || updateBusy) return;
      pending = true;
      try {
        const value = await desktop.updateState!();
        if (active) { setUpdate(value); setUpdateNotice(value.error || (value.alreadyInstalled ? 'This verified build is already installed.' : value.available ? 'Verified candidate found.' : 'No verified candidate is ready.')); }
      } catch (error) { if (active) setUpdateNotice(error instanceof Error ? error.message : 'Could not read update state.'); }
      finally { pending = false; }
    };
    void check();
    const timer = window.setInterval(() => void check(), 10000);
    return () => { active = false; window.clearInterval(timer); };
  }, [open, section, updateBusy]);
  useEffect(() => {
    if (!open || section !== 'git' || !desktop?.gitRuntimeStatus) return;
    let active = true;
    desktop.gitRuntimeStatus().then(value => { if (active) setGitRuntime(value); }).catch(error => { if (active) setGitNotice(error instanceof Error ? error.message : 'Could not inspect Git.'); });
    setForgeStates({});
    (['github', 'gitlab'] as ForgeProvider[]).forEach(provider => {
      desktop.gitConnectionStatus?.({ provider, host: forgeHosts[provider], profile: forgeProfileNames[provider] }).then(value => { if (active) setForgeStates(current => ({ ...current, [provider]: value })); }).catch(() => {});
      desktop.listGitProfiles?.({ provider, host: forgeHosts[provider] }).then(values => { if (active) setSavedForgeProfiles(current => ({ ...current, [provider]: [...new Set([...(provider === 'github' ? ['Personal', 'Work'] : []), ...values])] })); }).catch(() => {});
    });
    return () => { active = false; };
  }, [open, section, forgeHosts, forgeProfileNames]);
  useEffect(() => {
    if (!open || section !== 'comfy' || !desktop?.onComfyTunnelState) return;
    return desktop.onComfyTunnelState(tunnel => setComfy(current => ({ ...current, tunnel })));
  }, [open, section]);
  useEffect(() => {
    if (!open || gitSignIn) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) onClose();
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [open, gitSignIn, onClose]);
  if (!open) return null;

  const selectProfile = (profile: SshProfile) => { setSelectedId(profile.id); setDraft(structuredClone(profile)); setNotice(''); };
  const addProfile = () => {
    const profile = createSshProfile(sshAliases[0]?.id || '') as SshProfile;
    setSelectedId('');
    setDraft(profile);
    setNotice('New profile. Save it when the settings are complete.');
  };
  const updateRule = (id: string, field: keyof ForwardingRule, value: string) => {
    setDraft(current => ({ ...current, portForwarding: current.portForwarding.map(rule => rule.id === id ? { ...rule, [field]: value } : rule) }));
  };
  const saveProfile = async () => {
    try {
      const normalized = normalizeSshProfile(draft) as SshProfile;
      const duplicate = profiles.find(profile => profile.id !== normalized.id && profile.name.toLowerCase() === normalized.name.toLowerCase());
      if (duplicate) throw new Error('A profile with this name already exists.');
      const next = [normalized, ...profiles.filter(profile => profile.id !== normalized.id)].slice(0, 32);
      const saved = desktop?.saveSshProfiles ? await desktop.saveSshProfiles(next) : { profiles: next, aliases: next.map(profile => profile.hostAlias).filter(Boolean) };
      appStorage.setItem(storageKey, JSON.stringify(saved.profiles));
      const current = saved.profiles.find(profile => profile.id === normalized.id) || normalized;
      setProfiles(saved.profiles);
      setSelectedId(current.id);
      setDraft(structuredClone(current));
      setNotice('SSH profile saved to the managed OpenSSH configuration.');
      onSaved?.(`SSH profile saved: ${current.name}.`);
    } catch (error) { setNotice(error instanceof Error ? error.message : 'Could not save the SSH profile.'); }
  };
  const deleteProfile = async () => {
    const selected = profiles.find(profile => profile.id === selectedId);
    if (!selected || !window.confirm(`Delete the saved SSH profile “${selected.name}”?`)) return;
    const next = profiles.filter(profile => profile.id !== selected.id);
    try {
      const saved = desktop?.saveSshProfiles ? await desktop.saveSshProfiles(next) : { profiles: next };
      appStorage.setItem(storageKey, JSON.stringify(saved.profiles));
      setProfiles(saved.profiles);
      const replacement = saved.profiles[0] || createSshProfile(sshAliases[0]?.id || '');
      setSelectedId(saved.profiles[0]?.id || '');
      setDraft(structuredClone(replacement) as SshProfile);
      setNotice('SSH profile deleted. No server data was changed.');
    } catch (error) { setNotice(error instanceof Error ? error.message : 'Could not delete the SSH profile.'); }
  };
  const saveComfy = () => {
    try {
      if (!desktop?.saveComfySettings) throw new Error('ComfyUI settings are available in the Windows desktop app.');
      const saved = desktop.saveComfySettings(comfy);
      setComfy(saved);
      setComfyStatus({ state: 'idle', message: 'ComfyUI settings saved.' });
      onSaved?.(`ComfyUI ${saved.enabled ? 'enabled' : 'disabled'} at ${saved.url}.`);
    } catch (error) { setComfyStatus({ state: 'failed', message: error instanceof Error ? error.message : 'Could not save ComfyUI settings.' }); }
  };
  const testComfy = async () => {
    setComfyStatus({ state: 'testing', message: 'Testing the local ComfyUI server…' });
    try {
      if (!desktop?.testComfyConnection) throw new Error('ComfyUI testing is available in the Windows desktop app.');
      const result = await desktop.testComfyConnection(comfy);
      setComfy(current => ({ ...current, tunnel: result.tunnel || current.tunnel }));
      setComfyStatus({ state: 'connected', message: `Connected to ${result.url}${comfy.connectionMode === 'ssh' ? ' through the managed SSH tunnel' : ''}.` });
    } catch (error) { setComfyStatus({ state: 'failed', message: error instanceof Error ? error.message : 'Connection failed.' }); }
  };
  const saveSkill = () => {
    try {
      const tag = skillDraft.tag.trim().replace(/^@/, '');
      const prompt = skillDraft.prompt.trim();
      if (!/^[A-Za-z][A-Za-z0-9-]{1,31}$/.test(tag)) throw new Error('Use a tag from 2 to 32 characters containing letters, numbers, or hyphens.');
      if (!prompt || new TextEncoder().encode(prompt).length > 16 * 1024) throw new Error('Enter a system prompt up to 16 KiB.');
      if (isBuiltinSkillTag(tag)) throw new Error(`@${tag} is a built-in skill and cannot be replaced.`);
      const duplicate = skills.find(skill => skill.id !== skillDraft.id && skill.tag.toLowerCase() === tag.toLowerCase());
      if (duplicate) throw new Error(`@${tag} already exists.`);
      const description = skillDraft.description?.trim() || "";
      if (new TextEncoder().encode(description).length > 200) throw new Error("Skill descriptions must be at most 200 bytes.");
      const saved = { id: skillDraft.id || crypto.randomUUID(), tag, prompt, description };
      const next = [saved, ...skills.filter(skill => skill.id !== saved.id)].slice(0, 32);
      appStorage.setItem(skillsStorageKey, JSON.stringify(next));
      setSkills(next);
      setSkillDraft({ id: '', tag: '', prompt: '' });
      setSkillNotice(`Saved @${tag}. Type it in chat to apply this prompt to one request.`);
      window.dispatchEvent(new Event('cloudcode-skills-changed'));
    } catch (error) { setSkillNotice(error instanceof Error ? error.message : 'Could not save the custom skill.'); }
  };
  const deleteSkill = (skill: CustomSkill) => {
    const next = skills.filter(item => item.id !== skill.id);
    appStorage.setItem(skillsStorageKey, JSON.stringify(next));
    setSkills(next);
    if (skillDraft.id === skill.id) setSkillDraft({ id: '', tag: '', prompt: '' });
    setSkillNotice(`Deleted @${skill.tag}.`);
    window.dispatchEvent(new Event('cloudcode-skills-changed'));
  };
  const refreshUpdate = async () => {
    setUpdateBusy(true); setUpdateNotice('Checking the verified candidate…');
    try {
      if (!desktop?.candidateUpdate) throw new Error('Verified updates are available in the installed CloudCode app.');
      const value = await desktop.candidateUpdate();
      setUpdate(value);
      setUpdateNotice(value.alreadyInstalled ? 'This verified build is already installed.' : value.available ? 'Verified candidate found.' : value.error || 'No verified candidate is ready.');
    } catch (error) { setUpdateNotice(error instanceof Error ? error.message : 'Could not check the verified candidate.'); }
    finally { setUpdateBusy(false); }
  };
  const promoteUpdate = async () => {
    setUpdateBusy(true); setUpdateNotice('Rechecking candidate files before installation…');
    try {
      if (!desktop?.promoteVerifiedUpdate) throw new Error('Verified promotion is available in the installed CloudCode app.');
      const result = await desktop.promoteVerifiedUpdate();
      setUpdateNotice(`Installing verified build ${result.buildId}. CloudCode will close, validate the new build, and restart.`);
    } catch (error) { setUpdateNotice(error instanceof Error ? error.message : 'Could not install the verified candidate.'); setUpdateBusy(false); }
  };
  const installForge = async (provider: ForgeProvider) => {
    setGitBusy(provider); setGitNotice(`Downloading and verifying ${provider === 'github' ? 'GitHub' : 'GitLab'} tooling…`);
    try { await desktop?.installGitRuntime?.(provider); setGitRuntime(await desktop!.gitRuntimeStatus!()); setGitNotice('Verified provider tooling installed.'); }
    catch (error) { setGitNotice(error instanceof Error ? error.message : 'Installation failed.'); } finally { setGitBusy(''); }
  };
  const signInForge = async (provider: ForgeProvider) => {
    const connection = { provider, host: forgeHosts[provider].trim().toLowerCase(), profile: forgeProfileNames[provider].trim() };
    if (!connection.profile) { setGitNotice('Enter a connection profile name.'); return; }
    setGitBusy(provider); setGitNotice('Waiting for browser sign-in…');
    setGitSignIn({ ...connection, state: 'starting' });
    try {
      if (!desktop?.startGitAuth) throw new Error('Browser sign-in requires the CloudCode desktop app.');
      await desktop.startGitAuth(connection);
      const value = await desktop.gitConnectionStatus?.(connection);
      if (!value?.authenticated) throw new Error(value?.error || 'Could not verify the signed-in account.');
      setForgeStates(current => ({ ...current, [provider]: value }));
      setSavedForgeProfiles(current => ({ ...current, [provider]: [...new Set([...current[provider], connection.profile])] }));
      setGitSignIn({ ...connection, state: 'success', message: `${connection.profile} connected as ${value.account}. Organization approval may still be required for company repositories.` });
      setGitNotice(`Connected ${connection.profile} as ${value.account}.`);
    }
    catch (error) { const message = error instanceof Error ? error.message : 'Sign-in failed.'; setGitNotice(message); setGitSignIn({ ...connection, state: 'error', message }); } finally { setGitBusy(''); }
  };
  const saveForgeToken = async (provider: ForgeProvider) => {
    const token = forgeTokens[provider]; setGitBusy(provider);
    setForgeTokens(current => ({ ...current, [provider]: '' }));
    try { const value = await desktop?.saveGitToken?.({ provider, host: forgeHosts[provider], token, profile: forgeProfileNames[provider].trim() }); if (value) setForgeStates(current => ({ ...current, [provider]: value })); setGitNotice(`Encrypted profile ${forgeProfileNames[provider]} saved. Select it in the GitHub repository browser.`); }
    catch (error) { setGitNotice(error instanceof Error ? error.message : 'Token validation failed.'); } finally { setGitBusy(''); }
  };

  const navigation = [
    { id: 'models' as const, label: 'AI Models', icon: Bot },
    { id: 'workspace' as const, label: 'Workspace', icon: FolderKanban },
    { id: 'git' as const, label: 'Git Connections', icon: FolderGit2 },
    { id: 'ssh' as const, label: 'SSH Profiles', icon: Network },
    { id: 'memory' as const, label: 'AI Memory', icon: Bot },
    { id: 'skills' as const, label: 'Custom Skills', icon: Sparkles },
    { id: 'duck' as const, label: 'Desktop Companion', icon: Sparkles },
    { id: 'comfy' as const, label: 'Image Generation', icon: Image },
    { id: 'updates' as const, label: 'App Updates', icon: Download }
  ];

  return <div className="fixed inset-0 z-[90] flex bg-black/70 p-4 backdrop-blur-sm" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    {gitSignIn && <GitSignInDialog value={gitSignIn} onCancel={() => { void desktop?.cancelGitAuth?.(); }} onOpen={async () => { if (gitSignIn.sessionId) await desktop?.openGitAuth?.(gitSignIn.sessionId); }} onClose={() => setGitSignIn(null)} />}
    <section className="cloudcode-settings cc-dialog mx-auto flex h-full max-h-[820px] w-full max-w-6xl overflow-hidden rounded-xl " role="dialog" aria-modal="true" aria-labelledby="settings-title">
      <aside className="w-48 shrink-0 border-r border-white/5 bg-neutral-900/50 p-2">
        <div className="mb-3 flex items-center gap-2 px-2 pt-2">
          <Settings2 className="h-5 w-5 text-blue-400" />
          <div><h2 id="settings-title" className="font-semibold text-white">Settings</h2><p className="text-[11px] text-neutral-500">CloudCode configuration</p></div>
        </div>
        <nav className="grid gap-1" aria-label="Settings categories">
          {navigation.map(item => <button key={item.id} onClick={() => setSection(item.id)} className={`flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${section === item.id ? 'bg-blue-600 text-white' : 'text-neutral-400 hover:bg-white/5 hover:text-neutral-100'}`}>
            <item.icon className="h-4 w-4" />{item.label}
          </button>)}
        </nav>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center justify-between border-b border-white/5 px-4 py-3">
          <div><h3 className="font-semibold text-white">{navigation.find(item => item.id === section)?.label}</h3><p className="text-xs text-neutral-500">Modern local-first configuration for this desktop app.</p></div>
          <button onClick={onClose} className="rounded-lg border border-white/5 p-2 text-neutral-400 hover:bg-white/5 hover:text-white" aria-label="Close settings"><X className="h-4 w-4" /></button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {section === 'models' && <div className="rounded-xl border border-white/5 bg-neutral-900/50 p-5">
            <div className="flex items-center gap-3"><Bot className="h-5 w-5 text-blue-400" /><div><h4 className="font-medium text-white">Provider and model settings</h4><p className="text-xs text-neutral-500">Manage providers, saved servers, model capabilities, and MCP connections.</p></div></div>
            <button type="button" className="mt-4 rounded-lg bg-blue-600 px-3 py-2 text-xs text-white" onClick={() => { onClose(); window.dispatchEvent(new Event('cloudcode-open-model-settings')); }}>Open model settings</button>
          </div>}
          {section === 'workspace' && <div className="rounded-xl border border-white/5 bg-neutral-900/50 p-5">
            <div className="flex items-center gap-3"><FolderKanban className="h-5 w-5 text-blue-400" /><div><h4 className="font-medium text-white">Current workspace</h4><p className="font-mono text-sm text-neutral-400">{activeWorkspace?.name || 'Default'} · {activeWorkspace?.kind || 'local'}{activeWorkspace?.path ? ` · ${activeWorkspace.path}` : ''}</p></div></div>
          </div>}
          {section === 'git' && <div className="grid gap-5">
            <div className="rounded-xl border border-white/5 bg-neutral-900/50 p-5"><div className="flex items-center justify-between"><div><h4 className="font-medium text-white">System Git</h4><p className="mt-1 text-xs text-neutral-500">Git 2.20 or later is required locally and on each SSH host.</p></div><span className={`rounded-full px-2 py-1 text-xs ${gitRuntime?.git.supported ? 'bg-emerald-500/10 text-emerald-300' : 'bg-red-500/10 text-red-300'}`}>{gitRuntime?.git.supported ? `Ready · ${gitRuntime.git.version}` : 'Needs attention'}</span></div></div>
            {(['github', 'gitlab'] as ForgeProvider[]).map(provider => { const title = provider === 'github' ? 'GitHub' : 'GitLab'; const runtime = gitRuntime?.[provider]; const state = forgeStates[provider]; return <div key={provider} className="rounded-xl border border-white/5 bg-neutral-900/50 p-5">
              <div className="flex items-start justify-between gap-3"><div><h4 className="font-medium text-white">{title}</h4><p className="text-xs text-neutral-500">{state?.authenticated ? `Connected as ${state.account}` : `Connect ${title} repositories, issues, boards, and change requests.`}</p></div><span className={`rounded-full px-2 py-1 text-xs ${state?.authenticated ? 'bg-emerald-500/10 text-emerald-300' : 'bg-neutral-800 text-neutral-400'}`}>{state?.authenticated ? 'Connected' : 'Not connected'}</span></div>
              <label className={`${labelClass} mt-4`}>Hostname<input disabled={Boolean(gitBusy)} className={inputClass} value={forgeHosts[provider]} onChange={event => setForgeHosts(current => ({ ...current, [provider]: event.target.value }))} /></label>
              <label className={`${labelClass} mt-4`}>Connection profile<input disabled={Boolean(gitBusy)} list={`forge-profiles-${provider}`} className={inputClass} value={forgeProfileNames[provider]} onChange={event => setForgeProfileNames(current => ({ ...current, [provider]: event.target.value }))} placeholder="Personal or Work" maxLength={64} /><datalist id={`forge-profiles-${provider}`}>{savedForgeProfiles[provider].map(profile => <option key={profile} value={profile} />)}</datalist></label>
              <div className="mt-4 flex flex-wrap gap-2">
                {!runtime?.installed && <button type="button" disabled={Boolean(gitBusy)} onClick={() => void installForge(provider)} className="rounded-lg bg-blue-600 px-3 py-2 text-xs text-white">{gitBusy === provider ? 'Installing…' : `Install verified ${title} tool`}</button>}
                <button type="button" disabled={Boolean(gitBusy) || !runtime?.installed} onClick={() => void signInForge(provider)} className="rounded-lg border border-white/10 px-3 py-2 text-xs">Sign in with browser</button>
                {state?.authenticated && <button type="button" disabled={Boolean(gitBusy)} onClick={() => void desktop?.disconnectGit?.({ provider, host: forgeHosts[provider], profile: forgeProfileNames[provider] }).then(value => setForgeStates(current => ({ ...current, [provider]: value }))).catch(error => setGitNotice(error.message))} className="rounded-lg border border-red-500/20 px-3 py-2 text-xs text-red-300">Disconnect profile</button>}
              </div>
              <div className="mt-4 flex gap-2"><input type="password" className={inputClass} aria-label={`${title} access token`} placeholder="Encrypted access token fallback" value={forgeTokens[provider]} onChange={event => setForgeTokens(current => ({ ...current, [provider]: event.target.value }))} /><button type="button" disabled={!forgeTokens[provider] || Boolean(gitBusy)} onClick={() => void saveForgeToken(provider)} className="shrink-0 rounded-lg border border-white/10 px-3 text-xs">Validate and save</button></div>
              {state?.error && <p className="mt-2 text-xs text-red-300">{state.error}</p>}
            </div>; })}
            {gitNotice && <p className="text-xs text-neutral-400">{gitNotice}</p>}
          </div>}
          {section === 'updates' && <div className="grid gap-5">
            <div className="rounded-xl border border-white/5 bg-neutral-900/50 p-5">
              <div className="flex items-start justify-between gap-4"><div><h4 className="flex items-center gap-2 font-medium text-white"><Download className="h-4 w-4 text-blue-400" />Verified candidate</h4><p className="mt-1 text-xs text-neutral-500">Only candidates that completed every release check can be installed.</p></div><span className={`rounded-full px-2.5 py-1 text-xs ${update?.available ? 'bg-emerald-500/10 text-emerald-300' : 'bg-neutral-800 text-neutral-400'}`}>{update?.available ? 'Ready' : 'None'}</span></div>
              <dl className="mt-5 grid gap-3 text-xs sm:grid-cols-2">
                <div className="rounded-lg border border-white/5 bg-neutral-950 p-3"><dt className="text-neutral-500">Installed version</dt><dd className="mt-1 font-mono text-neutral-200">{update?.installedVersion || 'Checking…'}{update?.installedBuildId && <small className="block">Build {update.installedBuildId}</small>}</dd></div>
                <div className="rounded-lg border border-white/5 bg-neutral-950 p-3"><dt className="text-neutral-500">Candidate build</dt><dd className="mt-1 font-mono text-neutral-200">{update?.buildId || 'Not available'}</dd></div>
                <div className="rounded-lg border border-white/5 bg-neutral-950 p-3"><dt className="text-neutral-500">Autoroute route tested</dt><dd className="mt-1 font-mono text-neutral-200">{update?.route || 'Not tested'}</dd></div>
                <div className="rounded-lg border border-white/5 bg-neutral-950 p-3"><dt className="text-neutral-500">Verified at</dt><dd className="mt-1 text-neutral-200">{update?.createdAt ? new Date(update.createdAt).toLocaleString() : 'Not available'}</dd></div>
              </dl>
              {update?.checks?.length ? <div className="mt-4 flex flex-wrap gap-1.5">{update.checks.map(check => <span key={check} className="rounded-full border border-emerald-500/15 bg-emerald-500/5 px-2 py-1 text-[10px] text-emerald-300">Passed: {check}</span>)}</div> : null}
              <div className="mt-5 flex flex-wrap gap-3"><button type="button" onClick={() => void refreshUpdate()} disabled={updateBusy} className="rounded-lg border border-white/10 px-4 py-2 text-sm text-neutral-300 hover:bg-white/5 disabled:opacity-40">{updateBusy ? 'Checking…' : 'Refresh'}</button><button type="button" onClick={() => void promoteUpdate()} disabled={updateBusy || !update?.available} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-40">Install verified build</button></div>
              {(updateNotice || update?.error) && <p role={update?.error ? 'alert' : 'status'} className={`mt-3 text-xs ${update?.error ? 'text-red-400' : 'text-neutral-400'}`}>{updateNotice || update?.error}</p>}
              {update?.manifestPath && <details className="mt-3 text-xs text-neutral-500"><summary>Update diagnostics</summary><p className="mt-2 break-all font-mono">{update.manifestPath}</p></details>}
              <p className="mt-4 text-xs text-neutral-500">Promotion preserves CloudCode settings and workspace data. If the new application cannot start, the previous installation is restored automatically.</p>
            </div>
          </div>}
          {section === 'memory' && <MemorySettings workspaceId={activeWorkspace?.id || 'default'} workspaceName={activeWorkspace?.name || 'Default'} />}
          {section === 'duck' && <DuckSettings onSaved={onSaved} />}
          {section === 'skills' && <div className="grid gap-5 xl:grid-cols-[280px_minmax(0,1fr)]">
            <div className="rounded-xl border border-white/5 bg-neutral-900/50 p-4">
              <div className="mb-3 flex items-center justify-between"><h4 className="font-medium text-white">Saved prompts</h4><button type="button" onClick={() => { setSkillDraft({ id: '', tag: '', prompt: '' }); setSkillNotice(''); }} className="rounded-lg border border-white/10 p-1.5 text-neutral-300 hover:bg-white/5" aria-label="Add custom skill"><Plus className="h-4 w-4" /></button></div>
              <div className="grid gap-1">{builtinSkills.map(skill => <div key={skill.id} className="rounded-lg border border-blue-500/10 bg-blue-500/5 px-3 py-2"><span className="flex items-center justify-between gap-2"><span className="truncate font-mono text-sm text-blue-300">@{skill.tag}</span><span className="rounded bg-blue-500/10 px-1.5 py-0.5 text-[9px] uppercase tracking-wide text-blue-300">Built in</span></span><span className="mt-0.5 block text-[11px] text-neutral-500">{skill.description}</span></div>)}{skills.map(skill => <div key={skill.id} className="group flex items-center gap-1 rounded-lg hover:bg-white/5"><button type="button" onClick={() => { setSkillDraft({ ...skill }); setSkillNotice(''); }} className="min-w-0 flex-1 px-3 py-2 text-left"><span className="block truncate font-mono text-sm text-blue-300">@{skill.tag}</span><span className="block truncate text-[11px] text-neutral-500">{skill.description || skill.prompt.split(/\s+/).join(' ').slice(0, 120)}</span></button><button type="button" onClick={() => deleteSkill(skill)} className="mr-2 rounded p-1 text-neutral-500 opacity-0 hover:text-red-300 group-hover:opacity-100" aria-label={`Delete ${skill.tag}`}><Trash2 className="h-3.5 w-3.5" /></button></div>)}</div>
              {!skills.length && <p className="pt-3 text-center text-xs text-neutral-600">No additional custom skills saved.</p>}
            </div>
            <div className="rounded-xl border border-white/5 bg-neutral-900/50 p-5">
              <div className="mb-5"><h4 className="flex items-center gap-2 font-medium text-white"><Sparkles className="h-4 w-4 text-blue-400" />Custom Skills &amp; Prompts</h4><p className="mt-1 text-xs text-neutral-500">Create an @tag that adds its instructions to one chat request.</p></div>
              <div className="grid gap-4">
                <label className={labelClass}>Tag<input className={`${inputClass} font-mono`} value={skillDraft.tag} onChange={event => setSkillDraft(current => ({ ...current, tag: event.target.value }))} placeholder="CodeReview" maxLength={33} /></label>
                <label className={labelClass}>Short description (shown to agent at rest)<input className={inputClass} value={skillDraft.description || ""} maxLength={160} placeholder="e.g., Strict code review checklist for Rust and TypeScript" onChange={event => setSkillDraft(current => ({ ...current, description: event.target.value }))} /></label>
                <label className={labelClass}>System Prompt<textarea className={`${inputClass} min-h-48 resize-y`} value={skillDraft.prompt} onChange={event => setSkillDraft(current => ({ ...current, prompt: event.target.value }))} placeholder="You are a strict code reviewer. Focus on correctness, security, and performance." /></label>
                <div className="flex items-center gap-3"><button type="button" onClick={saveSkill} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500">{skillDraft.id ? 'Update skill' : 'Save skill'}</button>{skillDraft.id && <button type="button" onClick={() => setSkillDraft({ id: '', tag: '', prompt: '' })} className="rounded-lg border border-white/10 px-4 py-2 text-sm text-neutral-300 hover:bg-white/5">Cancel edit</button>}</div>
                {skillNotice && <p role="status" className="text-xs text-neutral-400">{skillNotice}</p>}
              </div>
            </div>
          </div>}
          {section === 'comfy' && <div className="grid gap-5">
            <div className="rounded-xl border border-white/5 bg-neutral-900/50 p-5">
              <div className="mb-5 flex items-start justify-between gap-4">
                <div><h4 className="flex items-center gap-2 font-medium text-white"><Image className="h-4 w-4 text-blue-400" />ComfyUI (Image Generation)</h4><p className="mt-1 text-xs text-neutral-500">Use ComfyUI on this PC or securely reach a remote server through a managed SSH tunnel.</p></div>
                <label className="flex items-center gap-2 text-xs text-neutral-300"><input type="checkbox" role="switch" checked={comfy.enabled} onChange={event => { setComfy(current => ({ ...current, enabled: event.target.checked })); setComfyStatus({ state: 'idle', message: '' }); }} />Enabled</label>
              </div>
              <div className="mb-4 grid grid-cols-2 gap-2 rounded-xl border border-white/5 bg-neutral-950 p-1">
                <button type="button" onClick={() => setComfy(current => ({ ...current, connectionMode: 'local' }))} className={`rounded-lg px-3 py-2 text-xs ${comfy.connectionMode === 'local' ? 'bg-blue-600 text-white' : 'text-neutral-400 hover:bg-white/5'}`}>This PC</button>
                <button type="button" onClick={() => setComfy(current => ({ ...current, connectionMode: 'ssh', url: `http://127.0.0.1:${current.localPort || 8188}` }))} className={`rounded-lg px-3 py-2 text-xs ${comfy.connectionMode === 'ssh' ? 'bg-blue-600 text-white' : 'text-neutral-400 hover:bg-white/5'}`}>Remote through SSH</button>
              </div>
              {comfy.connectionMode === 'local' ? <label className={labelClass}>Server URL<input className={`${inputClass} font-mono`} value={comfy.url} onChange={event => { setComfy(current => ({ ...current, url: event.target.value })); setComfyStatus({ state: 'idle', message: '' }); }} placeholder="http://127.0.0.1:8188" /></label> : <div className="grid gap-4 md:grid-cols-2">
                <label className={labelClass}>SSH profile<select className={inputClass} value={comfy.sshProfileId} onChange={event => { setComfy(current => ({ ...current, sshProfileId: event.target.value })); setComfyStatus({ state: 'idle', message: '' }); }}><option value="">Choose a saved profile</option>{profiles.map(profile => <option key={profile.id} value={profile.id} disabled={profile.authMethod === 'password'}>{profile.name}{profile.authMethod === 'password' ? ' (password cannot auto-start)' : ''}</option>)}</select></label>
                <label className={labelClass}>Local URL<input className={`${inputClass} font-mono text-neutral-500`} value={`http://127.0.0.1:${comfy.localPort || 8188}`} readOnly /></label>
                <label className={labelClass}>Local port<input className={`${inputClass} font-mono`} type="number" min="1" max="65535" value={comfy.localPort} onChange={event => { const localPort = Number(event.target.value); setComfy(current => ({ ...current, localPort, url: `http://127.0.0.1:${localPort}` })); setComfyStatus({ state: 'idle', message: '' }); }} /></label>
                <label className={labelClass}>Remote ComfyUI port<input className={`${inputClass} font-mono`} type="number" min="1" max="65535" value={comfy.remotePort} onChange={event => { setComfy(current => ({ ...current, remotePort: Number(event.target.value) })); setComfyStatus({ state: 'idle', message: '' }); }} /></label>
                <div className="md:col-span-2 rounded-lg border border-white/5 bg-black/20 p-3 text-xs text-neutral-400"><strong className="text-neutral-300">Remote target:</strong> <span className="font-mono">127.0.0.1:{comfy.remotePort || 8188}</span>. CloudCode starts the tunnel silently, reconnects it if SSH drops, and closes it when CloudCode exits.</div>
              </div>}
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <button onClick={saveComfy} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500">Save configuration</button>
                <button onClick={testComfy} disabled={comfyStatus.state === 'testing'} className="rounded-lg border border-white/10 px-4 py-2 text-sm text-neutral-300 hover:bg-white/5 disabled:opacity-40">{comfyStatus.state === 'testing' ? 'Testing…' : 'Test connection'}</button>
                {comfyStatus.state === 'connected' && <span className="rounded-full bg-emerald-500/10 px-2.5 py-1 text-xs text-emerald-300">Connected</span>}
                {comfyStatus.state === 'failed' && <span className="rounded-full bg-red-500/10 px-2.5 py-1 text-xs text-red-300">Connection Failed</span>}
                {comfy.connectionMode === 'ssh' && comfy.tunnel?.state && <span className={`rounded-full px-2.5 py-1 text-xs ${comfy.tunnel.state === 'ready' ? 'bg-emerald-500/10 text-emerald-300' : comfy.tunnel.state === 'error' ? 'bg-red-500/10 text-red-300' : 'bg-neutral-800 text-neutral-400'}`}>SSH tunnel: {comfy.tunnel.state}</span>}
              </div>
              {comfyStatus.message && <p role={comfyStatus.state === 'failed' ? 'alert' : 'status'} className={`mt-3 text-xs ${comfyStatus.state === 'failed' ? 'text-red-400' : 'text-neutral-400'}`}>{comfyStatus.message}</p>}
              {comfyStatus.state === 'failed' && <div className="mt-3 rounded-lg border border-white/5 bg-black/20 p-3 text-xs text-neutral-400">
                <p>CloudCode manages the SSH tunnel but does not install or launch ComfyUI on the remote computer. Start ComfyUI there first, then test again.</p>
                <a href="https://comfy.org/download/" target="_blank" rel="noreferrer" className="mt-2 inline-flex text-blue-400 hover:text-blue-300">Download ComfyUI from the official site</a>
              </div>}
              {comfy.tunnel?.error && <p role="alert" className="mt-3 whitespace-pre-wrap break-words text-xs text-red-400">{comfy.tunnel.error}</p>}
              <p className="mt-4 text-xs text-neutral-500">When enabled, image generation and image editing tools become available to the AI for the active workspace. Remote mode still exposes only a loopback URL to CloudCode.</p>
            </div>
          </div>}
          {section === 'ssh' && <div className="grid gap-5 xl:grid-cols-[240px_minmax(0,1fr)]">
            <div className="rounded-xl border border-white/5 bg-neutral-900/50 p-3">
              <div className="mb-3 flex items-center justify-between px-1"><span className="text-xs font-semibold uppercase tracking-wider text-neutral-500">Saved profiles</span><button onClick={addProfile} className="rounded-lg border border-white/5 p-1.5 text-blue-400 hover:bg-white/5" aria-label="New SSH profile"><Plus className="h-4 w-4" /></button></div>
              <div className="grid gap-1">
                {profiles.length ? profiles.map(profile => <button key={profile.id} onClick={() => selectProfile(profile)} className={`rounded-lg px-3 py-2 text-left ${selectedId === profile.id ? 'bg-blue-600 text-white' : 'text-neutral-400 hover:bg-white/5 hover:text-white'}`}><strong className="block truncate text-sm font-medium">{profile.name}</strong><span className="block truncate font-mono text-[11px] opacity-70">{profile.hostname}</span></button>) : <p className="px-2 py-5 text-center text-xs text-neutral-600">No saved profiles</p>}
              </div>
            </div>

            <div className="grid gap-5">
              <div className="rounded-xl border border-white/5 bg-neutral-900/50 p-5">
                <div className="mb-5 flex items-start justify-between gap-4"><div><h4 className="flex items-center gap-2 font-medium text-white"><Server className="h-4 w-4 text-blue-400" />SSH profile</h4><p className="mt-1 text-xs text-neutral-500">Saving writes a managed entry under ~/.ssh/config.d so terminals and workspaces use the same connection.</p></div>{selectedId && <button onClick={deleteProfile} className="rounded-lg border border-red-500/20 p-2 text-red-400 hover:bg-red-500/10" aria-label="Delete SSH profile"><Trash2 className="h-4 w-4" /></button>}</div>
                <div className="grid gap-4 md:grid-cols-2">
                  <label className={labelClass}>Profile name<input className={inputClass} value={draft.name} maxLength={64} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
                  <label className={labelClass}>OpenSSH alias<input className={`${inputClass} font-mono`} list="cloudcode-ssh-aliases" value={draft.hostAlias} onChange={event => setDraft({ ...draft, hostAlias: event.target.value })} placeholder="mini or leave blank to generate" /><datalist id="cloudcode-ssh-aliases">{sshAliases.map(alias => <option key={alias.id} value={alias.id}>{alias.name || alias.id}</option>)}</datalist></label>
                  <label className={labelClass}>Hostname or IP<input className={`${inputClass} font-mono`} value={draft.hostname} onChange={event => setDraft({ ...draft, hostname: event.target.value })} placeholder="server.example.com" /></label>
                  <label className={labelClass}>Username<input className={`${inputClass} font-mono`} value={draft.username} onChange={event => setDraft({ ...draft, username: event.target.value })} placeholder="Optional when using SSH config" /></label>
                  <label className={labelClass}>Authentication<select className={inputClass} value={draft.authMethod} onChange={event => setDraft({ ...draft, authMethod: event.target.value as SshProfile['authMethod'] })}><option value="config">OpenSSH config</option><option value="key">Key</option><option value="password">Password</option></select></label>
                  {draft.authMethod === 'key' && <label className={labelClass}>Identity file<input className={`${inputClass} font-mono`} value={draft.identityFile} onChange={event => setDraft({ ...draft, identityFile: event.target.value })} placeholder="C:\\Users\\name\\.ssh\\id_ed25519" /></label>}
                </div>
                {draft.authMethod === 'password' && <div className="mt-4 flex gap-2 rounded-lg border border-amber-500/15 bg-amber-500/5 p-3 text-xs text-amber-200"><KeyRound className="h-4 w-4 shrink-0" /><span>Passwords are entered in the interactive terminal when connecting and are never saved in this profile.</span></div>}
              </div>

              <div className="rounded-xl border border-white/5 bg-neutral-900/50 p-5">
                <div className="mb-4 flex items-start justify-between gap-4"><div><h4 className="font-medium text-white">Port forwarding rules</h4><p className="mt-1 text-xs text-neutral-500">Map a remote application port to an available port on this laptop.</p></div><button onClick={() => setDraft({ ...draft, portForwarding: [...draft.portForwarding, createPortForwardingRule()] })} disabled={draft.portForwarding.length >= 16} className="flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-40"><Plus className="h-3.5 w-3.5" />Add rule</button></div>
                <div className="grid gap-3">
                  {draft.portForwarding.length ? draft.portForwarding.map(rule => <div key={rule.id} className="grid items-end gap-2 rounded-xl border border-white/5 bg-neutral-950 p-3 md:grid-cols-[minmax(0,1fr)_110px_24px_110px_36px]">
                    <label className={labelClass}>Remote host<input className={`${inputClass} font-mono`} value={rule.remoteHost} onChange={event => updateRule(rule.id, 'remoteHost', event.target.value)} /></label>
                    <label className={labelClass}>Remote port<input className={`${inputClass} font-mono`} type="number" min="1" max="65535" value={rule.remotePort} onChange={event => updateRule(rule.id, 'remotePort', event.target.value)} /></label>
                    <ArrowRight className="mb-2.5 h-4 w-4 text-neutral-600" />
                    <label className={labelClass}>Local port<input className={`${inputClass} font-mono`} type="number" min="1" max="65535" value={rule.localPort} onChange={event => updateRule(rule.id, 'localPort', event.target.value)} /></label>
                    <button onClick={() => setDraft({ ...draft, portForwarding: draft.portForwarding.filter(item => item.id !== rule.id) })} className="mb-0.5 rounded-lg p-2.5 text-neutral-500 hover:bg-red-500/10 hover:text-red-400" aria-label={`Remove forwarding rule for local port ${rule.localPort}`}><Trash2 className="h-4 w-4" /></button>
                  </div>) : <div className="rounded-xl border border-dashed border-white/10 px-4 py-8 text-center text-sm text-neutral-600">No ports are forwarded for this profile.</div>}
                </div>
                <p className="mt-3 font-mono text-[11px] text-neutral-600">Example: remote 127.0.0.1:3000 → local 127.0.0.1:3000. Tunnels start with the SSH workspace connection and close when it disconnects.</p>
              </div>

              <div className="flex items-center justify-between gap-4"><p className="min-h-5 text-xs text-neutral-400" role="status">{notice}</p><button onClick={() => void saveProfile()} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500">Save profile</button></div>
            </div>
          </div>}
        </div>
      </div>
    </section>
  </div>;
}
