import { useCallback, useLayoutEffect, useRef, useState } from 'react';

function MeasuredRow({ children, rowKey, measure, deferOffscreen, estimate }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (entry) measure(rowKey, entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height);
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [rowKey, measure]);
  return <div ref={ref} data-virtual-row style={deferOffscreen ? { contain: 'paint', contentVisibility: 'auto', containIntrinsicSize: `auto ${estimate}px` } : undefined}>{children}</div>;
}

export default function VirtualRows({ items, render, getKey, estimate = 40, scrollRef, height = 360, stickToBottom = false, pinnedKey = null, deferOffscreen = false, overscan = 500 }) {
  const root = useRef(null), ownScroll = useRef(null), sizes = useRef(new Map()), following = useRef(stickToBottom);
  const viewportUpdate = useRef(null);
  const [revision, setRevision] = useState(0), [viewport, setViewport] = useState(() => deferOffscreen ? { top: stickToBottom ? Math.max(0, items.length * estimate - height) : 0, height } : { top: 0, height: 800 });
  const measure = useCallback((key, size) => {
    if (size > 0 && sizes.current.get(key) !== size) { sizes.current.set(key, size); setRevision(value => value + 1); }
  }, []);
  const keys = items.map(getKey);
  let total = 0;
  const offsets = keys.map(key => { const value = total; total += sizes.current.get(key) || estimate; return value; });
  useLayoutEffect(() => {
    const active = new Set(keys);
    for (const key of sizes.current.keys()) if (!active.has(key)) sizes.current.delete(key);
  });
  const viewportRevision = deferOffscreen ? 0 : revision;
  useLayoutEffect(() => {
    const scroll = scrollRef?.current || ownScroll.current;
    if (!scroll) return undefined;
    let frame;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const selected = window.getSelection();
        // Keep selected DOM rows mounted until the selection is released.
        if (selected && !selected.isCollapsed && root.current?.contains(selected.anchorNode)) return;
        if (stickToBottom && following.current) scroll.scrollTop = scroll.scrollHeight;
        const top = Math.max(0, scroll.getBoundingClientRect().top - root.current.getBoundingClientRect().top);
        const height = scroll.clientHeight || 800;
        setViewport(previous => deferOffscreen && previous.top === top && previous.height === height ? previous : { top, height });
      });
    };
    const onScroll = () => { following.current = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 80; update(); };
    viewportUpdate.current = update;
    update(); scroll.addEventListener('scroll', onScroll, { passive: true }); document.addEventListener('selectionchange', update);
    const observer = new ResizeObserver(update); observer.observe(scroll); observer.observe(root.current);
    return () => { viewportUpdate.current = null; cancelAnimationFrame(frame); observer.disconnect(); scroll.removeEventListener('scroll', onScroll); document.removeEventListener('selectionchange', update); };
  }, [scrollRef, items.length, stickToBottom, deferOffscreen, viewportRevision]);
  useLayoutEffect(() => { if (deferOffscreen) viewportUpdate.current?.(); }, [deferOffscreen, revision]);
  let start = offsets.findIndex((top, index) => top + (sizes.current.get(keys[index]) || estimate) >= viewport.top - overscan);
  if (start < 0) start = Math.max(0, items.length - 1);
  let end = start;
  while (end < items.length && offsets[end] < viewport.top + viewport.height + overscan) end++;
  const pinned = pinnedKey === null ? -1 : keys.indexOf(pinnedKey);
  if (pinned >= 0) { start = Math.min(start, pinned); end = Math.max(end, pinned + 1); }
  const content = <div ref={root} data-virtual-list style={{ overflowAnchor: 'none' }}>
    <div aria-hidden="true" style={{ height: offsets[start] || 0 }} />
    {items.slice(start, end).map((item, index) => <MeasuredRow key={keys[start + index]} rowKey={keys[start + index]} measure={measure} deferOffscreen={deferOffscreen} estimate={estimate}>{render(item, start + index)}</MeasuredRow>)}
    <div aria-hidden="true" style={{ height: Math.max(0, total - (offsets[end] ?? total)) }} />
  </div>;
  return scrollRef ? content : <div ref={ownScroll} style={{ maxHeight: height, overflowY: 'auto' }}>{content}</div>;
}
