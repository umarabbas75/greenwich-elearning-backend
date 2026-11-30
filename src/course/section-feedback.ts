import { BadRequestException } from '@nestjs/common';
import { Prisma, SectionType } from '@prisma/client';
import { cleanText, type ReviewLesson } from '../quiz/quiz-feedback';

/**
 * Developmental feedback on a lesson activity (visual activity, Match & Learn,
 * ordering, matching): after a check, the learner is told WHY each pick or
 * placement is right or wrong and can open a lesson to review.
 *
 * Stored on `Section.feedback`. Activities are ungraded practice and their
 * answer keys already reach the browser, so this ships with the section and
 * the page picks what to show (see docs/lesson-activity-feedback-plan.md).
 * Unlike chapter quizzes, the page may reveal the right answer after two
 * wrong checks.
 */

/** One piece of feedback: rich text and/or a lesson to review. */
export type SectionFeedbackEntry = {
  /** Rich text from the lesson (Tiptap) editor: its JSON envelope, or HTML. */
  text?: string;
  /** Section id of a lesson of the same course. A section belongs to one
   *  course, so unlike a bank quiz this is not keyed by course. */
  review?: string;
};

export type SectionFeedback = {
  /** Keyed by the activity's own ids: visual option ids, Match & Learn and
   *  ordering item ids, matching pair ids. */
  items?: Record<string, SectionFeedbackEntry>;
  /** Shown with a right answer, and with a revealed one. */
  correct?: SectionFeedbackEntry;
  /** Shown with a wrong answer. Must not name the right answer. */
  incorrect?: SectionFeedbackEntry;
};

/** The activity types that take feedback. */
export const FEEDBACK_SECTION_TYPES: ReadonlySet<string> = new Set([
  SectionType.VISUAL_ACTIVITY,
  SectionType.MATCH_AND_LEARN,
  SectionType.ORDERING,
  SectionType.MATCHING,
]);

const MAX_KEY = 1000;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function idsOf(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list
    .map((row) => asRecord(row)?.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}

/**
 * The ids an activity's feedback can be keyed by, from its saved shape.
 * Empty for a type that takes no feedback.
 */
export function sectionFeedbackKeys(section: {
  type?: string | null;
  options?: unknown;
  items?: unknown;
  config?: unknown;
}): Set<string> {
  switch (section.type) {
    case SectionType.VISUAL_ACTIVITY:
      return new Set(idsOf(section.options));
    case SectionType.MATCH_AND_LEARN:
    case SectionType.ORDERING:
      return new Set(idsOf(section.items));
    case SectionType.MATCHING:
      return new Set(idsOf(asRecord(section.config)?.pairs));
    default:
      return new Set();
  }
}

function cleanEntry(
  raw: unknown,
  field: string,
): SectionFeedbackEntry | undefined {
  if (raw === undefined || raw === null) return undefined;
  const input = asRecord(raw);
  if (!input) throw new BadRequestException(`${field} must be an object`);
  const entry: SectionFeedbackEntry = {};
  const text = cleanText(input.text, `${field}.text`);
  if (text) entry.text = text;
  const review = input.review;
  if (review !== undefined && review !== null && review !== '') {
    if (typeof review !== 'string' || review.length > MAX_KEY) {
      throw new BadRequestException(`${field}.review must be a lesson id`);
    }
    entry.review = review;
  }
  return Object.keys(entry).length ? entry : undefined;
}

/**
 * Admin input -> stored shape. Drops empty editors and empty entries, and
 * entries keyed by an id the activity no longer has. Returns `Prisma.DbNull`
 * when nothing is left (clearing every field clears the column) and
 * `undefined` when the request did not touch feedback. Lesson links are
 * checked separately ({@link sectionReviewIds}), as that needs the database.
 */
export function normalizeSectionFeedback(
  raw: unknown,
  keys: Set<string>,
): SectionFeedback | typeof Prisma.DbNull | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return Prisma.DbNull;
  const input = asRecord(raw);
  if (!input) throw new BadRequestException('feedback must be an object');
  const feedback: SectionFeedback = {};

  if (input.items !== undefined && input.items !== null) {
    const items = asRecord(input.items);
    if (!items) {
      throw new BadRequestException('feedback.items must be an object');
    }
    const out: Record<string, SectionFeedbackEntry> = {};
    for (const [key, value] of Object.entries(items)) {
      if (!keys.has(key)) continue;
      const entry = cleanEntry(value, 'feedback.items');
      if (entry) out[key] = entry;
    }
    if (Object.keys(out).length) feedback.items = out;
  }
  const correct = cleanEntry(input.correct, 'feedback.correct');
  const incorrect = cleanEntry(input.incorrect, 'feedback.incorrect');
  if (correct) feedback.correct = correct;
  if (incorrect) feedback.incorrect = incorrect;

  return Object.keys(feedback).length ? feedback : Prisma.DbNull;
}

/** Stored value -> feedback, tolerating anything malformed. */
export function readSectionFeedback(value: unknown): SectionFeedback {
  const input = asRecord(value);
  if (!input) return {};
  const entry = (raw: unknown): SectionFeedbackEntry | undefined => {
    const rec = asRecord(raw);
    if (!rec) return undefined;
    const out: SectionFeedbackEntry = {};
    if (typeof rec.text === 'string' && rec.text) out.text = rec.text;
    if (typeof rec.review === 'string' && rec.review) out.review = rec.review;
    return Object.keys(out).length ? out : undefined;
  };
  const feedback: SectionFeedback = {};
  const items = asRecord(input.items);
  if (items) {
    const out: Record<string, SectionFeedbackEntry> = {};
    for (const [key, value] of Object.entries(items)) {
      const e = entry(value);
      if (e) out[key] = e;
    }
    if (Object.keys(out).length) feedback.items = out;
  }
  const correct = entry(input.correct);
  const incorrect = entry(input.incorrect);
  if (correct) feedback.correct = correct;
  if (incorrect) feedback.incorrect = incorrect;
  return feedback;
}

/** Every lesson id the feedback links to. */
export function sectionReviewIds(feedback: SectionFeedback): string[] {
  const entries = [
    ...Object.values(feedback.items ?? {}),
    feedback.correct,
    feedback.incorrect,
  ];
  return [
    ...new Set(
      entries
        .map((entry) => entry?.review)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
}

/** The same feedback with each lesson link kept only when `keep` says so. */
export function filterSectionReviews(
  feedback: SectionFeedback,
  keep: (sectionId: string) => boolean,
): SectionFeedback {
  const strip = (
    entry: SectionFeedbackEntry | undefined,
  ): SectionFeedbackEntry | undefined => {
    if (!entry) return undefined;
    if (!entry.review || keep(entry.review)) return entry;
    const { review: _dropped, ...rest } = entry;
    return Object.keys(rest).length ? rest : undefined;
  };
  const out: SectionFeedback = {};
  if (feedback.items) {
    const items: Record<string, SectionFeedbackEntry> = {};
    for (const [key, value] of Object.entries(feedback.items)) {
      const e = strip(value);
      if (e) items[key] = e;
    }
    if (Object.keys(items).length) out.items = items;
  }
  const correct = strip(feedback.correct);
  const incorrect = strip(feedback.incorrect);
  if (correct) out.correct = correct;
  if (incorrect) out.incorrect = incorrect;
  return out;
}

/**
 * Lesson links of the multiple-choice blocks embedded in a text lesson
 * (Tiptap `mcq` nodes, attribute `review`). The lesson body is the editor's
 * JSON envelope `{ doc, html }`; older bodies are plain HTML, where the
 * block carries `data-review`. Unreadable input gives no links.
 */
export function embeddedMcqReviewIds(description: unknown): string[] {
  if (typeof description !== 'string' || !description.includes('mcq')) {
    return [];
  }
  const ids = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === 'string' && value && value.length <= MAX_KEY) {
      ids.add(value);
    }
  };
  let doc: unknown = null;
  let html = description;
  try {
    const parsed = JSON.parse(description);
    if (parsed && typeof parsed === 'object') {
      doc = (parsed as Record<string, unknown>).doc ?? null;
      const envelopeHtml = (parsed as Record<string, unknown>).html;
      html = typeof envelopeHtml === 'string' ? envelopeHtml : '';
    }
  } catch {
    // plain HTML
  }
  // Bounded work: a lesson body is admin content, but a broken or huge one
  // must never slow down or fail the learner's whole chapter request.
  const MAX_NODES = 100_000;
  if (doc) {
    const stack: unknown[] = [doc];
    let visited = 0;
    while (stack.length && visited++ < MAX_NODES) {
      const node = asRecord(stack.pop());
      if (!node) continue;
      if (node.type === 'mcq') add(asRecord(node.attrs)?.review);
      if (Array.isArray(node.content)) {
        // A loop, not push(...content): spreading a huge array overflows.
        for (const child of node.content) stack.push(child);
      }
    }
    return [...ids];
  }
  // Walk the opening <div ...> tags with indexOf, one pass over the text: a
  // regex with [^>]* rescans to the end for every unclosed tag (quadratic).
  const lower = html.toLowerCase();
  let from = 0;
  let seen = 0;
  while (seen++ < MAX_NODES) {
    const start = lower.indexOf('<div', from);
    if (start < 0) break;
    const end = lower.indexOf('>', start);
    if (end < 0) break; // no tag closes after this point
    const tag = html.slice(start, end + 1);
    from = end + 1;
    if (!/data-type="mcq"/i.test(tag)) continue;
    add(/data-review="([^"]+)"/i.exec(tag)?.[1]);
  }
  return [...ids];
}

/** {@link embeddedMcqReviewIds}, but a body it can't read gives no links
 *  instead of failing the learner's request. */
export function safeEmbeddedMcqReviewIds(description: unknown): string[] {
  try {
    return embeddedMcqReviewIds(description);
  } catch {
    return [];
  }
}

/** The lessons a learner page needs to label feedback links, by id. */
export type SectionReviewLessons = Record<string, ReviewLesson>;
