// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import {
  mountModelVisibility,
  navigateToPluginSettings,
  SETTINGS_CHANGED_EVENT,
} from './content';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.history.replaceState({}, '', '/');
});

it('navigates to the plugin settings page through a router-compatible history event', () => {
  const listener = vi.fn();
  window.addEventListener('popstate', listener);
  window.history.replaceState({}, '', '/threads/thr_1');
  navigateToPluginSettings('model-visibility');
  expect(location.pathname).toBe('/settings/plugins/model-visibility');
  expect(location.search).toBe('?tab=settings');
  expect(listener).toHaveBeenCalledTimes(1);
  window.removeEventListener('popstate', listener);
});

it('loads catalog once on mount and on settings changes without periodic background polling', async () => {
  vi.useFakeTimers();
  const fetchSpy = vi.fn(async () => ({
    ok: true,
    json: async () => ({
      ok: true,
      result: { providers: [], hidden: {} },
    }),
  }));
  vi.stubGlobal('fetch', fetchSpy);

  const dispose = mountModelVisibility({ pluginId: 'model-visibility' });
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchSpy).toHaveBeenCalledTimes(1);

  // Advance 5 minutes: no periodic polling should fire.
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(fetchSpy).toHaveBeenCalledTimes(1);

  // Explicit settings change reloads once.
  window.dispatchEvent(new Event(SETTINGS_CHANGED_EVENT));
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchSpy).toHaveBeenCalledTimes(2);

  dispose();
});
