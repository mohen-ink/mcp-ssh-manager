import { useEffect, useState } from 'react';
import { Minus, Square, Copy, X } from 'lucide-react';
import { getTauriWindow, hasCustomWindowControls, headerIsTitleBar } from '@/lib/desktop';

const INTERACTIVE = 'button, a, input, select, textarea, label, [role="button"], [role="tab"], [role="tablist"], .no-drag';

/**
 * Immersive window chrome integration for Tauri v2:
 * - Bridges `.drag-region` mouse dragging & double-click maximize to Tauri's native window API
 * - Renders sleek top-right minimize/maximize/close controls on borderless Windows builds
 */
export function WindowControls() {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const win = getTauriWindow();
    if (!win || !headerIsTitleBar) return;

    if (hasCustomWindowControls) {
      document.documentElement.classList.add('tauri-overlay');
      void win.isMaximized().then(setMaximized).catch(() => {});
    }

    const onMouseDown = (event: MouseEvent) => {
      if (event.button !== 0) return;
      const target = event.target as HTMLElement | null;
      if (!target || !target.closest('.drag-region') || target.closest(INTERACTIVE)) return;
      if (event.detail === 2) {
        void win.toggleMaximize().then(() => win.isMaximized().then(setMaximized)).catch(() => {});
      } else {
        void win.startDragging().catch(() => {});
      }
    };

    const onResize = () => {
      if (hasCustomWindowControls) {
        void win.isMaximized().then(setMaximized).catch(() => {});
      }
    };

    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('resize', onResize);
      document.documentElement.classList.remove('tauri-overlay');
    };
  }, []);

  if (!hasCustomWindowControls) return null;
  const win = getTauriWindow();
  if (!win) return null;

  return (
    <div className="no-drag fixed top-0 right-0 z-50 flex h-12 items-stretch">
      <button
        type="button"
        aria-label="Minimize"
        onClick={() => void win.minimize()}
        className="flex w-[46px] items-center justify-center text-muted-foreground transition-colors hover:bg-secondary/80 hover:text-foreground"
      >
        <Minus className="h-3.5 w-3.5" strokeWidth={1.75} />
      </button>
      <button
        type="button"
        aria-label={maximized ? 'Restore' : 'Maximize'}
        onClick={() => void win.toggleMaximize().then(() => win.isMaximized().then(setMaximized))}
        className="flex w-[46px] items-center justify-center text-muted-foreground transition-colors hover:bg-secondary/80 hover:text-foreground"
      >
        {maximized
          ? <Copy className="h-3 w-3 -scale-x-100" strokeWidth={1.75} />
          : <Square className="h-3 w-3" strokeWidth={1.75} />}
      </button>
      <button
        type="button"
        aria-label="Close"
        onClick={() => void win.close()}
        className="flex w-[46px] items-center justify-center text-muted-foreground transition-colors hover:bg-[#e81123] hover:text-white"
      >
        <X className="h-4 w-4" strokeWidth={1.75} />
      </button>
    </div>
  );
}
