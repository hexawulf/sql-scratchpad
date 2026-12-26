import { describe, expect, it } from 'vitest';
import { AnswerMemory } from './answer-memory.js';

describe('AnswerMemory', () => {
  it('one answer, one visitor and the server each have a limit', () => {
    const memory = new AnswerMemory(100);
    const [a1, a2, a3] = [memory.open('a'), memory.open('a'), memory.open('a')];
    expect([a1.take(100), a1.take(1)]).toEqual([true, false]);
    expect(memory.isFull('a')).toBe(false);
    expect([a2.take(60), a3.take(41), a3.take(40)]).toEqual([true, false, true]);
    expect([memory.isFull('a'), memory.isFull('b'), memory.isFull(undefined)]).toEqual([
      true,
      false,
      false,
    ]);
    const unlimited = memory.open();
    expect([memory.open('b').take(90), unlimited.take(11), unlimited.take(10)]).toEqual([
      true,
      false,
      true,
    ]);
  });

  it('many short values fill the memory of a visitor, but not the limit of one answer', () => {
    const memory = new AnswerMemory(1000);
    const answer = memory.open('a');
    expect([answer.take(100, 80), answer.take(10, 1), answer.take(1, 0)]).toEqual([
      false,
      true,
      true,
    ]);
    expect([answer.take(100, 70), answer.take(900)]).toEqual([true, false]);
    answer.close();
    expect(memory.open('a').take(900)).toBe(true);
  });

  it('gives the memory back once, and an answer without a reader gets no more', () => {
    const memory = new AnswerMemory(100);
    const left = memory.open('a');
    expect(left.take(100)).toBe(true);
    left.close();
    left.close();
    expect(left.take(1)).toBe(false);
    const next = [memory.open('a'), memory.open('a'), memory.open('a')];
    expect(next.map((answer) => answer.take(100))).toEqual([true, true, false]);
  });
});
