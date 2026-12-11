/**
 * Deterministic implementations of the ReachoutAgent tools. Used as MockLLM handlers (MOCK_LLM_MODE=true),
 * so they template from the real job/candidate data embedded in the prompt context.
 */
import type { OutreachCandidateDTO, OutreachJobDTO } from '../domain/dto';
import type { AnswerOutput, ClassifyOutput, ComposeOutput } from './tools';

const lc = (s: string) => s.toLowerCase();

// ---------------------------------------------------------------------------
// compose_personalized_outreach
// ---------------------------------------------------------------------------

export function composeOutreach(job: OutreachJobDTO, c: OutreachCandidateDTO): ComposeOutput {
  const facts: string[] = [];
  const sentences: string[] = [];
  const current = c.experience[0];

  if (current?.title && current.company) {
    facts.push(`current role: ${current.title} at ${current.company}`);
    sentences.push(`Your work as ${current.title} at ${current.company} caught my eye`);
  } else if (c.headline) {
    facts.push(`headline: ${c.headline}`);
    sentences.push(`Your background as "${c.headline}" caught my eye`);
  }
  if (c.yearsExperience !== null && c.yearsExperience > 0) {
    const yrs = Math.round(c.yearsExperience);
    facts.push(`${yrs} years of experience`);
    sentences.push(`your ${yrs} years of hands-on experience stood out`);
  }
  const highlight = c.experience.find((e) => e.summary)?.summary;
  if (highlight) {
    facts.push(`highlight: ${highlight}`);
  }

  const candidateSkills = new Set(c.skills.map(lc));
  const overlap = job.mustHaveSkills.filter((s) => candidateSkills.has(lc(s)));
  const niceOverlap = job.niceToHaveSkills.filter((s) => candidateSkills.has(lc(s)));
  if (overlap.length > 0) facts.push(`skills matching must-haves: ${overlap.join(', ')}`);
  else if (c.skills.length > 0) facts.push(`skills: ${c.skills.slice(0, 3).join(', ')}`);
  if (c.location) facts.push(`based in ${c.location}`);

  const requirements = [...job.mustHaveSkills.slice(0, 4)];
  if (job.minYearsExperience) requirements.push(`${job.minYearsExperience}+ years of experience`);

  const opener =
    sentences.length > 0
      ? `${sentences.join(', and ')}.`
      : `Your profile caught my eye${c.skills.length ? ` - especially your work with ${c.skills.slice(0, 2).join(' and ')}` : ''}.`;
  const skillLine =
    overlap.length > 0
      ? `The team is specifically looking for depth in ${job.mustHaveSkills.slice(0, 4).join(', ')} - and your experience with ${overlap.join(', ')} lines up directly.`
      : job.mustHaveSkills.length > 0
        ? `The team is looking for strength in ${job.mustHaveSkills.slice(0, 4).join(', ')}${c.skills.length ? `, and I think your background in ${c.skills.slice(0, 2).join(' and ')} would translate well` : ''}.`
        : `I think your background would translate well to what the team needs.`;
  const highlightLine = highlight ? `I also noticed: "${highlight}" - exactly the kind of impact this role calls for.` : '';
  const niceLine = niceOverlap.length > 0 ? `Bonus: they also value ${niceOverlap.join(', ')}, which you have.` : '';
  const logistics = [job.remote ? `The role is ${job.remote}` : null, job.location ? `based around ${job.location}` : null]
    .filter(Boolean)
    .join(', ');

  const body = [
    `Hi ${c.firstName},`,
    '',
    `I'm reaching out about a ${job.title} opportunity with ${job.client}. ${opener}`,
    '',
    [skillLine, highlightLine, niceLine].filter(Boolean).join(' '),
    logistics ? `${logistics}.` : '',
    '',
    `Would you be open to a short conversation? If you're interested, just reply to this email and I'll send you a link to pick a time for a 30-minute chat interview.`,
    '',
    'Best regards,',
    `Talent team on behalf of ${job.client}`,
  ]
    .filter((line, i, arr) => !(line === '' && arr[i - 1] === ''))
    .join('\n');

  const subjectHook = overlap[0] ?? current?.company ?? c.skills[0];
  const subject = `${job.title} at ${job.client}${subjectHook ? ` - your ${subjectHook} experience` : ''}`;

  return { subject, body, personalizationFacts: facts, referencedRequirements: requirements };
}

// ---------------------------------------------------------------------------
// classify_candidate_reply
// ---------------------------------------------------------------------------

const DECLINE_PATTERNS = [
  /not interested/,
  /no longer (interested|looking|available)/,
  /not (currently )?looking/,
  /\bdecline\b/,
  /pass on (this|it)/,
  /i'?ll pass/,
  /no,? thanks?/,
  /no thank you/,
  /accepted (an|another) (offer|role|position)/,
  /\bunsubscribe\b/,
  /remove me/,
  /not (a good|the right) (fit|time)/,
  /not the right time/,
  /not open to/,
  /happy where i am/,
];

const POSITIVE_PATTERNS = [
  /\binterested\b/,
  /sounds (great|good|interesting|exciting)/,
  /happy to/,
  /would love to/,
  /i'?d love to/,
  /\bkeen\b/,
  /count me in/,
  /let'?s (do it|talk|chat|connect|set)/,
  /\bopen to\b/,
  /please send/,
  /\bavailable\b/,
  /\byes\b/,
  /\bexcited\b/,
  /set up (a|the) (call|chat|conversation|interview)/,
];

const QUESTION_PATTERNS = [
  /\?/,
  /^(what|how|when|where|who|why|is|are|does|do|can|could|would|will)\b/m,
  /\bcould you (tell|share|clarify|explain)/,
  /\bwondering\b/,
  /\bcurious\b/,
  /before i decide/,
];

const count = (text: string, patterns: RegExp[]) => patterns.reduce((n, p) => n + (p.test(text) ? 1 : 0), 0);

export function classifyReply(body: string): ClassifyOutput {
  const text = lc(body);
  const decline = count(text, DECLINE_PATTERNS);
  // Strip decline phrases so "not interested" does not count as interest.
  const withoutDecline = DECLINE_PATTERNS.reduce((t, p) => t.replace(new RegExp(p.source, 'g'), ' '), text);
  const positive = count(withoutDecline, POSITIVE_PATTERNS);
  const question = count(text, QUESTION_PATTERNS);
  const conf = (margin: number) => Math.min(0.97, Math.round((0.6 + 0.1 * margin) * 100) / 100);

  if (decline > 0 && decline >= positive) {
    return { intent: 'DECLINE', confidence: conf(decline - positive + 1), rationale: `Found ${decline} decline signal(s) (e.g. "not interested", "pass").` };
  }
  // Interest wins over logistical questions ("Sounds great! What are the next steps?") unless the
  // candidate explicitly conditions their decision on the answer.
  const conditional = /before i (decide|commit|proceed)|depends on/.test(text);
  if (positive > 0 && !conditional && positive >= Math.ceil(question / 2)) {
    return {
      intent: 'POSITIVE_ACK',
      confidence: conf(positive - Math.min(question, positive) + 1),
      rationale: `Found ${positive} interest signal(s)${question ? ` alongside ${question} logistical question signal(s)` : ''}; candidate wants to proceed.`,
    };
  }
  if (question > 0) {
    return { intent: 'QUESTION', confidence: conf(question), rationale: `Reply asks for information (${question} question signal(s)) before committing.` };
  }
  return { intent: 'QUESTION', confidence: 0.5, rationale: 'No clear interest or decline signal; treating as a request for more information.' };
}

// ---------------------------------------------------------------------------
// answer_candidate_question
// ---------------------------------------------------------------------------

export function answerQuestion(question: string, job: OutreachJobDTO, c: Pick<OutreachCandidateDTO, 'firstName'>): AnswerOutput {
  const q = lc(question);
  const parts: string[] = [];
  const topics: string[] = [];
  if (/(remote|hybrid|on-?site|office|location|relocat|where)/.test(q)) {
    topics.push('location');
    parts.push(
      job.remote || job.location
        ? `On location: the role is ${[job.remote, job.location ? `based around ${job.location}` : null].filter(Boolean).join(', ')}.`
        : `On location: ${job.client} is flexible and will confirm specifics with you during the process.`,
    );
  }
  if (/(salary|comp|pay|compensation|range|equity|bonus|money)/.test(q)) {
    topics.push('compensation');
    parts.push(
      job.salaryRange
        ? `On compensation: the budgeted range is ${job.salaryRange}, depending on experience.`
        : `On compensation: ${job.client} benchmarks competitively and shares the exact range after the first conversation.`,
    );
  }
  if (/(stack|tech|skill|tools|language|framework|requirement)/.test(q)) {
    topics.push('skills');
    parts.push(`The core requirements are ${job.mustHaveSkills.slice(0, 5).join(', ') || 'still being finalized'}${job.niceToHaveSkills.length ? `; nice-to-haves include ${job.niceToHaveSkills.slice(0, 3).join(', ')}` : ''}.`);
  }
  if (/(process|interview|step|next|timeline|how long)/.test(q)) {
    topics.push('process');
    parts.push('The process starts with a ~30-minute AI-assisted chat interview you can book at a time that suits you, followed by a conversation with the hiring team.');
  }
  if (/(team|company|client|who)/.test(q)) {
    topics.push('company');
    parts.push(`The role is with ${job.client}${job.summary ? ` - ${job.summary}` : ''}.`);
  }
  if (parts.length === 0) {
    topics.push('general');
    parts.push(`Great question - the ${job.title} role focuses on ${job.mustHaveSkills.slice(0, 3).join(', ') || 'the core engineering work'}, and I'm happy to share any other details you need.`);
  }
  const answer = [
    `Hi ${c.firstName},`,
    '',
    `Thanks for the question about the ${job.title} role at ${job.client}.`,
    ...parts,
    '',
    `If you'd like to move forward, just reply that you're interested and I'll send you a link to pick an interview slot.`,
    '',
    'Best regards,',
    `Talent team on behalf of ${job.client}`,
  ].join('\n');
  return { answer, topics };
}
