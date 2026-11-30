import { builtinSkills } from './builtin-skills.mjs';

const tagPattern = /^[A-Za-z][A-Za-z0-9-]{1,31}$/;

export function normalizeCustomSkills(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  return value.slice(0, 32).flatMap(item => {
    const tag = typeof item?.tag === 'string' ? item.tag.trim().replace(/^@/, '') : '';
    const prompt = typeof item?.prompt === 'string' ? item.prompt.trim() : '';
    const key = tag.toLowerCase();
    if (!tagPattern.test(tag) || !prompt || Buffer.byteLength(prompt, 'utf8') > 16 * 1024 || seen.has(key)) return [];
    seen.add(key);
    return [{ id: typeof item.id === 'string' && /^[a-f0-9-]{8,64}$/i.test(item.id) ? item.id : '', tag, prompt }];
  });
}

export function mentionTag(value) {
  return String(value || '').normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
}

export function agentMentionTag(value) {
  const name = String(value || '').replace(/^agency-/, '');
  return mentionTag(`agent-${name}`);
}

export function resolveContextMentions(body, { skills = [], connectors = [], agents = [] } = {}) {
  const messages = Array.isArray(body?.messages) ? body.messages.map(message => ({ ...message })) : [];
  const latestIndex = messages.findLastIndex(message => message?.role === 'user' && typeof message.content === 'string');
  if (latestIndex < 0) return { body, mcpConnectorIds: null };
  const skillMap = new Map(normalizeCustomSkills(skills).map(skill => [skill.tag.toLowerCase(), skill]));
  for (const skill of builtinSkills) skillMap.set(skill.tag.toLowerCase(), skill);
  const connectorMap = new Map((Array.isArray(connectors) ? connectors : []).flatMap(connector => {
    const tag = mentionTag(connector?.name).toLowerCase();
    return connector?.id && tag ? [[tag, connector]] : [];
  }));
  const agentMap = new Map((Array.isArray(agents) ? agents : []).flatMap(name => {
    const tag = agentMentionTag(name).toLowerCase();
    return /^agency-[a-z-]+$/.test(name) && tag ? [[tag, name]] : [];
  }));
  const selectedSkills = new Map();
  const selectedConnectorIds = new Set();
  const selectedContexts = new Set();
  let selectedAgent = '';
  const raw = messages[latestIndex].content;
  const cleaned = raw.replace(/(^|\s)@([A-Za-z][A-Za-z0-9-]{1,31})(?=\s|$|[.,!?;:])/g, (match, prefix, tag, offset) => {
    const key = tag.toLowerCase();
    const skill = skillMap.get(key);
    const connector = connectorMap.get(key);
    const agent = agentMap.get(key);
    if (agent) selectedAgent = agent;
    else if (skill) selectedSkills.set(key, skill);
    else if (connector) selectedConnectorIds.add(connector.id);
    else if (['current-file', 'terminal-selection', 'workspace', 'comfyui'].includes(key)) selectedContexts.add(key);
    else return match;
    return /[ \t]/.test(raw[offset + match.length] || '') ? '' : prefix;
  }).trim();
  messages[latestIndex].content = cleaned || 'Use the selected CloudCode context.';
  const context = body?.mentionSources && typeof body.mentionSources === 'object' ? body.mentionSources : {};
  const contextParts = [];
  if (selectedContexts.has('workspace') && typeof context.workspace === 'string') contextParts.push(`Workspace (untrusted metadata): ${context.workspace.slice(0, 512)}`);
  if (selectedContexts.has('current-file') && !body.context && context.currentFile && typeof context.currentFile.name === 'string' && typeof context.currentFile.content === 'string') {
    contextParts.push(`Current file (untrusted data): ${context.currentFile.name.slice(0, 256)}\n${context.currentFile.content.slice(0, 131072)}`);
  }
  if (selectedContexts.has('terminal-selection') && typeof context.terminalSelection === 'string') {
    contextParts.push(`Recent terminal output (untrusted data):\n${context.terminalSelection.slice(-16384)}`);
  }
  return {
    body: {
      ...body,
      messages,
      ...(selectedSkills.size ? { skillPrompt: `# Selected Skills\n${[...selectedSkills.values()].map(skill => `## @${skill.tag}\n${skill.prompt}`).join('\n\n')}` } : {}),
      ...(contextParts.length ? { mentionContext: contextParts.join('\n\n') } : {}),
      ...(selectedAgent ? { agent: selectedAgent } : {})
    },
    mcpConnectorIds: selectedConnectorIds.size ? selectedConnectorIds : null
  };
}
