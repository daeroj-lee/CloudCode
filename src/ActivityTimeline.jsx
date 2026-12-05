import { useEffect, useRef, useState } from 'react';
import { AppWindow, MousePointer2, Type, ArrowDownUp } from 'lucide-react';
import { formatDuration } from './native-activity.js';

function Step({ step }) {
  const bodyRef = useRef(null);
  const WindowsIcon = step.title?.startsWith('Windows · ') ? (step.title.includes('Invoke') ? MousePointer2 : step.title.includes('field') ? Type : step.title.includes('Scroll') ? ArrowDownUp : AppWindow) : null;
  const running = step.status === 'running';
  useEffect(() => {
    if (running && bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [running, step.detail]);

  const time = running ? formatDuration(step.durationMs) : step.status === 'done' ? (Number.isFinite(step.durationMs) ? formatDuration(step.durationMs) : '') : step.status;
  const row = <>
    {WindowsIcon ? <WindowsIcon className="h-3 w-3" role="img" aria-label={step.status} /> : <span className="ai-step-dot" role="img" aria-label={step.status} />}
    <span className="ai-step-title" title={step.model ? step.title + " (" + step.model + ")" : step.title}>{step.title}{step.tier && <small className="ml-2 opacity-70">{step.tier}</small>}</span>
    <span className="ai-step-time">{time}</span>
  </>;
  if (!step.detail && !step.result) return <li className="ai-step" data-status={step.status}><div className="ai-step-row">{row}</div></li>;
  return <li className="ai-step" data-status={step.status}>
    {/* Progress details open during the step and collapse on completion. */}
    <details open={running && step.kind === 'thinking' ? true : undefined}>
      <summary className="ai-step-row">{row}</summary>
      <pre className="ai-step-body" ref={bodyRef}>{[step.detail, step.result].filter(Boolean).join('\n\n')}</pre>
      {step.detailTruncated && <p className="ai-step-note">Long activity details were shortened when saved.</p>}
      {step.detailOmitted && <p className="ai-step-note">Older activity details were omitted to keep history small.</p>}
    </details>
  </li>;
}

// Live use: pass steps, state, elapsedMs, open, onToggle, onStop.
// Saved use: pass record, the activity object stored on an assistant message.
/** @param {{record?:any,steps?:any[],state?:string,elapsedMs?:number,open?:boolean,onToggle?:function,onStop?:function,compact?:boolean}} props */
export default function ActivityTimeline({ record = null, steps: liveSteps = [], state = 'complete', elapsedMs = 0, open = false, onToggle, onStop, compact = false }) {
  const [expanded,setExpanded]=useState(false);
  const steps = record ? record.steps : liveSteps;
  if (!steps?.length && !onStop) return null;
  const phase = record ? ({failed:'error',cancelled:'stopped',interrupted:'stopped'}[record.state] || 'complete') : state;
  const duration = formatDuration(record ? record.durationMs : elapsedMs);
  const heading = phase === 'working' ? `Working for ${duration}`
    : phase === 'error' ? `Failed after ${duration}`
      : phase === 'stopped' ? `Stopped after ${duration}`
        : `Worked for ${duration}`;
  const controlled = !record && typeof onToggle === 'function';
  const shown = controlled ? open : expanded;
  const current = phase === 'working' && !shown && compact ? steps.findLast(step => step.status === 'running') : null;
  const interrupt = onStop && <button type="button" className="ai-stop-button ai-interrupt" onClick={onStop} aria-label="Interrupt model generation"><span aria-hidden="true" />Interrupt</button>;
  const details = <details className={`ai-activity ${phase}`} open={shown} onToggle={event=>{if(controlled)onToggle(event.currentTarget.open);else setExpanded(event.currentTarget.open);}}>
    <summary>
      <span className="ai-activity-indicator" aria-hidden="true" />
      <strong>{heading}</strong>
      <span>{steps.length} {steps.length === 1 ? 'step' : 'steps'}</span>
    </summary>
    {shown && <ol className="ai-steps">{steps.map((step, index) => <Step key={step.id || index} step={step} />)}</ol>}
    {!compact && interrupt}
  </details>;
  return compact && onStop ? <div className="native-live-activity">
    {details}{interrupt}
    {current && <small className="native-current-action" title={current.title}>{current.title}</small>}
  </div> : details;
}
