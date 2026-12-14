import { describe, expect, it } from 'vitest';
import { PRIORITY, priorityStep } from './priority.mjs';

const MB = 1e6;
const base = { mode: 'hft', deskOn: true, free: 2000 * MB, farmOn: false, yielded: false, wanted: true, since: 0 };

describe('who gets the computer: the HFT desk or the edge finder', () => {
  it('HFT first: the edge finder pauses when memory runs short, and only then', () => {
    expect(priorityStep({ ...base, farmOn: true, free: 800 * MB })).toBe('yield');
    expect(priorityStep({ ...base, farmOn: true, free: 1200 * MB })).toBe(null);
    expect(priorityStep({ ...base, farmOn: false, free: 100 * MB })).toBe(null);
  });

  it('HFT first: it comes back only with plenty of room, after half an hour, and only if you still want it', () => {
    const paused = { ...base, yielded: true };
    expect(priorityStep({ ...paused, free: 1700 * MB, since: PRIORITY.minPauseMs })).toBe('resume');
    expect(priorityStep({ ...paused, free: 1700 * MB, since: PRIORITY.minPauseMs - 1 })).toBe(null);
    expect(priorityStep({ ...paused, free: 1400 * MB, since: 2 * PRIORITY.minPauseMs })).toBe(null);
    expect(priorityStep({ ...paused, wanted: false, free: 3000 * MB, since: 2 * PRIORITY.minPauseMs })).toBe(null);
    // stopped by you (not paused for the desk): never started by this
    expect(priorityStep({ ...base, free: 3000 * MB, since: 2 * PRIORITY.minPauseMs })).toBe(null);
  });

  it('HFT only: the edge finder stays off while the desk runs, whatever the memory', () => {
    expect(priorityStep({ ...base, mode: 'hftOnly', farmOn: true, free: 8000 * MB })).toBe('yield');
    expect(priorityStep({ ...base, mode: 'hftOnly', yielded: true, free: 8000 * MB, since: 1e9 })).toBe(null);
  });

  it('share, or the desk off: nothing pauses, and a paused edge finder comes back', () => {
    expect(priorityStep({ ...base, mode: 'share', farmOn: true, free: 100 * MB })).toBe(null);
    expect(priorityStep({ ...base, mode: 'share', yielded: true })).toBe('resume');
    expect(priorityStep({ ...base, deskOn: false, farmOn: true, free: 100 * MB })).toBe(null);
    expect(priorityStep({ ...base, mode: 'hftOnly', deskOn: false, yielded: true })).toBe('resume');
    expect(priorityStep({ ...base, mode: 'share', yielded: true, wanted: false })).toBe(null);
  });

  it('share smartly (the default): the farm waits only while memory is short, desk on or off', () => {
    const smart = { ...base, mode: 'smart' };
    expect(priorityStep({ ...smart, farmOn: true, free: 900 * MB })).toBe('yield');
    expect(priorityStep({ ...smart, farmOn: true, free: 3000 * MB })).toBe(null);
    expect(priorityStep({ ...smart, deskOn: false, farmOn: true, free: 900 * MB })).toBe('yield');
    expect(priorityStep({ ...smart, yielded: true, free: 1600 * MB, since: PRIORITY.smartMinPauseMs })).toBe('resume');
    expect(priorityStep({ ...smart, yielded: true, free: 1300 * MB, since: PRIORITY.smartMinPauseMs })).toBe(null);
    expect(priorityStep({ ...smart, yielded: true, free: 1600 * MB, since: 1000 })).toBe(null);
  });

  it('an unknown setting counts as the default, share smartly', () => {
    expect(priorityStep({ ...base, mode: 'nonsense', farmOn: true, free: 8000 * MB })).toBe(null);
    expect(priorityStep({ ...base, mode: 'nonsense', farmOn: true, free: 800 * MB })).toBe('yield');
  });
});
