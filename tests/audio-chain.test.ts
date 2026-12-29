import { describe, expect, it } from 'vitest';
import { createAudioChain } from '../src/renderer/src/state/audio-chain';
import {
  FakeAudioContext,
  FakeBiquadFilterNode,
  FakeDynamicsCompressorNode,
  FakeGainNode
} from './fake-web-audio';

function setup() {
  const ctx = new FakeAudioContext();
  const chain = createAudioChain(ctx as unknown as AudioContext);
  return { ctx, chain };
}

describe('createAudioChain', () => {
  it('connects the input gain straight to master -> destination with the default preset', () => {
    const { ctx, chain } = setup();
    const input = chain.input as unknown as FakeGainNode;
    const master = ctx.gains[1]!;
    expect(input).toBe(ctx.gains[0]);
    expect(input.connections).toEqual([master]);
    expect(master.connections).toEqual([ctx.destination]);
    expect(ctx.biquads).toHaveLength(0);
    expect(ctx.compressors).toHaveLength(0);
    expect(master.gain.value).toBe(0.8);
  });

  it('builds EQ filters in the exact bus -> bands -> master order for a preset', () => {
    const { ctx, chain } = setup();
    const input = chain.input as unknown as FakeGainNode;
    const master = ctx.gains[1]!;
    chain.setAudioChain('rock', false);
    expect(ctx.biquads).toHaveLength(3);
    const [low, mid, high] = ctx.biquads as FakeBiquadFilterNode[];
    expect(low).toMatchObject({ type: 'lowshelf' });
    expect(low.frequency.value).toBe(120);
    expect(low.gain.value).toBe(3);
    expect(mid).toMatchObject({ type: 'peaking' });
    expect(mid.frequency.value).toBe(1200);
    expect(mid.gain.value).toBe(-1.5);
    expect(mid.Q.value).toBe(1);
    expect(high).toMatchObject({ type: 'highshelf' });
    expect(high.frequency.value).toBe(3800);
    expect(high.gain.value).toBe(4);
    expect(input.connections).toEqual([low]);
    expect(low.connections).toEqual([mid]);
    expect(mid.connections).toEqual([high]);
    expect(high.connections).toEqual([master]);
    expect(master.connections).toEqual([ctx.destination]);
  });

  it('inserts the normalize compressor after EQ bands with the exact thresholds', () => {
    const { ctx, chain } = setup();
    chain.setAudioChain('bass', true);
    expect(ctx.biquads).toHaveLength(2);
    expect(ctx.compressors).toHaveLength(1);
    const master = ctx.gains[1]!;
    const compressor = ctx.compressors[0] as FakeDynamicsCompressorNode;
    expect(compressor.threshold.value).toBe(-18);
    expect(compressor.knee.value).toBe(12);
    expect(compressor.ratio.value).toBe(4);
    expect(compressor.attack.value).toBe(0.01);
    expect(compressor.release.value).toBe(0.25);
    const lastBand = ctx.biquads[ctx.biquads.length - 1]!;
    expect(lastBand.connections).toEqual([compressor]);
    expect(compressor.connections).toEqual([master]);
  });

  it('applies volume and mute to the master gain at the current time', () => {
    const { ctx, chain } = setup();
    const master = ctx.gains[1]!;
    ctx.currentTime = 2.5;
    chain.setVolume(0.42, false);
    expect(master.gain.value).toBe(0.42);
    expect(master.gain.events[master.gain.events.length - 1]).toEqual({ value: 0.42, time: 2.5 });
    chain.setVolume(0.42, true);
    expect(master.gain.value).toBe(0);
    chain.setVolume(5, false);
    expect(master.gain.value).toBe(1);
    chain.setVolume(-1, false);
    expect(master.gain.value).toBe(0);
    chain.setVolume(Number.NaN, false);
    expect(master.gain.value).toBe(0.8);
  });

  it('rebuilds the chain only when preset or normalize changes, disconnecting old nodes', () => {
    const { ctx, chain } = setup();
    const input = chain.input as unknown as FakeGainNode;
    const master = ctx.gains[1]!;
    chain.setAudioChain('flat', false);
    expect(ctx.biquads).toHaveLength(0);

    chain.setAudioChain('pop', false);
    expect(ctx.biquads).toHaveLength(3);
    const oldFilters = [...ctx.biquads];
    const inputDisconnects = input.disconnectCalls;
    chain.setAudioChain('pop', false);
    expect(ctx.biquads).toHaveLength(3);
    expect(input.disconnectCalls).toBe(inputDisconnects);

    chain.setAudioChain('vocal', false);
    expect(ctx.biquads).toHaveLength(6);
    for (const filter of oldFilters) {
      expect(filter.disconnectCalls).toBe(1);
    }
    expect(input.disconnectCalls).toBe(inputDisconnects + 1);
    const newFilters = ctx.biquads.slice(3);
    expect(input.connections).toEqual([newFilters[0]]);
    expect(newFilters[newFilters.length - 1]!.connections).toEqual([master]);

    chain.setAudioChain('flat', false);
    expect(input.connections).toEqual([master]);
    expect(master.connections).toEqual([ctx.destination]);
  });

  it('disconnects everything on dispose and ignores later calls', () => {
    const { ctx, chain } = setup();
    const input = chain.input as unknown as FakeGainNode;
    const master = ctx.gains[1]!;
    chain.setAudioChain('electronic', true);
    const filter = ctx.biquads[0]!;
    const compressor = ctx.compressors[0]!;
    chain.dispose();
    expect(input.connections).toEqual([]);
    expect(filter.connections).toEqual([]);
    expect(compressor.connections).toEqual([]);
    expect(master.connections).toEqual([]);
    expect(() => chain.setVolume(0.1, false)).not.toThrow();
    expect(() => chain.setAudioChain('rock', false)).not.toThrow();
    expect(ctx.biquads).toHaveLength(3);
  });

  it('bypasses the stereo normalize compressor for multichannel sources while keeping EQ', () => {
    const { ctx, chain } = setup();
    const input = chain.input as unknown as FakeGainNode;
    const master = ctx.gains[1]!;
    chain.setSourceChannels(6);
    chain.setAudioChain('rock', true);
    expect(ctx.biquads).toHaveLength(3);
    expect(ctx.compressors).toHaveLength(0);
    expect(input.connections).toEqual([ctx.biquads[0]]);
    expect(ctx.biquads[2]!.connections).toEqual([master]);

    chain.setSourceChannels(2);
    expect(ctx.compressors).toHaveLength(1);
    const compressor = ctx.compressors[0]!;
    expect(ctx.biquads[ctx.biquads.length - 1]!.connections).toEqual([compressor]);
    expect(compressor.connections).toEqual([master]);

    chain.setSourceChannels(6);
    expect(ctx.compressors).toHaveLength(1);
    expect(compressor.disconnectCalls).toBe(1);
    expect(compressor.connections).toEqual([]);
    expect(ctx.biquads[ctx.biquads.length - 1]!.connections).toEqual([master]);
    expect(input.connections).toEqual([ctx.biquads[ctx.biquads.length - 3]!]);
  });
});
