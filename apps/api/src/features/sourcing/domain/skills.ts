/**
 * Skill/keyword normalization and lightweight relevance scoring used by the simulator adapters and the
 * screening step. Deterministic and dependency-free.
 */

const ALIASES: Record<string, string> = {
  node: 'node.js',
  nodejs: 'node.js',
  'node js': 'node.js',
  postgres: 'postgresql',
  'postgre sql': 'postgresql',
  psql: 'postgresql',
  ts: 'typescript',
  js: 'javascript',
  'react.js': 'react',
  reactjs: 'react',
  nextjs: 'next.js',
  'next js': 'next.js',
  next: 'next.js',
  llm: 'llms',
  'large language models': 'llms',
  'large language model': 'llms',
  'generative ai': 'llms',
  genai: 'llms',
  torch: 'pytorch',
  k8s: 'kubernetes',
  golang: 'go',
  'vue': 'vue.js',
  vuejs: 'vue.js',
  tailwind: 'tailwind css',
  'hugging face transformers': 'hugging face',
  huggingface: 'hugging face',
  'retrieval augmented generation': 'rag',
  'retrieval-augmented generation': 'rag',
};

export function normalizeSkill(skill: string): string {
  const s = skill
    .toLowerCase()
    .replace(/[“”"'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return ALIASES[s] ?? s;
}

export function normalizeSkills(skills: readonly string[]): string[] {
  return [...new Set(skills.map(normalizeSkill).filter(Boolean))];
}

/** Searchable lowercase text with aliases expanded so 'Postgres' in prose still hits 'postgresql'. */
export function searchableText(parts: ReadonlyArray<string | null | undefined>): string {
  let text = ` ${parts.filter(Boolean).join(' \n ').toLowerCase()} `;
  for (const [alias, canonical] of Object.entries(ALIASES)) {
    if (alias.length < 3) continue; // avoid 'ts'/'js'/'go' noise inside words
    if (text.includes(alias)) text += ` ${canonical} `;
  }
  return text;
}

function textHas(text: string, keyword: string): boolean {
  if (keyword.length <= 3) {
    // short tokens (go, rag, sql, aws) must match as whole words
    return new RegExp(`(^|[^a-z0-9+#.])${keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9+#]|$)`).test(text);
  }
  return text.includes(keyword);
}

export interface KeywordScore {
  /** 0..1 */
  score: number;
  /** Keywords found as declared skills. */
  skillHits: string[];
  /** Keywords found only in free text (headline, summary, history). */
  textHits: string[];
}

/**
 * Scores keywords against a profile: a declared skill counts 1, a free-text mention 0.5.
 */
export function scoreKeywords(keywords: readonly string[], skills: readonly string[], text: string): KeywordScore {
  const wanted = normalizeSkills(keywords);
  if (wanted.length === 0) return { score: 0, skillHits: [], textHits: [] };
  const have = new Set(normalizeSkills(skills));
  const skillHits: string[] = [];
  const textHits: string[] = [];
  for (const k of wanted) {
    if (have.has(k)) skillHits.push(k);
    else if (textHas(text, k)) textHits.push(k);
  }
  const score = (skillHits.length + textHits.length * 0.5) / wanted.length;
  return { score: Math.min(1, Math.round(score * 1000) / 1000), skillHits, textHits };
}
