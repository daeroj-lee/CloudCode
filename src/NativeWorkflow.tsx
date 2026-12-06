import { useEffect, useRef, useState } from 'react';
import { nativeRuntime as api, type NativeProvider, type WorkflowDefinition, type WorkflowMessage, type WorkspaceWorkflow } from './desktop/native-runtime';

export default function NativeWorkflow({workspaceId, profiles, disabled}: {workspaceId: string; profiles: NativeProvider[]; disabled?: boolean}) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<WorkspaceWorkflow>({revision: 0, enabled: false, definition: null});
  const [draft, setDraft] = useState<WorkflowDefinition | null>(null);
  const [messages, setMessages] = useState<WorkflowMessage[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [proposing, setProposing] = useState(false);
  const [notice, setNotice] = useState('');
  const generation = useRef(0);
  useEffect(() => {
    let alive = true;
    void api.workflow(workspaceId).then(value => {if (alive) setSaved(value);}).catch(error => {if (alive) setNotice(String(error));});
    return () => {alive = false; generation.current++; void api.cancelWorkflow(workspaceId).catch(() => {});};
  }, [workspaceId]);
  const eligible = profiles.filter(p => p.kind !== 'autoroute');
  const send = async () => {
    if (!input.trim() || busy || disabled) return;
    const turn: WorkflowMessage[] = [...messages, {role: 'user', content: input}];
    const current = ++generation.current;
    setMessages(turn); setInput(''); setBusy(true); setProposing(true); setNotice(''); setDraft(null);
    try {
      const reply = await api.proposeWorkflow(workspaceId, turn.slice(-12));
      if (generation.current !== current) return;
      setMessages([...turn, {role: 'assistant', content: reply.message}]);
      setDraft(reply.workflow); setSaved(value => ({...value, revision: reply.revision}));
    } catch (error) {if (generation.current === current) setNotice(String(error));}
    finally {if (generation.current === current) {setBusy(false); setProposing(false);}}
  };
  const save = async (value: WorkspaceWorkflow) => {
    setBusy(true); setNotice('');
    try {setSaved(await api.saveWorkflow(workspaceId, value)); setDraft(null); setNotice('Workspace workflow saved');}
    catch (error) {setNotice(String(error));}
    finally {setBusy(false);}
  };
  return <section className="native-workflow" aria-label="First-responder workflow">
    <div className="native-workflow-heading">
      <button type="button" className="cc-btn cc-btn-secondary" aria-expanded={open} onClick={() => setOpen(!open)}>Talk to the agent</button>
      <span>{saved.enabled ? 'Workspace workflow on' : 'Workspace workflow off'}</span>
      {saved.definition && <label><input type="checkbox" aria-label="Enable workspace workflow" checked={saved.enabled} disabled={disabled || busy} onChange={event => void save({...saved, enabled: event.target.checked})} /> Use workflow</label>}
    </div>
    {open && <div className="native-workflow-body">
      <p>Choose the saved models that plan, implement, review, and finish. Enable the first responder and select Unity to run this workflow. Specific-model choices bypass it.</p>
      <div role="log" aria-label="Workflow conversation" className="native-workflow-messages">{messages.map((message, index) => <p key={index}><strong>{message.role === 'user' ? 'You' : 'Agent'}</strong><br />{message.content}</p>)}</div>
      <form onSubmit={event => {event.preventDefault(); void send();}}>
        <label>Workflow instructions<textarea aria-label="Workflow instructions" rows={2} maxLength={8000} value={input} disabled={disabled || busy} placeholder="Use my local model to plan, another saved model to implement, and a third to review. Repeat when checks fail." onChange={event => setInput(event.target.value)} /></label>
        <div className="native-workflow-heading"><button className="cc-btn cc-btn-secondary" disabled={disabled || busy || !input.trim()}>Send to agent</button>
          {proposing && <button type="button" onClick={() => {generation.current++; setBusy(false); setProposing(false); void api.cancelWorkflow(workspaceId).catch(error => setNotice(String(error)));}}>Cancel</button>}
        </div>
      </form>
      {(draft || saved.definition) && <fieldset disabled={disabled || busy} aria-label="Review workflow">
        <legend>{draft ? 'Review proposed workflow' : 'Saved workspace workflow'}</legend>
        {(['planner', 'worker', 'reviewer', 'finisher'] as const).map(role => {
          const value = draft || saved.definition!;
          return <label key={role}>{role === 'planner' ? 'Plan' : role === 'worker' ? 'Implement' : role === 'reviewer' ? 'Review and test' : 'Finish and prepare PR'}
            <select aria-label={`Workflow ${role}`} value={value[role].providerId} onChange={event => {const p = eligible.find(p => p.id === event.target.value); if (p) setDraft({...value, [role]: {providerId: p.id, model: p.model}});}}>
              {!eligible.some(p => p.id === value[role].providerId) && <option value={value[role].providerId}>Unavailable connection</option>}
              {eligible.map(p => <option key={p.id} value={p.id}>{p.name} · {p.model || 'CLI default'}</option>)}
            </select>
          </label>;
        })}
        <label>Correction cycles<select aria-label="Workflow correction cycles" value={(draft || saved.definition!).maxCycles} onChange={event => setDraft({...draft || saved.definition!, maxCycles: Number(event.target.value)})}>{[1,2,3,4,5].map(value => <option key={value}>{value}</option>)}</select></label>
        <p>Review can inspect and run approved tests, but cannot edit files. Cloud stages ask before sharing. Offline mode pauses unavailable cloud stages. PR publication requires separate approval.</p>
        {draft && <div className="native-workflow-heading"><button type="button" className="cc-btn cc-btn-primary" onClick={() => void save({...saved, enabled: true, definition: draft})}>Save workflow</button><button type="button" className="cc-btn cc-btn-secondary" onClick={() => setDraft(null)}>Discard proposal</button></div>}
      </fieldset>}
    </div>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
