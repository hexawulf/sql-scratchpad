export interface Answer {
  /** False if there is no room for so many more bytes. */
  take(bytes: number): boolean;
  /** The answer was read, or its reader has left. */
  close(): void;
}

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
    let closed = false;
    const add = (bytes: number): void => {
      size += bytes;
      this.total += bytes;
      if (client === undefined) return;
      const held = (this.held.get(client) ?? 0) + bytes;
      if (held > 0) this.held.set(client, held);
      else this.held.delete(client);
    };
    return {
      take: (bytes) => {
        const held = client === undefined ? 0 : (this.held.get(client) ?? 0);
        if (
          closed ||
          size + bytes > this.answerCap ||
          held + bytes > 2 * this.answerCap ||
          this.total + bytes > 3 * this.answerCap
        )
          return false;
        add(bytes);
        return true;
      },
      close: () => {
        closed = true;
        add(-size);
      },
    };
  }
}

export const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
