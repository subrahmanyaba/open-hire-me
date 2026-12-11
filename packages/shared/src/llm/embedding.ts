export const EMBEDDING_DIMENSIONS = 1536;

const STOPWORDS = new Set(
  'a an and are as at be by for from has have in is it its of on or that the to was were will with we you your our this'.split(
    ' ',
  ),
);

/** Lowercase tokens; keeps tech tokens like 'c++', 'c#', 'node.js', 'ci/cd'. */
export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9+#./-]*[a-z0-9+#]|[a-z0-9]/g) ?? []).filter(
    (t) => !STOPWORDS.has(t),
  );
}

/** 32-bit FNV-1a. */
function fnv1a(input: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Deterministic hashed bag-of-words embedding (unigrams + bigrams, signed feature hashing),
 * L2-normalized. Texts sharing vocabulary have high cosine similarity. No network.
 */
export function embed(text: string, dimensions = EMBEDDING_DIMENSIONS): number[] {
  const vec = new Array<number>(dimensions).fill(0);
  const tokens = tokenize(text);
  const features: Array<[string, number]> = tokens.map((t) => [t, 1]);
  for (let i = 0; i + 1 < tokens.length; i++) features.push([`${tokens[i]} ${tokens[i + 1]}`, 0.5]);
  for (const [feature, weight] of features) {
    const idx = fnv1a(feature) % dimensions;
    const sign = fnv1a(feature, 0x9747b28c) & 1 ? 1 : -1;
    vec[idx]! += sign * weight;
  }
  return normalize(vec);
}

export function normalize(vec: number[]): number[] {
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
  return norm === 0 ? vec.slice() : vec.map((v) => v / norm);
}

/** Cosine similarity in [-1, 1]; 0 when either vector is all zeros. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) throw new Error(`cosineSimilarity: dimension mismatch ${a.length} vs ${b.length}`);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Formats a vector as a pgvector literal: '[0.1,0.2,...]' (for raw SQL). */
export function toPgVector(vec: readonly number[]): string {
  return `[${vec.join(',')}]`;
}
