import { useEffect, useState } from 'react';

export default function useWindowVisible() {
  const [visible, setVisible] = useState(() => (globalThis.cloudCodeDesktop ?? globalThis.cloudCodePet)?.isWindowVisible?.() ?? !document.hidden);
  useEffect(() => {
    let nativeVisible = (globalThis.cloudCodeDesktop ?? globalThis.cloudCodePet)?.isWindowVisible?.() ?? true;
    const update = () => {
      const value = nativeVisible && !document.hidden;
      document.documentElement.dataset.windowHidden = String(!value); setVisible(value);
    };
    const off = (globalThis.cloudCodeDesktop ?? globalThis.cloudCodePet)?.onWindowVisibility?.(value => { nativeVisible = value; update(); });
    update(); document.addEventListener('visibilitychange', update);
    return () => { off?.(); document.removeEventListener('visibilitychange', update); };
  }, []);
  return visible;
}
