/**
 * Deterministic, rule-based JD decomposer used as the MockLLM handler for `decompose_job_description`.
 * It genuinely parses the JD (skill dictionary, years regex, title/seniority extraction, remote/location
 * keywords) so mock output is realistic and differs per job description.
 */
import type { DecomposeToolInput, RawRubricItem, Seniority } from '../domain/decomposition';
import { parseLocationString } from '../domain/decomposition';
import type { RemotePolicy } from '../domain/job-input';
import type { ParsedDecomposePrompt } from './prompts';

interface SkillDef {
  name: string;
  patterns: RegExp[];
  language?: boolean;
}

const ci = (s: string) => new RegExp(`(?<![A-Za-z0-9])(?:${s})(?![A-Za-z0-9])`, 'i');

/** Canonical skill dictionary (order = display priority within a tie). */
export const SKILL_DICTIONARY: SkillDef[] = [
  // Languages
  { name: 'TypeScript', patterns: [ci('typescript|ts')], language: true },
  { name: 'JavaScript', patterns: [ci('javascript|es6|ecmascript')], language: true },
  { name: 'Python', patterns: [ci('python')], language: true },
  { name: 'Go', patterns: [ci('golang'), /(?<![A-Za-z0-9])Go(?![A-Za-z0-9])(?![- ](?:to|beyond|above|ahead|live|further|deep)\b)/], language: true },
  { name: 'Java', patterns: [ci('java(?!script)')], language: true },
  { name: 'Kotlin', patterns: [ci('kotlin')], language: true },
  { name: 'Scala', patterns: [ci('scala')], language: true },
  { name: 'Rust', patterns: [ci('rust')], language: true },
  { name: 'C++', patterns: [/(?<![A-Za-z0-9])C\+\+/i, ci('cpp')], language: true },
  { name: 'C#', patterns: [/(?<![A-Za-z0-9])C#/i, ci('\\.net|dotnet')], language: true },
  { name: 'Ruby', patterns: [ci('ruby')], language: true },
  { name: 'PHP', patterns: [ci('php')], language: true },
  { name: 'Swift', patterns: [/(?<![A-Za-z0-9])Swift(?![A-Za-z0-9])/], language: true },
  { name: 'Elixir', patterns: [ci('elixir')], language: true },
  { name: 'SQL', patterns: [ci('sql')] },
  // Frontend / mobile
  { name: 'React', patterns: [ci('react(?:\\.js|js)?(?! native)')] },
  { name: 'React Native', patterns: [ci('react native')] },
  { name: 'Next.js', patterns: [ci('next\\.js|nextjs')] },
  { name: 'Vue.js', patterns: [ci('vue(?:\\.js|js)?')] },
  { name: 'Angular', patterns: [ci('angular')] },
  { name: 'Tailwind CSS', patterns: [ci('tailwind')] },
  { name: 'iOS', patterns: [ci('ios')] },
  { name: 'Android', patterns: [ci('android')] },
  // Backend frameworks / runtimes
  { name: 'Node.js', patterns: [ci('node(?:\\.js|js)?')] },
  { name: 'Django', patterns: [ci('django')] },
  { name: 'FastAPI', patterns: [ci('fastapi')] },
  { name: 'Flask', patterns: [ci('flask')] },
  { name: 'Spring Boot', patterns: [ci('spring(?: boot)?')] },
  { name: 'Ruby on Rails', patterns: [ci('ruby on rails|ror'), /(?<![A-Za-z0-9])Rails(?![A-Za-z0-9])/] },
  { name: 'GraphQL', patterns: [ci('graphql')] },
  { name: 'REST APIs', patterns: [/(?<![A-Za-z0-9])REST(?:ful)?(?![A-Za-z0-9])/, ci('restful')] },
  { name: 'gRPC', patterns: [ci('grpc')] },
  { name: 'Microservices', patterns: [ci('micro-?services')] },
  { name: 'Distributed Systems', patterns: [ci('distributed systems?')] },
  { name: 'System Design', patterns: [ci('system design|systems design')] },
  // Data stores / streaming
  { name: 'PostgreSQL', patterns: [ci('postgres(?:ql)?')] },
  { name: 'MySQL', patterns: [ci('mysql')] },
  { name: 'MongoDB', patterns: [ci('mongo(?:db)?')] },
  { name: 'Redis', patterns: [ci('redis')] },
  { name: 'Elasticsearch', patterns: [ci('elastic ?search|opensearch')] },
  { name: 'Kafka', patterns: [ci('kafka')] },
  { name: 'RabbitMQ', patterns: [ci('rabbitmq')] },
  { name: 'Snowflake', patterns: [ci('snowflake')] },
  { name: 'dbt', patterns: [ci('dbt')] },
  { name: 'Apache Spark', patterns: [ci('spark|pyspark')] },
  { name: 'Airflow', patterns: [ci('airflow')] },
  { name: 'pgvector', patterns: [ci('pgvector|vector databases?')] },
  // Cloud / infra
  { name: 'AWS', patterns: [ci('aws|amazon web services')] },
  { name: 'GCP', patterns: [ci('gcp|google cloud')] },
  { name: 'Azure', patterns: [ci('azure')] },
  { name: 'Docker', patterns: [ci('docker|containers?')] },
  { name: 'Kubernetes', patterns: [ci('kubernetes|k8s')] },
  { name: 'Terraform', patterns: [ci('terraform|infrastructure as code|iac')] },
  { name: 'CI/CD', patterns: [ci('ci/cd|ci-cd|continuous (?:integration|delivery|deployment)')] },
  { name: 'Linux', patterns: [ci('linux')] },
  { name: 'Observability', patterns: [ci('observability|prometheus|grafana|datadog|opentelemetry')] },
  // ML / AI
  { name: 'Machine Learning', patterns: [ci('machine learning|ml')] },
  { name: 'Deep Learning', patterns: [ci('deep learning')] },
  { name: 'PyTorch', patterns: [ci('pytorch')] },
  { name: 'TensorFlow', patterns: [ci('tensorflow')] },
  { name: 'LLMs', patterns: [ci('llms?|large language models?|genai|generative ai')] },
  { name: 'RAG', patterns: [ci('rag|retrieval[- ]augmented generation')] },
  { name: 'NLP', patterns: [ci('nlp|natural language processing')] },
  { name: 'MLOps', patterns: [ci('mlops')] },
  // Practices / soft-ish but assessable
  { name: 'Testing', patterns: [ci('unit tests?|tdd|test-driven|automated testing|testing')] },
  { name: 'Security', patterns: [ci('security|owasp|appsec')] },
  { name: 'Agile', patterns: [ci('agile|scrum|kanban')] },
  { name: 'Technical Leadership', patterns: [ci('mentor(?:ing|ship)?|technical leadership|tech lead')] },
  { name: 'Stakeholder Management', patterns: [ci('stakeholders?')] },
  { name: 'Figma', patterns: [ci('figma')] },
];

const LANGUAGE_SKILLS = new Set(SKILL_DICTIONARY.filter((s) => s.language).map((s) => s.name));

const CITY_COUNTRY: Record<string, string> = {
  berlin: 'Germany',
  munich: 'Germany',
  hamburg: 'Germany',
  london: 'United Kingdom',
  manchester: 'United Kingdom',
  dublin: 'Ireland',
  amsterdam: 'Netherlands',
  paris: 'France',
  madrid: 'Spain',
  barcelona: 'Spain',
  lisbon: 'Portugal',
  stockholm: 'Sweden',
  zurich: 'Switzerland',
  warsaw: 'Poland',
  'new york': 'United States',
  'san francisco': 'United States',
  seattle: 'United States',
  austin: 'United States',
  boston: 'United States',
  chicago: 'United States',
  toronto: 'Canada',
  vancouver: 'Canada',
  bangalore: 'India',
  bengaluru: 'India',
  hyderabad: 'India',
  pune: 'India',
  mumbai: 'India',
  'new delhi': 'India',
  singapore: 'Singapore',
  sydney: 'Australia',
  'tel aviv': 'Israel',
};

const NICE_INLINE = /\b(nice[- ]to[- ]have|bonus|a plus|is a plus|are a plus|preferred|ideally|good to have|familiarity|exposure to|nice if)\b/i;
const MUST_INLINE = /\b(must|required|requirement|you have|you bring|strong|expert|proficien\w*|solid|deep|hands-on|\d+\+?\s*(?:years|yrs))\b/i;
const NICE_HEADER = /^(?:#+\s*)?(nice[- ]to[- ]haves?|bonus(?: points)?|preferred(?: qualifications)?|pluses|good to have|ideally)\b/i;
const MUST_HEADER =
  /^(?:#+\s*)?(requirements|must[- ]haves?|what you(?:'ll)? (?:need|bring)|qualifications|required|you have|about you|what we(?:'re)? looking for|responsibilities|the role|tech stack|our stack)\b/i;

function matchesSkill(line: string, def: SkillDef): boolean {
  return def.patterns.some((p) => p.test(line));
}

export interface ExtractedSkills {
  must: string[];
  nice: string[];
}

/** Classifies dictionary skills into must/nice using section headers and inline cue words. */
export function extractSkills(text: string): ExtractedSkills {
  const must = new Map<string, number>();
  const nice = new Map<string, number>();
  let section: 'must' | 'nice' = 'must';
  const lines = text
    .split(/\r?\n|(?<=[.;])\s+(?=[A-Z])/)
    .map((l) => l.trim())
    .filter(Boolean);
  lines.forEach((line, idx) => {
    const isHeader = line.length < 70 && (/:\s*$/.test(line) || /^#+\s/.test(line) || !/[.,;]/.test(line));
    if (isHeader && NICE_HEADER.test(line)) section = 'nice';
    else if (isHeader && MUST_HEADER.test(line)) section = 'must';
    let bucket: 'must' | 'nice' = section;
    if (NICE_INLINE.test(line)) bucket = 'nice';
    else if (MUST_INLINE.test(line)) bucket = 'must';
    for (const def of SKILL_DICTIONARY) {
      if (!matchesSkill(line, def)) continue;
      const target = bucket === 'must' ? must : nice;
      if (!target.has(def.name)) target.set(def.name, idx);
    }
  });
  for (const name of must.keys()) nice.delete(name);
  const byOrder = (m: Map<string, number>) => [...m.entries()].sort((a, b) => a[1] - b[1]).map(([n]) => n);
  return { must: byOrder(must).slice(0, 10), nice: byOrder(nice).slice(0, 10) };
}

/** Smallest accepted years figure in the JD ("3-5 years" -> 3, "5+ yrs" -> 5); max across distinct requirements. */
export function extractMinYears(text: string): number | null {
  const re = /(\d{1,2})\s*(?:\+|plus)?\s*(?:(?:-|–|to)\s*\d{1,2}\s*)?\+?\s*(?:years?|yrs?)\b/gi;
  let best: number | null = null;
  for (const m of text.matchAll(re)) {
    const n = Number(m[1]);
    if (n > 0 && n <= 30) best = best === null ? n : Math.max(best, n);
  }
  return best;
}

export function detectSeniority(title: string, text: string, years: number | null): Seniority {
  const t = title.toLowerCase();
  if (/\bprincipal\b|\bdistinguished\b/.test(t)) return 'PRINCIPAL';
  if (/\bstaff\b/.test(t)) return 'STAFF';
  if (/\b(lead|head of|manager|architect)\b/.test(t)) return 'LEAD';
  if (/\b(senior|sr\.?)\b/.test(t)) return 'SENIOR';
  if (/\b(junior|jr\.?|graduate|entry[- ]level|intern)\b/.test(t)) return 'JUNIOR';
  if (/\b(mid|intermediate)\b/.test(t)) return 'MID';
  const body = text.toLowerCase();
  if (years === null) {
    if (/\bsenior\b/.test(body)) return 'SENIOR';
    if (/\b(junior|graduate|entry[- ]level)\b/.test(body)) return 'JUNIOR';
    return 'MID';
  }
  if (years < 2) return 'JUNIOR';
  if (years < 5) return 'MID';
  if (years < 8) return 'SENIOR';
  return 'STAFF';
}

const DEFAULT_YEARS: Record<Seniority, number> = { JUNIOR: 0, MID: 3, SENIOR: 5, LEAD: 7, STAFF: 8, PRINCIPAL: 10 };

const SENIORITY_PREFIX = /^(?:(?:senior|sr\.?|junior|jr\.?|staff|principal|lead|mid(?:-level)?|intermediate)\s+)+/i;

function titleCase(s: string): string {
  return s.replace(/\b([a-z])/g, (c) => c.toUpperCase());
}

export function extractTitles(title: string, text: string): string[] {
  const posted = title.trim();
  const core = posted.replace(SENIORITY_PREFIX, '').trim();
  const out: string[] = [];
  const push = (t: string) => {
    const clean = t.replace(/\s+/g, ' ').trim();
    if (clean.length >= 2 && !out.some((o) => o.toLowerCase() === clean.toLowerCase())) out.push(clean);
  };
  if (posted) push(posted);
  if (core && core !== posted) push(core);
  if (/engineer/i.test(core)) push(core.replace(/engineer/i, 'Developer'));
  else if (/developer/i.test(core)) push(core.replace(/developer/i, 'Engineer'));
  const roleRe =
    /\b((?:senior |staff |lead |principal )?(?:back[- ]?end|front[- ]?end|full[- ]?stack|platform|data|ml|machine learning|ai|devops|site reliability|infrastructure|mobile|ios|android|software|cloud|security|analytics)\s+(?:engineer|developer|scientist|architect))\b/gi;
  for (const m of text.matchAll(roleRe)) push(titleCase(m[1]!.toLowerCase()).replace(/\bMl\b/, 'ML').replace(/\bAi\b/, 'AI').replace(/\bIos\b/, 'iOS'));
  if (out.length === 0) push('Software Engineer');
  return out.slice(0, 5);
}

export function detectRemotePolicy(text: string, explicit?: string | null, hasLocation = false): RemotePolicy {
  const e = (explicit ?? '').toString().toUpperCase();
  if (e === 'REMOTE' || e === 'HYBRID' || e === 'ONSITE') return e;
  const t = text.toLowerCase();
  if (/\bhybrid\b|\d\s*days? (?:a|per) week in (?:the )?office|days in (?:the )?office/.test(t)) return 'HYBRID';
  if (/\b(no remote|not remote|remote is not|on[- ]?site only)\b/.test(t)) return 'ONSITE';
  if (/\b(fully remote|remote[- ]first|100% remote|work from anywhere|remote)\b/.test(t)) return 'REMOTE';
  if (/\b(on[- ]?site|in[- ]office|in the office|in-person)\b/.test(t)) return 'ONSITE';
  return hasLocation ? 'ONSITE' : 'REMOTE';
}

export function extractLocation(text: string): { city?: string; country?: string } {
  const lower = text.toLowerCase();
  for (const [city, country] of Object.entries(CITY_COUNTRY)) {
    if (new RegExp(`\\b${city}\\b`).test(lower)) return { city: titleCase(city), country };
  }
  const m = /\b(?:based in|located in|offices? in|on-?site in|hybrid in)\s+([A-Z][a-zA-Z]+(?:[ -][A-Z][a-zA-Z]+)?(?:,\s*[A-Z][a-zA-Z]+(?: [A-Z][a-zA-Z]+)?)?)/.exec(
    text,
  );
  return m ? parseLocationString(m[1]!) : {};
}

export function extractTimezones(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b(?:UTC|GMT)\s?[+\-−]\s?\d{1,2}(?::?\d{2})?/g)) out.add(m[0].replace(/\s+/g, '').replace('−', '-'));
  for (const m of text.matchAll(/\b(CET|CEST|EST|EDT|CST|PST|PDT|IST|BST|AEST|SGT)\b/g)) out.add(m[1]!);
  for (const m of text.matchAll(/\b(Americas|EMEA|APAC|European|US|North American)\s+time\s?zones?\b/gi)) {
    out.add(`${titleCase(m[1]!.toLowerCase()).replace('Us', 'US').replace('Emea', 'EMEA').replace('Apac', 'APAC')} time zones`);
  }
  return [...out].slice(0, 6);
}

const q = (s: string) => (/\s|[^A-Za-z0-9]/.test(s) ? `"${s}"` : s);

export function buildBooleanQueries(titles: string[], must: string[], nice: string[], city?: string): string[] {
  const titleClause = `(${titles.slice(0, 4).map((t) => `"${t}"`).join(' OR ')})`;
  const queries = [`${titleClause} AND ${must.slice(0, 4).map(q).join(' AND ')}`];
  if (nice.length > 0) {
    queries.push(`${titleClause} AND (${must.slice(0, 2).map(q).join(' AND ')}) AND (${nice.slice(0, 4).map(q).join(' OR ')})`);
  }
  const xray = [`site:linkedin.com/in`, `(${titles.slice(0, 3).map((t) => `"${t}"`).join(' OR ')})`, ...must.slice(0, 3).map(q)];
  if (city) xray.push(`"${city}"`);
  queries.push(xray.join(' '));
  const lang = must.find((s) => LANGUAGE_SKILLS.has(s)) ?? nice.find((s) => LANGUAGE_SKILLS.has(s));
  if (lang) queries.push(`github: language:${q(lang)}${city ? ` location:${q(city)}` : ''} followers:>10`);
  return queries;
}

function buildRubric(must: string[], nice: string[], years: number, seniority: Seniority, remote: RemotePolicy, place: string): RawRubricItem[] {
  const rubric: RawRubricItem[] = [];
  must.slice(0, 3).forEach((skill, i) => {
    rubric.push({
      criterion: `${skill} proficiency`,
      weight: 3 - i * 0.5,
      description: `Demonstrated production use of ${skill}: shipped work, ownership and depth evidenced in profile or projects.`,
    });
  });
  if (must.length > 3) {
    const rest = must.slice(3, 7);
    rubric.push({
      criterion: 'Additional core stack',
      weight: 1.5,
      description: `Hands-on experience with the remaining required stack: ${rest.join(', ')}.`,
    });
  }
  rubric.push({
    criterion: 'Relevant experience',
    weight: 2,
    description: `At least ${years} years of relevant professional experience in comparable roles; recency and scope matter more than tenure.`,
  });
  rubric.push({
    criterion: 'Seniority and scope',
    weight: 1.5,
    description: `Operates at ${seniority.toLowerCase()} level: ownership of outcomes, design decisions and cross-team impact appropriate to the role.`,
  });
  if (nice.length > 0) {
    rubric.push({
      criterion: 'Nice-to-have skills',
      weight: 1,
      description: `Bonus for any of: ${nice.slice(0, 6).join(', ')}.`,
    });
  }
  rubric.push({
    criterion: 'Communication and collaboration',
    weight: 1,
    description: 'Clear written/verbal communication evidenced by docs, talks, open-source discussion or cross-functional work.',
  });
  rubric.push({
    criterion: remote === 'REMOTE' ? 'Remote work readiness' : 'Location fit',
    weight: 0.75,
    description:
      remote === 'REMOTE'
        ? `Track record of effective asynchronous, distributed collaboration${place ? ` compatible with ${place}` : ''}.`
        : `Able to work ${remote === 'HYBRID' ? 'hybrid' : 'on-site'}${place ? ` in ${place}` : ''} (location only, no other personal attributes).`,
  });
  return rubric;
}

function firstSentence(text: string): string {
  const s = text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?])\s/)
    .find((x) => x.length > 30 && !/:$/.test(x));
  return s ? (s.length > 220 ? `${s.slice(0, 217)}...` : s) : '';
}

/** Full mock decomposition for a parsed prompt. Output conforms to DecomposeToolInputSchema. */
export function mockDecompose(input: ParsedDecomposePrompt): DecomposeToolInput {
  const text = `${input.title}\n${input.description}`;
  const title = input.title || extractTitles('', input.description)[0] || 'Software Engineer';
  const skills = extractSkills(input.description);
  let must = skills.must;
  let nice = skills.nice;
  if (must.length === 0 && nice.length > 0) {
    must = nice.slice(0, Math.min(3, nice.length));
    nice = nice.slice(must.length);
  }
  if (must.length === 0) must = [`${title.replace(SENIORITY_PREFIX, '')} fundamentals`];

  const jdYears = extractMinYears(input.description);
  const seniority = detectSeniority(title, input.description, input.constraints.minYears ?? jdYears);
  const years = input.constraints.minYears ?? jdYears ?? DEFAULT_YEARS[seniority];

  const loc = input.constraints.location ? parseLocationString(input.constraints.location) : extractLocation(input.description);
  if (loc.city && !loc.country) {
    const country = CITY_COUNTRY[loc.city.toLowerCase()];
    if (country) loc.country = country;
  }
  const remotePolicy = detectRemotePolicy(text, input.constraints.remote, Boolean(loc.city || loc.country));
  const timezones = extractTimezones(input.description);
  const place = [loc.city, loc.country].filter(Boolean).join(', ');

  const titles = extractTitles(title, input.description);
  const seniorityWord = seniority.charAt(0) + seniority.slice(1).toLowerCase();
  const workMode = remotePolicy === 'REMOTE' ? 'remote' : remotePolicy === 'HYBRID' ? 'hybrid' : 'on-site';
  const summary = [
    `${input.client || 'The client'} is hiring a ${seniorityWord.toLowerCase()}-level ${title} (${workMode}${place ? `, ${place}` : ''}).`,
    `Core requirements: ${must.slice(0, 5).join(', ')}; ${years}+ years of relevant experience.`,
    nice.length ? `Nice to have: ${nice.slice(0, 4).join(', ')}.` : '',
    firstSentence(input.description),
  ]
    .filter(Boolean)
    .join(' ')
    .slice(0, 1200);

  return {
    booleanQueries: buildBooleanQueries(titles, must, nice, loc.city),
    targetTitles: titles,
    mustHaveSkills: must,
    niceToHaveSkills: nice,
    minYearsExperience: years,
    location: {
      ...(loc.city ? { city: loc.city } : {}),
      ...(loc.country ? { country: loc.country } : {}),
      remotePolicy,
      ...(timezones.length ? { timezones } : {}),
    },
    rubric: buildRubric(must, nice, years, seniority, remotePolicy, place),
    seniority,
    summary,
  };
}
