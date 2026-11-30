import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Eye, ImagePlus, Wrench } from 'lucide-react';

type Capability = { imageGeneration?: boolean; imageInput?: boolean; imageInputStatus?: string; source?: string };
type Props = {
  label: string;
  models: string[];
  value: string;
  disabled?: boolean;
  capabilities?: Record<string, Capability>;
  checks?: Record<string, { status?: string; hidden?: boolean; message?: string }>;
  showUnavailable?: boolean;
  onChange: (model: string) => void;
};

export default function ModelPicker({ label, models, value, disabled, capabilities = {}, checks = {}, showUnavailable = false, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [position, setPosition] = useState({ left: 0, top: 0, width: 240, maxHeight: 240 });
  const anchor = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const options = [...new Set([...(value && !models.includes(value) ? [value] : []), ...models])].filter(model => showUnavailable || !checks[model]?.hidden);
  const expanded = open && !disabled;
  const imageIcon = (model: string) => capabilities[model]?.imageGeneration === true
    ? <span title="Image generation"><ImagePlus className="model-image-icon" aria-label="Image generation" role="img" /></span> : null;
  const visionIcon = (model: string) => capabilities[model]?.imageInput === true
    ? <span title="Understands images (reported by provider)"><Eye className="model-vision-icon" aria-label="Understands images" role="img" /></span> : null;
  const toolIcon = (model: string) => checks[model]?.status === 'ready'
    ? <span title="Agent tool calls verified"><Wrench className="model-tool-icon" aria-label="Agent tools verified" role="img" /></span> : null;
  useEffect(() => {
    if (!expanded) return;
    const place = () => {
      const rect = anchor.current?.getBoundingClientRect();
      if (!rect) return;
      const room = window.innerHeight - rect.bottom - 12;
      const maxHeight = Math.min(260, Math.max(100, room < 140 ? rect.top - 12 : room));
      setPosition({ left: rect.left, top: room < 140 ? Math.max(8, rect.top - maxHeight - 4) : rect.bottom + 4, width: rect.width, maxHeight });
    };
    const dismiss = (event: MouseEvent) => {
      if (!anchor.current?.contains(event.target as Node) && !menu.current?.contains(event.target as Node)) setOpen(false);
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    document.addEventListener('mousedown', dismiss);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); document.removeEventListener('mousedown', dismiss); };
  }, [expanded]);
  useEffect(() => { if (expanded) document.getElementById(`${id}-${active}`)?.scrollIntoView({ block: 'nearest' }); }, [active, expanded, id]);
  const select = (model: string) => { setOpen(false); onChange(model); anchor.current?.focus(); };
  return <div className="model-picker">
    <button ref={anchor} type="button" role="combobox" aria-label={label} aria-expanded={expanded} aria-haspopup="listbox"
      aria-controls={expanded ? id : undefined} aria-activedescendant={expanded ? `${id}-${active}` : undefined} disabled={disabled}
      onClick={() => { setActive(Math.max(0, options.indexOf(value))); setOpen(current => !current); }}
      onKeyDown={event => {
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault(); setOpen(true);
          setActive(index => event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : Math.max(0, Math.min(options.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1))));
        } else if (expanded && ['Enter', ' '].includes(event.key)) { event.preventDefault(); if (options[active]) select(options[active]); }
        else if (event.key === 'Escape' || event.key === 'Tab') setOpen(false);
      }}>
      <span className="model-picker-name">{value || 'Choose a model'}</span>{toolIcon(value)}{visionIcon(value)}{imageIcon(value)}<ChevronDown size={13} aria-hidden="true" />
    </button>
    {expanded && createPortal(<div ref={menu} id={id} role="listbox" aria-label={label} className="model-picker-menu" style={position}>
      {options.map((model, index) => <div key={model} id={`${id}-${index}`} role="option" aria-selected={model === value}
        className={`model-picker-option${index === active ? ' active' : ''}${['unavailable', 'incompatible'].includes(checks[model]?.status || '') ? ' unavailable' : ''}`}
        onMouseEnter={() => setActive(index)} onMouseDown={event => event.preventDefault()} onClick={() => select(model)}
        title={checks[model]?.message || (capabilities[model]?.imageGeneration ? `Image generation${capabilities[model]?.source === 'provider' ? ' reported by provider' : ' model family'}` : model)}>
        <span className="model-picker-name">{model}{checks[model]?.status === 'unavailable' ? ' (Unavailable)' : checks[model]?.status === 'incompatible' ? ' (No tools)' : ''}</span>
        {toolIcon(model)}{visionIcon(model)}{imageIcon(model)}{model === value && <Check size={12} aria-hidden="true" />}
      </div>)}
    </div>, document.body)}
  </div>;
}
