import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { fetchHealth } from './health';
import { readTheme, resolveTheme, useTheme } from './theme';

let dark = false;
let mediaListeners: Set<() => void>;
beforeEach(() => {
  dark = false;
  mediaListeners = new Set();
  localStorage.clear();
  vi.stubGlobal('matchMedia', () => ({
    matches: dark,
    addEventListener: (_: string, callback: () => void) =>
      mediaListeners.add(callback),
    removeEventListener: (_: string, callback: () => void) =>
      mediaListeners.delete(callback),
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function renderApp() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
}
function response(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status });
}

describe('health display', () => {
  it('shows loading before the response arrives', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {})),
    );
    renderApp();
    expect(screen.getAllByText('检查中')).toHaveLength(2);
  });
  it('shows live healthy and readiness unhealthy from real response contracts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        Promise.resolve(
          url.endsWith('live')
            ? response(200, { status: 'ok' })
            : response(503, {
                status: 'error',
                code: 'DEPENDENCY_UNAVAILABLE',
              }),
        ),
      ),
    );
    renderApp();
    expect(await screen.findByText('健康')).toBeTruthy();
    expect(await screen.findByText('不健康')).toBeTruthy();
    expect(screen.getByText('请检查开发 PostgreSQL 是否可用。')).toBeTruthy();
  });
  it('shows unknown on network failure and manual refresh recovers', async () => {
    const fetch = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetch);
    renderApp();
    await waitFor(() => expect(screen.getAllByText('未知')).toHaveLength(2));
    fetch.mockImplementation(() =>
      Promise.resolve(response(200, { status: 'ok' })),
    );
    fireEvent.click(
      within(screen.getByRole('region', { name: '数据库就绪' })).getByRole(
        'button',
        { name: '重新检查' },
      ),
    );
    await waitFor(() =>
      expect(
        within(screen.getByRole('region', { name: '数据库就绪' })).getByText(
          '健康',
        ),
      ).toBeTruthy(),
    );
  });
  it('does not interpret invalid or unexpected responses as healthy', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(response(200, { other: 'ok' }))
        .mockResolvedValueOnce(response(500, { status: 'ok' }))
        .mockResolvedValueOnce(
          response(503, { status: 'error', code: 'OTHER' }),
        ),
    );
    expect(await fetchHealth('ready')).toBe('unknown');
    expect(await fetchHealth('ready')).toBe('unknown');
    expect(await fetchHealth('ready')).toBe('unknown');
  });
});
describe('theme preference', () => {
  it('defaults to system for absent and invalid saved values', () => {
    expect(readTheme()).toBe('system');
    localStorage.setItem('deploydock.theme', 'invalid');
    expect(readTheme()).toBe('system');
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
  });
  it('follows system changes and persists explicit modes across remounts', () => {
    const hook = renderHook(useTheme);
    act(() => {
      dark = true;
      mediaListeners.forEach((listener) => listener());
    });
    expect(hook.result.current.resolved).toBe('dark');
    act(() => hook.result.current.setMode('light'));
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(localStorage.getItem('deploydock.theme')).toBe('light');
    act(() => {
      dark = false;
      mediaListeners.forEach((listener) => listener());
    });
    expect(hook.result.current.resolved).toBe('light');
    hook.unmount();
    expect(renderHook(useTheme).result.current.mode).toBe('light');
  });
  it('keeps an in-session preference if storage is unavailable', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('unavailable');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('unavailable');
    });
    const hook = renderHook(useTheme);
    expect(hook.result.current.mode).toBe('system');
    act(() => hook.result.current.setMode('dark'));
    expect(hook.result.current.resolved).toBe('dark');
  });
});
