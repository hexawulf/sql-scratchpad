import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClientSlots } from './client-slots.js';

const slots = () => new ClientSlots(2, 1000, () => new Error('busy'));

describe('ClientSlots', () => {
  afterEach(() => void vi.useRealTimers());

  it('serves one visitor in order, never more than the limit, and nobody waits for another visitor', async () => {
    const all = slots();
    const [first, second] = [await all.take('a'), await all.take('a')];
    const order: number[] = [];
    const waiting = [3, 4].map((n) => all.take('a').then((release) => (order.push(n), release)));
    (await all.take('b'))();
    for (let i = 0; i < 5; i += 1) (await all.take(undefined))();
    expect(order).toEqual([]);
    first();
    first(); // a second call gives nothing back
    const third = await waiting[0]!;
    expect(order).toEqual([3]);
    second();
    third();
    (await waiting[1]!)();
    expect(order).toEqual([3, 4]);
    expect(all.size).toBe(0);
  });

  it('gives up after the longest wait, and the slot of a visitor who gave up is not lost', async () => {
    vi.useFakeTimers();
    const all = slots();
    const held = [await all.take('a'), await all.take('a')];
    const late = expect(all.take('a')).rejects.toThrow('busy');
    await vi.advanceTimersByTimeAsync(1000);
    await late;
    for (const release of held) release();
    expect(all.size).toBe(0);
    for (const release of [await all.take('a'), await all.take('a')]) release();
  });
});
