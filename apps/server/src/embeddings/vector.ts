/** Unit-length copy; null for a zero or non-finite vector, which has no direction (and would poison every dot product with NaN). */
export function normalize(v: ArrayLike<number>): Float32Array | null {
  let sum = 0;
  for (let i = 0; i < v.length; i++) {
    const x = v[i]!;
    if (!Number.isFinite(x)) return null;
    sum += x * x;
  }
  if (sum === 0) return null;
  const norm = Math.sqrt(sum);
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i]! / norm;
  return out;
}

export function dot(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) throw new RangeError(`vector length mismatch: ${a.length} vs ${b.length}`);
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const na = normalize(a);
  const nb = normalize(b);
  if (na === null || nb === null) return 0;
  return dot(na, nb);
}

/** Little-endian regardless of the host, because the bytes are stored in the database. */
export function encodeVector(v: Float32Array): Buffer {
  const buf = Buffer.alloc(v.length * 4);
  for (let i = 0; i < v.length; i++) buf.writeFloatLE(v[i]!, i * 4);
  return buf;
}

export function decodeVector(buf: Buffer): Float32Array {
  const out = new Float32Array(buf.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
  return out;
}

export interface Scored<T> {
  item: T;
  score: number;
}

/** Keeps the `limit` highest scores; ties keep the earlier item. A bounded insertion list: `limit` is small (tens). */
export class TopK<T> {
  private readonly items: Scored<T>[] = [];
  constructor(private readonly limit: number) {}

  push(item: T, score: number): void {
    if (this.limit <= 0) return;
    if (this.items.length === this.limit && score <= this.items[this.items.length - 1]!.score) return;
    let i = this.items.length;
    while (i > 0 && this.items[i - 1]!.score < score) i--;
    this.items.splice(i, 0, { item, score });
    if (this.items.length > this.limit) this.items.pop();
  }

  result(): Scored<T>[] {
    return [...this.items];
  }
}
