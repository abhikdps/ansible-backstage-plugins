import { useCallback, useEffect, useRef, useState } from 'react';

const REFRESH_INTERVAL_MS = 15_000;

/** Refresh owner-provided settings while visible, preserving the last view on a transient error. */
export function useLiveSettingsValue<T>(
  read: (signal: AbortSignal) => Promise<T>,
  enabled = true,
) {
  const [view, setView] = useState<{ value?: T; error?: Error }>({});
  const refresh = useRef<() => void>();
  const retry = useCallback(() => refresh.current?.(), []);

  useEffect(() => {
    setView({});
    if (!enabled) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    let pending = false;

    async function update() {
      if (signal.aborted || pending || document.visibilityState === 'hidden')
        return;
      pending = true;
      try {
        const value = await read(signal);
        if (!signal.aborted) setView({ value });
      } catch (error) {
        if (!signal.aborted)
          setView(previous => ({
            ...previous,
            error:
              error instanceof Error
                ? error
                : new Error('Settings unavailable'),
          }));
      } finally {
        pending = false;
      }
    }

    const refreshView = () => {
      void update();
    };
    refresh.current = refreshView;
    refreshView();
    const timer = window.setInterval(refreshView, REFRESH_INTERVAL_MS);
    window.addEventListener('focus', refreshView);
    document.addEventListener('visibilitychange', refreshView);
    return () => {
      controller.abort();
      refresh.current = undefined;
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshView);
      document.removeEventListener('visibilitychange', refreshView);
    };
  }, [enabled, read]);

  return {
    value: enabled ? view.value : undefined,
    error: enabled ? view.error : undefined,
    loading: enabled && view.value === undefined && view.error === undefined,
    retry,
  };
}
