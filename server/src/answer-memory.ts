export interface Answer {
  /** False if there is no room for so many more bytes, in so many values. */
  take(bytes: number, values?: number): boolean;
  /** The answer was read, or its reader has left. */
  close(): void;
}

/** What a value takes in memory on top of its text. A short text or a number takes more than it shows. */
const VALUE_BYTES = 24;

/**
 * An answer needs memory from its first row until it was read. One visitor can have two large ones at
 * the same time and the server three, because a dozen would need more memory than the server has.
 */
export class AnswerMemory {
  private readonly held = new Map<string, number>();
  private total = 0;

  constructor(private readonly answerCap: number) {}

  /** Another large answer of this visitor would not fit. */
  isFull(client: string | undefined): boolean {
    return client !== undefined && (this.held.get(client) ?? 0) > 1.5 * this.answerCap;
  }

  open(client?: string): Answer {
    let size = 0;
    let memory = 0;
    let closed = false;
    const add = (bytes: number): void => {
      memory += bytes;
      this.total += bytes;
      if (client === undefined) return;
      const held = (this.held.get(client) ?? 0) + bytes;
      if (held > 0) this.held.set(client, held);
      else this.held.delete(client);
    };
    return {
      take: (bytes, values = 0) => {
        const needed = bytes + values * VALUE_BYTES;
        const held = client === undefined ? 0 : (this.held.get(client) ?? 0);
        if (
          closed ||
          size + bytes > this.answerCap ||
          held + needed > 2 * this.answerCap ||
          this.total + needed > 3 * this.answerCap
        )
          return false;
        size += bytes;
        add(needed);
        return true;
      },
      close: () => {
        closed = true;
        add(-memory);
      },
    };
  }
}

export const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
