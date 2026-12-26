export interface Answer {
  /** False if there is no room for so many more bytes, in so many values. */
  take(bytes: number, values?: number): boolean;
  /** The last refusal was for want of memory. This answer alone would not have been too large. */
  readonly crowded: boolean;
  /** The answer was read, or its reader has left. */
  close(): void;
}

/** What a value takes in memory on top of its text. A short text or a number takes more than it shows. */
const VALUE_BYTES = 24;

/** So much of each answer does not count for the server: large answers must not keep out small ones. */
const FREE_BYTES = 64 * 1024;

/**
 * An answer needs memory from its first row until it was read. One visitor can have two large ones at
 * the same time and the server three, because a dozen would need more memory than the server has.
 */
export class AnswerMemory {
  private readonly held = new Map<string, number>();
  private total = 0;

  constructor(
    private readonly answerCap: number,
    private readonly freeBytes = FREE_BYTES,
  ) {}

  /** Another large answer of this visitor would not fit. */
  isFull(client: string | undefined): boolean {
    return client !== undefined && (this.held.get(client) ?? 0) > 1.5 * this.answerCap;
  }

  open(client?: string): Answer {
    let size = 0;
    let memory = 0;
    let closed = false;
    let crowded = false;
    const counted = (held: number): number => Math.max(0, held - this.freeBytes);
    const add = (bytes: number): void => {
      this.total += counted(memory + bytes) - counted(memory);
      memory += bytes;
      if (client === undefined) return;
      const held = (this.held.get(client) ?? 0) + bytes;
      if (held > 0) this.held.set(client, held);
      else this.held.delete(client);
    };
    return {
      take: (bytes, values = 0) => {
        const needed = bytes + values * VALUE_BYTES;
        const held = client === undefined ? 0 : (this.held.get(client) ?? 0);
        const more = counted(memory + needed) - counted(memory);
        crowded = false;
        if (closed || size + bytes > this.answerCap) return false;
        crowded =
          held + needed > 2 * this.answerCap ||
          (more > 0 && this.total + more > 3 * this.answerCap);
        if (crowded) return false;
        size += bytes;
        add(needed);
        return true;
      },
      get crowded() {
        return crowded;
      },
      close: () => {
        closed = true;
        add(-memory);
      },
    };
  }
}

export const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
