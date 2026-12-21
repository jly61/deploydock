import { useLayoutEffect, useState, useSyncExternalStore } from 'react';

export type ThemeMode = 'light' | 'dark' | 'system';
export function readTheme(): ThemeMode {
  try {
    const value = localStorage.getItem('deploydock.theme');
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system';
  }
}
export function resolveTheme(mode: ThemeMode, systemDark: boolean) {
  return mode === 'system' ? (systemDark ? 'dark' : 'light') : mode;
}
function subscribe(callback: () => void) {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  media.addEventListener('change', callback);
  return () => media.removeEventListener('change', callback);
}
export function useTheme() {
  const [mode, setMode] = useState<ThemeMode>(readTheme);
  const systemDark = useSyncExternalStore(
    subscribe,
    () => window.matchMedia('(prefers-color-scheme: dark)').matches,
  );
  const resolved = resolveTheme(mode, systemDark);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = resolved;
  }, [resolved]);
  return {
    mode,
    resolved,
    setMode: (value: ThemeMode) => {
      setMode(value);
      try {
        localStorage.setItem('deploydock.theme', value);
      } catch {
        /* Session preference still works. */
      }
    },
  };
}
