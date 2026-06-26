/**
 * Case-insensitive multi-value header container.
 *
 * HTTP header field names are case-insensitive (RFC 9110 §5.1). Many fields may
 * legitimately appear more than once (RFC 9110 §5.2 / §5.3): the combined value
 * is the list of values joined by commas, except for `Set-Cookie` which must
 * never be folded. We therefore keep each value separately and only fold on
 * read via {@link Headers.get}.
 */

import type { HeadersLike } from "./types.js";

interface HeaderEntry {
  /** Original casing of the first occurrence (for serialisation niceties). */
  name: string;
  values: string[];
}

export class Headers implements HeadersLike {
  /** Keyed by lower-cased field name. */
  private readonly map = new Map<string, HeaderEntry>();

  /**
   * Append a header value. Multiple appends for the same (case-insensitive)
   * name accumulate, preserving order.
   */
  append(name: string, value: string): void {
    const key = name.toLowerCase();
    const existing = this.map.get(key);
    if (existing) {
      existing.values.push(value);
    } else {
      this.map.set(key, { name, values: [value] });
    }
  }

  /** Replace all values for a name with a single value. */
  set(name: string, value: string): void {
    const key = name.toLowerCase();
    this.map.set(key, { name, values: [value] });
  }

  /** Remove a header entirely. */
  delete(name: string): void {
    this.map.delete(name.toLowerCase());
  }

  has(name: string): boolean {
    return this.map.has(name.toLowerCase());
  }

  /**
   * Combined value. Repeated fields are joined with `", "` per RFC 9110 §5.2,
   * which is the correct reconstruction for list-valued headers.
   */
  get(name: string): string | undefined {
    const entry = this.map.get(name.toLowerCase());
    if (!entry) return undefined;
    return entry.values.join(", ");
  }

  getAll(name: string): readonly string[] {
    const entry = this.map.get(name.toLowerCase());
    return entry ? entry.values.slice() : [];
  }

  /**
   * Number of distinct header *fields* (not counting repeats as separate).
   * Used by the parser to enforce {@link ServerLimits.maxHeaderCount} loosely;
   * the parser tracks raw line count separately for the strict limit.
   */
  get size(): number {
    return this.map.size;
  }

  *entries(): IterableIterator<[string, string]> {
    for (const entry of this.map.values()) {
      for (const value of entry.values) {
        yield [entry.name, value];
      }
    }
  }

  /**
   * Serialise to wire format header lines (without the trailing blank line).
   * Each value is emitted on its own line using the original-cased name.
   */
  *serialize(): IterableIterator<string> {
    for (const entry of this.map.values()) {
      for (const value of entry.values) {
        yield `${entry.name}: ${value}`;
      }
    }
  }

  static from(init?: Record<string, string | string[]>): Headers {
    const h = new Headers();
    if (init) {
      for (const [name, value] of Object.entries(init)) {
        if (Array.isArray(value)) {
          for (const v of value) h.append(name, v);
        } else {
          h.append(name, value);
        }
      }
    }
    return h;
  }
}
