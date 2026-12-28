import { CloudClientError } from './cloud-client';
import type { CloudTrackStatus } from './cloud-client';

/**
 * Foreground-only adaptive poller for pending cloud track statuses.
 *
 * Delays are measured after the previous check: [15s, 30s, 60s, 120s, 300s],
 * then 300s repeats while the app is foregrounded and work is pending.
 * Backgrounding, an empty pending set or a 401 stops all timers and network
 * activity until the next `update()`. At most one tick ever runs at a time.
 */

export const CLOUD_POLL_DELAYS_MS = [15_000, 30_000, 60_000, 120_000, 300_000] as const;
export const CLOUD_POLL_REPEAT_DELAY_MS = 300_000;
export const CLOUD_POLL_CHUNK_SIZE = 100;

export interface CloudPollerDeps {
  fetchStatuses: (ids: string[]) => Promise<CloudTrackStatus[]>;
  applyStatuses: (statuses: CloudTrackStatus[]) => Promise<{ availableCloudIds: string[]; terminalCloudIds: string[] }>;
  autoDownload: (availableCloudIds: string[]) => Promise<void>;
  pendingStatusIds: () => string[];
  isForeground: () => boolean;
  /** Called when the cloud API rejects the token (401); polling stops afterwards. */
  onUnauthorized?: (message: string) => void | Promise<void>;
  /** Called after a poll tick completes without error (e.g. to clear a stale auth error). */
  onPollSuccess?: () => void | Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
}

export interface CloudPollerUpdateOptions {
  immediate?: boolean;
  resetSchedule?: boolean;
}

export class CloudPoller {
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (id: unknown) => void;
  private timerId: unknown = null;
  private timerToken = 0;
  private hasTimer = false;
  private running = false;
  private ticking = false;
  private step = 0;
  private resetPending = false;

  constructor(private readonly deps: CloudPollerDeps) {
    if (deps.setTimer) {
      this.setTimer = deps.setTimer;
      this.clearTimer = deps.clearTimer ?? (() => undefined);
    } else {
      this.setTimer = (fn, ms) => {
        const handle = setTimeout(fn, ms);
        (handle as unknown as { unref?: () => void }).unref?.();
        return handle;
      };
      this.clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
    }
  }

  update(opts: CloudPollerUpdateOptions = {}): void {
    const immediate = opts.immediate === true;
    const resetSchedule = opts.resetSchedule === true;
    if (!this.deps.isForeground() || this.deps.pendingStatusIds().length === 0) {
      this.stop();
      return;
    }
    if (this.ticking) {
      // A check is already in flight: never overlap. Coalesce a schedule reset for
      // when it finishes; an immediate request is satisfied by the in-flight check.
      this.running = true;
      if (resetSchedule) this.resetPending = true;
      return;
    }
    if (!this.running || resetSchedule) {
      this.clearScheduledTimer();
      this.running = true;
      this.step = 0;
      this.resetPending = false;
      if (immediate) this.startTick();
      else this.scheduleNext();
      return;
    }
    if (immediate) {
      this.clearScheduledTimer();
      this.startTick();
    } else if (!this.hasTimer) {
      this.scheduleNext();
    }
  }

  stop(): void {
    this.running = false;
    this.step = 0;
    this.resetPending = false;
    this.clearScheduledTimer();
  }

  isRunning(): boolean {
    return this.running;
  }

  private clearScheduledTimer(): void {
    this.timerToken += 1;
    if (!this.hasTimer) {
      this.timerId = null;
      return;
    }
    this.hasTimer = false;
    const id = this.timerId;
    this.timerId = null;
    if (id !== null && id !== undefined) this.clearTimer(id);
  }

  private scheduleNext(): void {
    if (!this.running || this.ticking) return;
    const delay =
      this.step < CLOUD_POLL_DELAYS_MS.length ? CLOUD_POLL_DELAYS_MS[this.step] : CLOUD_POLL_REPEAT_DELAY_MS;
    if (this.step < CLOUD_POLL_DELAYS_MS.length) this.step += 1;
    const token = ++this.timerToken;
    this.hasTimer = true;
    const id = this.setTimer(() => {
      this.onTimer(token);
    }, delay);
    if (token === this.timerToken) this.timerId = id;
  }

  private onTimer(token: number): void {
    if (token !== this.timerToken) return;
    this.hasTimer = false;
    this.timerId = null;
    if (!this.running || this.ticking) return;
    if (!this.deps.isForeground() || this.deps.pendingStatusIds().length === 0) {
      this.stop();
      return;
    }
    this.startTick();
  }

  private startTick(): void {
    if (this.ticking) return;
    this.ticking = true;
    void this.runTick();
  }

  private async runTick(): Promise<void> {
    let unauthorized = false;
    let succeeded = false;
    try {
      const ids = this.deps.pendingStatusIds();
      for (let offset = 0; offset < ids.length; offset += CLOUD_POLL_CHUNK_SIZE) {
        if (!this.running) break;
        const chunk = ids.slice(offset, offset + CLOUD_POLL_CHUNK_SIZE);
        const statuses = await this.deps.fetchStatuses(chunk);
        // Stop()/backgrounding may have happened while the request was in flight.
        if (!this.running) break;
        succeeded = true;
        const applied = await this.deps.applyStatuses(statuses);
        if (!this.running) break;
        if (applied.availableCloudIds.length > 0) {
          await this.deps.autoDownload(applied.availableCloudIds);
        }
      }
    } catch (error) {
      if (error instanceof CloudClientError && error.status === 401) {
        unauthorized = true;
        this.deps.log?.('cloud status polling stopped: cloud API token was rejected');
        try {
          await this.deps.onUnauthorized?.(error.message);
        } catch {
          // Error reporting must never throw out of the poller.
        }
      } else {
        this.deps.log?.(`cloud status poll failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (unauthorized) {
      this.ticking = false;
      this.stop();
      return;
    }
    if (!this.running) {
      this.ticking = false;
      return;
    }
    if (succeeded) {
      try {
        await this.deps.onPollSuccess?.();
      } catch {
        // Success reporting must never throw out of the poller.
      }
      if (!this.running) {
        this.ticking = false;
        return;
      }
    }
    this.ticking = false;
    if (this.resetPending) {
      this.step = 0;
      this.resetPending = false;
    }
    if (!this.deps.isForeground() || this.deps.pendingStatusIds().length === 0) {
      this.stop();
      return;
    }
    this.scheduleNext();
  }
}
