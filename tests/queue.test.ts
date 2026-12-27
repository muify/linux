import { describe, expect, it } from 'vitest';
import {
  appendToQueue,
  clearUpcoming,
  computeNext,
  computePrevious,
  createQueue,
  insertPlayNext,
  moveUpcoming,
  moveUpcomingBy,
  pruneQueue,
  removeUpcoming,
  removeUpcomingAt,
  upcomingEntries,
  withShuffle
} from '../src/shared/queue';
import type { QueueSnapshot } from '../src/shared/types';

function uidFactory() {
  let n = 0;
  return () => `u${(n += 1)}`;
}

function ids(snapshot: QueueSnapshot): string[] {
  return snapshot.queue.map((entry) => entry.trackId);
}

function seededRng(seed = 1) {
  let value = seed;
  return () => {
    value = (value * 1664525 + 1013904223) % 4294967296;
    return value / 4294967296;
  };
}

describe('createQueue', () => {
  it('creates an unshuffled queue at the requested start index', () => {
    const q = createQueue(['a', 'b', 'c', 'd'], 2, { makeUid: uidFactory() });
    expect(ids(q)).toEqual(['a', 'b', 'c', 'd']);
    expect(q.currentIndex).toBe(2);
    expect(q.shuffle).toBe(false);
    expect(q.repeat).toBe('off');
  });

  it('clamps out-of-range start indexes and handles empty input', () => {
    expect(createQueue(['a', 'b'], 99, { makeUid: uidFactory() }).currentIndex).toBe(1);
    expect(createQueue(['a', 'b'], -5, { makeUid: uidFactory() }).currentIndex).toBe(0);
    const empty = createQueue([], 0, { makeUid: uidFactory() });
    expect(empty.queue).toEqual([]);
    expect(empty.currentIndex).toBe(-1);
  });

  it('keeps the chosen track first when shuffling and randomizes the rest', () => {
    const q = createQueue(['a', 'b', 'c', 'd', 'e'], 3, {
      shuffle: true,
      makeUid: uidFactory(),
      rng: seededRng(7)
    });
    expect(q.currentIndex).toBe(0);
    expect(q.queue[0].trackId).toBe('d');
    expect(q.shuffle).toBe(true);
    expect(ids(q).slice().sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(ids(q).slice(1)).not.toEqual(['a', 'b', 'c', 'e']);
  });

  it('assigns unique uids to duplicate tracks', () => {
    const q = createQueue(['a', 'a', 'b'], 0, { makeUid: uidFactory() });
    expect(new Set(q.queue.map((entry) => entry.uid)).size).toBe(3);
  });
});

describe('computeNext / computePrevious', () => {
  const base: QueueSnapshot = {
    queue: [
      { uid: '1', trackId: 'a' },
      { uid: '2', trackId: 'b' },
      { uid: '3', trackId: 'c' }
    ],
    currentIndex: 1,
    shuffle: false,
    repeat: 'off'
  };

  it('advances to the next entry', () => {
    expect(computeNext(base, { automatic: true })).toBe(2);
  });

  it('stops at the end with repeat off', () => {
    const atEnd = { ...base, currentIndex: 2 };
    expect(computeNext(atEnd, { automatic: true })).toBeNull();
    expect(computeNext(atEnd, { automatic: false })).toBeNull();
  });

  it('wraps to the start with repeat all', () => {
    const atEnd = { ...base, currentIndex: 2, repeat: 'all' as const };
    expect(computeNext(atEnd, { automatic: true })).toBe(0);
    expect(computeNext(atEnd, { automatic: false })).toBe(0);
  });

  it('repeats the current entry only for automatic advance with repeat one', () => {
    const one = { ...base, repeat: 'one' as const };
    expect(computeNext(one, { automatic: true })).toBe(1);
    expect(computeNext(one, { automatic: false })).toBe(2);
  });

  it('handles empty queues safely', () => {
    const empty: QueueSnapshot = { queue: [], currentIndex: -1, shuffle: false, repeat: 'off' };
    expect(computeNext(empty, { automatic: true })).toBeNull();
    expect(computePrevious(empty)).toBe(-1);
  });

  it('goes back, wraps with repeat all, and restarts at the first track otherwise', () => {
    expect(computePrevious(base)).toBe(0);
    const atStart = { ...base, currentIndex: 0 };
    expect(computePrevious(atStart)).toBe(0);
    expect(computePrevious({ ...atStart, repeat: 'all' })).toBe(2);
  });
});

describe('shuffle + queue editing', () => {
  it('shuffles only upcoming entries when shuffle is toggled on', () => {
    const q = createQueue(['a', 'b', 'c', 'd', 'e', 'f'], 2, { makeUid: uidFactory() });
    const shuffled = withShuffle(q, true, seededRng(11));
    expect(shuffled.shuffle).toBe(true);
    expect(shuffled.currentIndex).toBe(2);
    expect(ids(shuffled).slice(0, 3)).toEqual(['a', 'b', 'c']);
    expect(ids(shuffled).slice(3).sort()).toEqual(['d', 'e', 'f']);
    expect(withShuffle(shuffled, false)).toMatchObject({ shuffle: false });
  });

  it('appends to the queue and starts playback when the queue was empty', () => {
    const empty: QueueSnapshot = { queue: [], currentIndex: -1, shuffle: false, repeat: 'off' };
    const q = appendToQueue(empty, ['a', 'b'], uidFactory());
    expect(ids(q)).toEqual(['a', 'b']);
    expect(q.currentIndex).toBe(0);
    const more = appendToQueue(q, ['c'], uidFactory());
    expect(ids(more)).toEqual(['a', 'b', 'c']);
    expect(more.currentIndex).toBe(0);
  });

  it('inserts play-next tracks directly after the current entry, preserving order', () => {
    const q = createQueue(['a', 'b', 'c'], 0, { makeUid: uidFactory() });
    const next = insertPlayNext(q, ['x', 'y'], uidFactory());
    expect(ids(next)).toEqual(['a', 'x', 'y', 'b', 'c']);
    expect(next.currentIndex).toBe(0);
  });

  it('play-next on an empty queue starts a new queue', () => {
    const empty: QueueSnapshot = { queue: [], currentIndex: -1, shuffle: false, repeat: 'off' };
    const next = insertPlayNext(empty, ['x'], uidFactory());
    expect(ids(next)).toEqual(['x']);
    expect(next.currentIndex).toBe(0);
  });

  it('removes upcoming entries but never the current or past entries', () => {
    const q = createQueue(['a', 'b', 'c', 'd'], 1, { makeUid: uidFactory() });
    const currentUid = q.queue[1].uid;
    const pastUid = q.queue[0].uid;
    expect(removeUpcoming(q, currentUid)).toBe(q);
    expect(removeUpcoming(q, pastUid)).toBe(q);
    const removed = removeUpcoming(q, q.queue[2].uid);
    expect(ids(removed)).toEqual(['a', 'b', 'd']);
    expect(removed.currentIndex).toBe(1);
    expect(removeUpcomingAt(q, 0)).toBe(q);
  });

  it('moves upcoming entries up and down without touching history', () => {
    const q = createQueue(['a', 'b', 'c', 'd', 'e'], 1, { makeUid: uidFactory() });
    const moved = moveUpcoming(q, 3, 2);
    expect(ids(moved)).toEqual(['a', 'b', 'd', 'c', 'e']);
    expect(moved.currentIndex).toBe(1);
    expect(ids(moveUpcomingBy(moved, moved.queue[4].uid, -1))).toEqual(['a', 'b', 'd', 'e', 'c']);
    expect(moveUpcoming(q, 0, 3)).toBe(q);
    expect(moveUpcoming(q, 2, 1)).toBe(q);
    expect(moveUpcoming(q, 2, 99)).toBe(q);
    expect(moveUpcoming(q, 2, 2)).toBe(q);
  });

  it('clears everything after the current entry', () => {
    const q = createQueue(['a', 'b', 'c'], 1, { makeUid: uidFactory() });
    const cleared = clearUpcoming(q);
    expect(ids(cleared)).toEqual(['a', 'b']);
    expect(cleared.currentIndex).toBe(1);
  });

  it('lists upcoming entries', () => {
    const q = createQueue(['a', 'b', 'c', 'd'], 1, { makeUid: uidFactory() });
    expect(upcomingEntries(q).map((entry) => entry.trackId)).toEqual(['c', 'd']);
  });
});

describe('pruneQueue', () => {
  it('removes missing upcoming tracks and keeps the current position correct', () => {
    const q = createQueue(['a', 'b', 'c', 'd'], 1, { makeUid: uidFactory() });
    const pruned = pruneQueue(q, new Set(['a', 'b', 'd']));
    expect(ids(pruned)).toEqual(['a', 'b', 'd']);
    expect(pruned.currentIndex).toBe(1);
  });

  it('adjusts the current index when earlier entries disappear', () => {
    const q = createQueue(['a', 'b', 'c', 'd'], 2, { makeUid: uidFactory() });
    const pruned = pruneQueue(q, new Set(['b', 'c', 'd']));
    expect(ids(pruned)).toEqual(['b', 'c', 'd']);
    expect(pruned.queue[pruned.currentIndex].trackId).toBe('c');
  });

  it('clears the queue when the current track disappears', () => {
    const q = createQueue(['a', 'b', 'c'], 1, { makeUid: uidFactory() });
    const pruned = pruneQueue(q, new Set(['a', 'c']));
    expect(pruned.queue).toEqual([]);
    expect(pruned.currentIndex).toBe(-1);
  });

  it('returns the same snapshot when nothing is missing', () => {
    const q = createQueue(['a', 'b'], 0, { makeUid: uidFactory() });
    expect(pruneQueue(q, new Set(['a', 'b']))).toBe(q);
  });
});
