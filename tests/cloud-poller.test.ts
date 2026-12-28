import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudClientError } from '../src/main/cloud-client';
import type { CloudTrackStatus } from '../src/main/cloud-client';
import { CloudPoller } from '../src/main/cloud-poller';
import type { CloudPollerDeps } from '../src/main/cloud-poller';

function status(id: string, overrides: Partial<CloudTrackStatus> = {}): CloudTrackStatus {
  return {
    id,
    found: true,
    audioStatus: 'queued',
    audioAvailable: false,
    streamUrl: null,
    audioSha256: null,
    audioSizeBytes: 0,
    audioContentType: null,
    audioDownloadedAt: null,
    updatedAt: 9000000,
    ...overrides
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function createHarness(options: { pending?: string[]; foreground?: boolean } = {}) {
  const state = {
    pending: options.pending ?? ['tr-1'],
    foreground: options.foreground ?? true
  };
  const fetchStatuses = vi.fn(async (ids: string[]): Promise<CloudTrackStatus[]> => ids.map((id) => status(id)));
  const applyStatuses = vi.fn(
    async (_statuses: CloudTrackStatus[]): Promise<{ availableCloudIds: string[]; terminalCloudIds: string[] }> => ({
      availableCloudIds: [],
      terminalCloudIds: []
    })
  );
  const autoDownload = vi.fn(async (_ids: string[]): Promise<void> => undefined);
  const log = vi.fn();
  const deps: CloudPollerDeps = {
    fetchStatuses,
    applyStatuses,
    autoDownload,
    pendingStatusIds: () => [...state.pending],
    isForeground: () => state.foreground,
    log
  };
  const poller = new CloudPoller(deps);
  return { poller, deps, fetchStatuses, applyStatuses, autoDownload, log, state };
}

describe('CloudPoller', () => {
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('polls on the adaptive schedule 15/30/60/120/300s and then repeats 300s while pending', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.poller.update();
    expect(h.poller.isRunning()).toBe(true);
    expect(h.fetchStatuses).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(14_999);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(0);

    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);

    // +30s
    await vi.advanceTimersByTimeAsync(29_999);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(2);

    // +60s
    await vi.advanceTimersByTimeAsync(59_999);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(3);

    // +120s
    await vi.advanceTimersByTimeAsync(119_999);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(4);

    // +300s
    await vi.advanceTimersByTimeAsync(299_999);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(5);

    // repeats +300s
    await vi.advanceTimersByTimeAsync(299_999);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(6);

    expect(vi.getTimerCount()).toBe(1);
    expect(h.fetchStatuses.mock.calls.every((call) => call[0].length === 1 && call[0][0] === 'tr-1')).toBe(true);
  });

  it('runs an immediate check at 0 when requested and then starts the 15s schedule', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.poller.update({ immediate: true });
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(14_999);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(29_999);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(3);
  });

  it('treats update() while active without immediate/reset as a no-op', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.poller.update();
    await vi.advanceTimersByTimeAsync(15_000);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    h.poller.update();
    await vi.advanceTimersByTimeAsync(19_999);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(2);
  });

  it('restarts the delay sequence from 15s when resetSchedule is requested', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.poller.update();
    await vi.advanceTimersByTimeAsync(15_000);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    h.poller.update({ resetSchedule: true });
    await vi.advanceTimersByTimeAsync(14_999);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(29_999);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(3);
  });

  it('stops in the background, leaves no timers, and runs one immediate check on foreground gain', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.poller.update();
    expect(vi.getTimerCount()).toBe(1);

    h.state.foreground = false;
    h.poller.update({ resetSchedule: true });
    expect(h.poller.isRunning()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(600_000);
    await settle();
    expect(h.fetchStatuses).not.toHaveBeenCalled();

    h.state.foreground = true;
    h.poller.update({ immediate: true, resetSchedule: true });
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);
    expect(h.poller.isRunning()).toBe(true);

    // The next check is 15 seconds after the immediate one, not an extra immediate tick.
    await vi.advanceTimersByTimeAsync(14_999);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(2);
  });

  it('stops with no timers when there are no pending status ids', async () => {
    vi.useFakeTimers();
    const empty = createHarness({ pending: [] });
    empty.poller.update({ immediate: true, resetSchedule: true });
    await settle();
    expect(empty.fetchStatuses).not.toHaveBeenCalled();
    expect(empty.poller.isRunning()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    const h = createHarness();
    h.applyStatuses.mockImplementation(async (statuses: CloudTrackStatus[]) => {
      h.state.pending = [];
      return { availableCloudIds: statuses.map((entry) => entry.id), terminalCloudIds: [] };
    });
    h.poller.update();
    await vi.advanceTimersByTimeAsync(15_000);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);
    expect(h.autoDownload).toHaveBeenCalledWith(['tr-1']);
    expect(h.poller.isRunning()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(600_000);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);
  });

  it('stops polling on a 401 until the next update', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.fetchStatuses.mockRejectedValue(new CloudClientError('token rejected', 401, 'unauthorized'));
    h.poller.update();
    await vi.advanceTimersByTimeAsync(15_000);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);
    expect(h.poller.isRunning()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.log).toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(600_000);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);

    h.fetchStatuses.mockImplementation(async (ids: string[]) => ids.map((id) => status(id)));
    h.poller.update({ immediate: true, resetSchedule: true });
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(2);
    expect(h.poller.isRunning()).toBe(true);
  });

  it('reports a 401 to the auth-error callback and reports success on later polls', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const onUnauthorized = vi.fn((_message: string) => undefined);
    const onPollSuccess = vi.fn(() => undefined);
    const poller = new CloudPoller({ ...h.deps, onUnauthorized, onPollSuccess });
    h.fetchStatuses.mockRejectedValue(new CloudClientError('That cloud API token was rejected.', 401, 'unauthorized'));
    poller.update();
    await vi.advanceTimersByTimeAsync(15_000);
    await settle();
    expect(poller.isRunning()).toBe(false);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(onUnauthorized).toHaveBeenCalledWith('That cloud API token was rejected.');
    expect(onPollSuccess).not.toHaveBeenCalled();

    h.fetchStatuses.mockRejectedValue(new Error('temporary outage'));
    poller.update({ immediate: true, resetSchedule: true });
    await settle();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(onPollSuccess).not.toHaveBeenCalled();

    h.fetchStatuses.mockImplementation(async (ids: string[]) => ids.map((id) => status(id)));
    poller.update({ immediate: true, resetSchedule: true });
    await settle();
    expect(onPollSuccess).toHaveBeenCalledTimes(1);
    expect(poller.isRunning()).toBe(true);
    poller.stop();
  });

  it('does not fail the poller when the auth callback throws', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const onUnauthorized = vi.fn(() => {
      throw new Error('callback failure');
    });
    const poller = new CloudPoller({ ...h.deps, onUnauthorized });
    h.fetchStatuses.mockRejectedValue(new CloudClientError('token rejected', 401, 'unauthorized'));
    poller.update({ immediate: true });
    await settle();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(poller.isRunning()).toBe(false);
    expect(h.log).toHaveBeenCalled();
  });

  it('continues on the normal schedule after transient errors without tight retries', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.fetchStatuses.mockRejectedValue(new Error('network down'));
    h.poller.update();
    await vi.advanceTimersByTimeAsync(15_000);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);
    expect(h.poller.isRunning()).toBe(true);

    await vi.advanceTimersByTimeAsync(29_999);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(59_999);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(3);
    expect(h.log).toHaveBeenCalled();
  });

  it('chunks pending ids by 100 and auto-downloads available ids', async () => {
    vi.useFakeTimers();
    const ids = Array.from({ length: 250 }, (_, index) => `tr-${index}`);
    const h = createHarness({ pending: ids });
    const fetchedChunks: string[][] = [];
    h.fetchStatuses.mockImplementation(async (chunk: string[]) => {
      fetchedChunks.push(chunk);
      return chunk.map((id) => status(id, { audioStatus: 'available', audioAvailable: true }));
    });
    h.applyStatuses.mockImplementation(async (statuses: CloudTrackStatus[]) => {
      const available = statuses.map((entry) => entry.id);
      h.state.pending = h.state.pending.filter((id) => !available.includes(id));
      return { availableCloudIds: available, terminalCloudIds: [] };
    });
    h.poller.update({ immediate: true });
    await settle();

    expect(fetchedChunks.map((chunk) => chunk.length)).toEqual([100, 100, 50]);
    expect(fetchedChunks.flat()).toEqual(ids);
    expect(h.applyStatuses).toHaveBeenCalledTimes(3);
    const downloaded = h.autoDownload.mock.calls.flatMap((call) => call[0] as string[]);
    expect(downloaded).toEqual(ids);
    expect(h.poller.isRunning()).toBe(false);
  });

  it('skips autoDownload when no ids became available', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.poller.update({ immediate: true });
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);
    expect(h.applyStatuses).toHaveBeenCalledTimes(1);
    expect(h.autoDownload).not.toHaveBeenCalled();
  });

  it('never overlaps ticks when update/reset is called while a tick is still in flight', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    let resolveFetch: ((statuses: CloudTrackStatus[]) => void) | null = null;
    h.fetchStatuses.mockImplementationOnce(
      () =>
        new Promise<CloudTrackStatus[]>((resolve) => {
          resolveFetch = resolve;
        })
    );
    h.poller.update();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    h.poller.update({ immediate: true });
    h.poller.update({ immediate: true, resetSchedule: true });
    h.poller.update({ resetSchedule: true });
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);
    expect(h.applyStatuses).not.toHaveBeenCalled();

    resolveFetch!([]);
    await settle();
    expect(h.applyStatuses).toHaveBeenCalledTimes(1);
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);

    // resetSchedule requested during the in-flight tick restarts the sequence at 15s.
    await vi.advanceTimersByTimeAsync(14_999);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(2);
  });

  it('schedules nothing after stop(), even if a tick was in flight when stopped', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    let resolveFetch: ((statuses: CloudTrackStatus[]) => void) | null = null;
    h.fetchStatuses.mockImplementationOnce(
      () =>
        new Promise<CloudTrackStatus[]>((resolve) => {
          resolveFetch = resolve;
        })
    );
    h.poller.update();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);

    h.poller.stop();
    expect(h.poller.isRunning()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    resolveFetch!([]);
    await settle();
    expect(h.applyStatuses).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(600_000);
    await settle();
    expect(h.fetchStatuses).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.poller.isRunning()).toBe(false);
  });

  it('stop() clears the scheduled timer and is idempotent', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.poller.update();
    expect(vi.getTimerCount()).toBe(1);
    h.poller.stop();
    expect(vi.getTimerCount()).toBe(0);
    h.poller.stop();
    expect(h.poller.isRunning()).toBe(false);
    await vi.advanceTimersByTimeAsync(600_000);
    await settle();
    expect(h.fetchStatuses).not.toHaveBeenCalled();
  });

  it('uses injectable timers and ignores stale timer callbacks after stop', async () => {
    const entries: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    const setTimer = vi.fn((fn: () => void, ms: number) => {
      const entry = { fn, ms, cleared: false };
      entries.push(entry);
      return entry;
    });
    const clearTimer = vi.fn((id: unknown) => {
      (id as { cleared: boolean }).cleared = true;
    });
    const fetchStatuses = vi.fn(async () => [] as CloudTrackStatus[]);
    const poller = new CloudPoller({
      fetchStatuses,
      applyStatuses: async () => ({ availableCloudIds: [], terminalCloudIds: [] }),
      autoDownload: async () => undefined,
      pendingStatusIds: () => ['tr-1'],
      isForeground: () => true,
      setTimer,
      clearTimer
    });
    poller.update();
    expect(entries).toHaveLength(1);
    expect(entries[0].ms).toBe(15_000);
    poller.stop();
    expect(entries[0].cleared).toBe(true);
    expect(clearTimer).toHaveBeenCalledWith(entries[0]);

    entries[0].fn();
    await settle();
    expect(fetchStatuses).not.toHaveBeenCalled();
  });
});
