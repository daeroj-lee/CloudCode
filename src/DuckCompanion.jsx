import useWindowVisible from './useWindowVisible.js';
import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Minus, SendHorizontal, X } from 'lucide-react';
import OrangeCatCharacter from './OrangeCatCharacter';

const pet = globalThis.cloudCodePet;
const busyActions = ['eating', 'typing', 'reading', 'inspecting', 'fixing'];
const busyActionDuration = 2400;
const previewSlots = Array.from({ length: 20 }, (_, index) => index);

export default function DuckCompanion() {
  const visible = useWindowVisible();
  const [state, setState] = useState(() => pet?.state() || {});
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  const [deciding, setDeciding] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [direction, setDirection] = useState('right');
  const [settling, setSettling] = useState(false);
  const [busyAction, setBusyAction] = useState('idle');
  const settleTimer = useRef(null), moveFrame = useRef(null);
  const drag = useRef(null), end = useRef(null), textarea = useRef(null), passthrough = useRef(true);
  const context = state.context;
  const busy = Boolean(context?.busy || state.pending);
  const isCat = state.settings?.character === 'orange-cat';
  const layout = state.layout;
  const displayedCatAction = busy ? (busyAction === 'idle' ? busyActions[0] : busyAction) : 'idle';
  useEffect(() => () => { clearTimeout(settleTimer.current); cancelAnimationFrame(moveFrame.current); }, []);
  useEffect(() => {
    document.documentElement.classList.add('duck-surface'); document.body.classList.add('duck-surface');
    const off = pet?.onState(setState);
    if (pet) setState(pet.state());
    const key = event => { if (event.key === 'Escape') pet?.expand(false); };
    document.addEventListener('keydown', key);
    return () => { off?.(); document.removeEventListener('keydown', key); };
  }, []);
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest' }); }, [context?.messages, context?.streaming, context?.status, state.expanded]);
  useEffect(() => { if (state.expanded) textarea.current?.focus(); }, [state.expanded]);
  useEffect(() => {
    if (!visible || !busy || !isCat) { setBusyAction('idle'); return undefined; }
    let index = 0;
    setBusyAction(busyActions[index]);
    const timer = setInterval(() => { index = (index + 1) % busyActions.length; setBusyAction(busyActions[index]); }, busyActionDuration);
    return () => clearInterval(timer);
  }, [busy, isCat, visible]);
  const submit = async () => {
    try {
      if (!context || busy || !input.trim()) return;
      const submitted = input;
      setError('');
      await pet.submit({ text: submitted, workspaceId: context.workspaceId });
      setInput(current => current === submitted ? '' : current);
    } catch (reason) { setError(String(reason)); }
  };
  const mouse = event => {
    const ignore = !drag.current && !event.target.closest('[data-pet-hit]');
    if (passthrough.current !== ignore) { passthrough.current = ignore; pet?.passthrough(ignore); }
  };
  const finishDrag = cancelled => {
    if (!drag.current) return;
    const moved = drag.current.moved;
    drag.current = null; setDragging(false);
    cancelAnimationFrame(moveFrame.current); moveFrame.current = null;
    if (moved) {
      if (!cancelled) pet.move({ drag: true });
      pet.savePosition(); setSettling(true);
      clearTimeout(settleTimer.current); settleTimer.current = setTimeout(() => setSettling(false), 320);
    } else { pet.savePosition(); if (!cancelled) pet.expand(!state.expanded); }
  };
  const review = state.approvalReview;
  const commandReview = review?.command && pet?.decideCommand ? review : null;
  const decideCommand = async approved => {
    setDeciding(true);
    setError('');
    try {
      await pet.decideCommand(commandReview, approved);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setDeciding(false);
    }
  };
  const status = review ? 'Review approval' : context?.approval ? 'Approval needed' : busy ? (isCat ? 'Busy…' : 'Working…') : context?.canSend ? 'Ready to chat' : context?.model ? 'Open model settings' : 'Choose a model';
  return <div style={{ animationPlayState: visible ? 'running' : 'paused' }} className={`duck-desktop ${isCat ? 'cat-companion' : ''}`} onMouseMove={mouse} onMouseLeave={() => { if (!drag.current) { passthrough.current = true; pet?.passthrough(true); } }}>
    {state.expanded && layout?.chat && <section className="duck-chat" style={{ left: layout.chat.x, top: layout.chat.y, width: layout.chat.width, height: layout.chat.height }} data-side={layout.side} data-pet-hit role="region" aria-label="Desktop companion chat">
      <header><div><strong>{isCat ? 'CloudCode Cat' : 'CloudCode Duck'}</strong><small>{context?.workspaceName || 'Open a workspace'} · {context?.provider || 'No provider'}</small></div>
        <button onClick={() => pet.openCloudCode()} aria-label="Open CloudCode workspace" title="Open CloudCode"><ArrowUpRight size={16} /></button>
        <button onClick={() => pet.expand(false)} aria-label="Collapse companion chat"><Minus size={16} /></button>
      </header>
      <div className="duck-model" title={context?.model}>{context?.model || 'Select a model in CloudCode'}</div>
      <div className="duck-chat-history" aria-live="polite">
        {!context?.messages?.length && <p>Chat here using your active workspace and model. Drag the character to move it.</p>}
        {previewSlots.map(index => {
          const message = context?.messages?.[index];
          return <div key={index} hidden={!message} className={message ? `duck-message ${message.role}` : undefined}>
            <small>{message ? (message.role === 'user' ? 'You' : 'Assistant') : '\u00a0'}</small>
            <span>{message?.content || '\u00a0'}</span>
            {message?.images > 0 && <em>{message.images} image(s) · preview in CloudCode</em>}
          </div>;
        })}
        {busy && context?.streaming && <div className="duck-message assistant">{context.streaming}</div>}
        {busy && !commandReview && <p className="duck-working">{context?.approval ? 'Open CloudCode to review the requested action.' : context?.status || 'Working on your request…'}</p>}
        <div ref={end} />
      </div>
      {(error || state.error || context?.notice) && <p className="duck-notice" role="status">{error || state.error || context.notice}</p>}
      {commandReview && <section className="duck-command-review" aria-label="Command approval">
        <strong>{commandReview.commandTarget}</strong>
        <pre tabIndex={0}>{commandReview.command}</pre>
        <div>
          <button className="cc-btn cc-btn-primary" disabled={deciding} onClick={() => void decideCommand(true)}>Approve command</button>
          <button className="cc-btn cc-btn-secondary" disabled={deciding} onClick={() => void decideCommand(false)}>Reject</button>
        </div>
      </section>}
      {!busy && !context?.canSend && <p className="duck-notice">Open CloudCode to choose or verify a model.</p>}
      <div className="duck-chat-compose"><textarea ref={textarea} aria-label="Message from desktop companion" value={input} disabled={busy} maxLength={8192} spellCheck autoCorrect="on" autoCapitalize="sentences"
        onChange={event => setInput(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); } }} placeholder="Ask your CloudCode model…" rows={2} />
        {busy ? <button className="duck-stop" onClick={() => pet.stop()}>Stop</button>
          : <button className="duck-send" aria-label="Send companion message" disabled={!context?.canSend || !input.trim()} onClick={submit}><SendHorizontal size={15} /></button>}
      </div>
      <footer>Open CloudCode for full messages and approvals.</footer>
    </section>}
    <div className={`duck-character ${busy ? 'working' : ''} ${dragging ? 'dragging' : ''} ${settling ? 'settling' : ''} facing-${direction}`} data-pet-hit style={{ left: layout?.pet.x ?? 7, top: layout?.pet.y ?? 7, '--duck-scale': layout?.pet.scale ?? 1, '--pet-height': `${layout?.pet.baseHeight ?? 160}px` }}>
      <button className="duck-hide" aria-label="Hide desktop companion" title="Hide desktop companion" onClick={() => pet.hide()}><X size={14} /></button>
      <button className="duck-body" aria-label="Open companion chat" title="Click to chat. Drag to move. Right-click for options."
        onClick={event => { if (event.detail === 0) pet.expand(!state.expanded); }}
        onPointerDown={event => { if (event.button !== 0) return; event.currentTarget.setPointerCapture(event.pointerId); pet.beginDrag(); clearTimeout(settleTimer.current); setSettling(false); drag.current = { x: event.screenX, y: event.screenY, lastX: event.screenX, moved: false }; }}
        onPointerMove={event => { if (!drag.current) return; const dx = event.screenX - drag.current.x, dy = event.screenY - drag.current.y;
          if (Math.abs(dx) + Math.abs(dy) > 5) { drag.current.moved = true; setDragging(true); }
          if (Math.abs(event.screenX - drag.current.lastX) > 1) setDirection(event.screenX < drag.current.lastX ? 'left' : 'right');
          drag.current.lastX = event.screenX;
          if (drag.current.moved && !moveFrame.current) moveFrame.current = requestAnimationFrame(() => { moveFrame.current = null; pet.move({ drag: true }); });
        }}
        onPointerUp={() => finishDrag(false)} onPointerCancel={() => finishDrag(true)} onLostPointerCapture={() => finishDrag(true)}
        onKeyDown={event => {
          const delta = { ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, -10], ArrowDown: [0, 10] }[event.key];
          if (delta && layout) { event.preventDefault(); pet.move({ x: layout.anchor.x + delta[0], y: layout.anchor.y + delta[1] }); pet.savePosition(); if (delta[0]) setDirection(delta[0] < 0 ? 'left' : 'right'); }
        }}>
        <span className="pet-facing"><span className="pet-motion">
        {isCat ? <OrangeCatCharacter action={displayedCatAction} /> : <svg viewBox="0 0 150 130" role="img" aria-label="Animated duck companion">
          <ellipse className="duck-shadow" cx="73" cy="117" rx="45" ry="6" fill="#0004" />
          <g className="duck-art"><path d="M32 78 13 66 18 91 42 104Z" fill="#f4b92d" /><ellipse cx="69" cy="85" rx="46" ry="30" fill="#f8cd45" />
            <path d="M43 78Q67 61 83 85Q72 107 48 95" fill="#e9b52f" /><circle cx="99" cy="46" r="30" fill="#ffdf64" />
            <path d="M122 45Q150 47 142 59Q130 65 121 57Z" fill="#ed8a38" /><path d="M123 53 142 54" stroke="#ad6229" strokeWidth="2" />
            <g className="duck-eye"><ellipse cx="107" cy="41" rx="4" ry="6" fill="#27272a" /><circle cx="108" cy="39" r="1.4" fill="white" /></g>
            <ellipse cx="113" cy="58" rx="6" ry="3.5" fill="#f6ab52" /><path d="M56 112 50 120 66 120M81 113 78 121 94 121" fill="none" stroke="#ed8a38" strokeWidth="5" strokeLinecap="round" />
          </g>
        </svg>}
        </span></span>
      </button>
      <button className="duck-status" aria-live="polite" onClick={() => {
        if (commandReview) {
          setError('');
          pet.expand(true);
        } else if (review) {
          setError('');
          void pet.reviewApproval(review).catch(reason => { setError(String(reason)); pet.expand(true); });
        } else pet.expand(true);
      }}>{status}</button>
    </div>
  </div>;
}
