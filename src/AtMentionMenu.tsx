import { useEffect, useState } from 'react';

export type MentionItem = {
  tag: string;
  label: string;
  category: 'Skills' | 'Agents' | 'Tools / MCP' | 'Workspace';
  description?: string;
};

type Props = {
  items: MentionItem[];
  query: string;
  onSelect: (item: MentionItem) => void;
  onClose: () => void;
  registerKeyHandler: (handler: (event: React.KeyboardEvent<HTMLTextAreaElement>) => boolean) => void;
};

export default function AtMentionMenu({ items, query, onSelect, onClose, registerKeyHandler }: Props) {
  const [activeIndex, setActiveIndex] = useState(0);
  const filtered = items.filter(item => `${item.tag} ${item.label} ${item.category}`.toLowerCase().includes(query)).slice(0, 12);
  useEffect(() => setActiveIndex(0), [query]);
  useEffect(() => {
    registerKeyHandler(event => {
      if (event.key === 'Escape') { event.preventDefault(); onClose(); return true; }
      if (!filtered.length) return false;
      if (event.key === 'ArrowDown') { event.preventDefault(); setActiveIndex(index => (index + 1) % filtered.length); return true; }
      if (event.key === 'ArrowUp') { event.preventDefault(); setActiveIndex(index => (index - 1 + filtered.length) % filtered.length); return true; }
      if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); onSelect(filtered[activeIndex] || filtered[0]); return true; }
      return false;
    });
    return () => registerKeyHandler(() => false);
  }, [activeIndex, filtered, onClose, onSelect, registerKeyHandler]);
  if (!filtered.length) return <div className="absolute bottom-full left-0 z-50 mb-2 w-full rounded-xl border border-white/10 bg-neutral-950 p-3 text-xs text-neutral-500 shadow-2xl">No matching context.</div>;
  const categories = [...new Set(filtered.map(item => item.category))];
  return <div className="absolute bottom-full left-0 z-50 mb-2 max-h-72 w-full overflow-y-auto rounded-xl border border-white/10 bg-neutral-950 p-1.5 shadow-2xl" role="listbox" aria-label="Insert chat context">
    {categories.map(category => <div key={category}>
      <div className="px-2 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-neutral-500">{category}</div>
      {filtered.map((item, index) => item.category === category && <button key={`${item.category}:${item.tag}`} type="button" role="option" aria-selected={index === activeIndex}
        className={`grid w-full grid-cols-[minmax(0,1fr)_auto] gap-2 rounded-lg px-2.5 py-2 text-left ${index === activeIndex ? 'bg-blue-600 text-white' : 'text-neutral-300 hover:bg-white/5'}`}
        onMouseDown={event => event.preventDefault()} onClick={() => onSelect(item)} onMouseEnter={() => setActiveIndex(index)}>
        <span><strong className="block truncate font-mono text-xs">@{item.tag}</strong>{item.description && <span className="mt-0.5 block truncate text-[11px] opacity-70">{item.description}</span>}</span>
        <span className="self-center text-[10px] opacity-60">{item.label}</span>
      </button>)}
    </div>)}
  </div>;
}
