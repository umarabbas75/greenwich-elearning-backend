import { QuestionType } from '@prisma/client';

/**
 * The 7 auto-gradable question types chapter quizzes support. Deliberately
 * excludes SHORT_ANSWER and LONG_ANSWER (the Assessment feature's 2 manual-
 * grading types) — a chapter quiz must remain fully automated.
 * See docs/quiz-question-types-backend-handoff.md.
 */
export const QUIZ_QUESTION_TYPES = [
  QuestionType.SINGLE_CHOICE,
  QuestionType.MULTIPLE_CHOICE,
  QuestionType.TRUE_FALSE,
  QuestionType.FILL_IN_THE_BLANK,
  QuestionType.ORDERING,
  QuestionType.MATCHING,
  QuestionType.VISUAL_ACTIVITY,
] as const;

export type QuizQuestionType = (typeof QUIZ_QUESTION_TYPES)[number];

/**
 * The right option ids of a VISUAL_ACTIVITY question. Assessment questions
 * mark them as `options[].isCorrect`; chapter quizzes built in the admin quiz
 * form store `correctOptionIds` instead (like MULTIPLE_CHOICE). Reading only
 * the first shape graded every form-built visual quiz question 0, so both
 * are honoured.
 */
export function visualActivityCorrectIds(content: any): Set<string> {
  const ids = new Set<string>();
  for (const option of Array.isArray(content?.options) ? content.options : []) {
    if (option?.isCorrect && typeof option.id === 'string') ids.add(option.id);
  }
  for (const id of Array.isArray(content?.correctOptionIds)
    ? content.correctOptionIds
    : []) {
    if (typeof id === 'string') ids.add(id);
  }
  return ids;
}

/**
 * Shared auto-grading for a single question, one content/answer pair at a
 * time. Extracted from CourseAssessmentService._calculateAutoScore so chapter
 * quizzes and the Assessment feature grade identically (see the "Recommendation:
 * Code Reuse with Assessment Module" section of the quiz multi-type handoff doc).
 *
 * Returns a score in [0, maxMarks], or null when the type has no auto-grading
 * (SHORT_ANSWER / LONG_ANSWER — not reachable for quizzes, which never carry
 * those types, but kept here so this stays a drop-in replacement for the
 * assessment's version).
 */
export function calculateAutoScore(
  type: QuestionType,
  content: any,
  answer: any,
  maxMarks: number,
): number | null {
  if (!answer) return null;

  switch (type) {
    case QuestionType.SINGLE_CHOICE:
      return answer.selectedOptionId === content.correctOptionId ? maxMarks : 0;

    case QuestionType.TRUE_FALSE:
      return answer.answer === content.correctAnswer ? maxMarks : 0;

    case QuestionType.FILL_IN_THE_BLANK:
      return (answer.selectedWord ?? '').toLowerCase().trim() ===
        (content.correctAnswer ?? '').toLowerCase().trim()
        ? maxMarks
        : 0;

    case QuestionType.MULTIPLE_CHOICE: {
      const correct: Set<string> = new Set(content.correctOptionIds ?? []);
      const selected: Set<string> = new Set(answer.selectedOptionIds ?? []);
      const intersection = [...correct].filter((x) => selected.has(x)).length;
      const union = new Set([...correct, ...selected]).size;
      return union === 0 ? 0 : (intersection / union) * maxMarks;
    }

    case QuestionType.VISUAL_ACTIVITY: {
      const correct = visualActivityCorrectIds(content);
      const selected: Set<string> = new Set(answer.selectedOptionIds ?? []);
      if (correct.size === 1 && !content.allowMultiple) {
        const [onlyCorrect] = correct;
        return selected.has(onlyCorrect) && selected.size === 1 ? maxMarks : 0;
      }
      const intersection = [...correct].filter((x) => selected.has(x)).length;
      const union = new Set([...correct, ...selected]).size;
      return union === 0 ? 0 : (intersection / union) * maxMarks;
    }

    case QuestionType.ORDERING: {
      const correct: string[] = content.correctOrder ?? [];
      const given: string[] = answer.orderedIds ?? [];
      const matches = correct.filter((id, idx) => given[idx] === id).length;
      return correct.length === 0 ? 0 : (matches / correct.length) * maxMarks;
    }

    case QuestionType.MATCHING: {
      const pairs: Array<{ id: string }> = content.pairs ?? [];
      const givenPairs: Array<{ leftId: string; rightId: string }> =
        answer.pairs ?? [];
      // Each of the question's pairs counts once, by what its left item was
      // matched to. Counting the submitted pairs let a hand-made answer
      // (repeated or made-up ids matched to themselves) score above full
      // marks and pass a quiz or an assessment on its own.
      const correct = pairs.filter(
        (pair) =>
          givenPairs.find((gp) => gp?.leftId === pair.id)?.rightId === pair.id,
      ).length;
      return pairs.length === 0 ? 0 : (correct / pairs.length) * maxMarks;
    }

    case QuestionType.SHORT_ANSWER:
    case QuestionType.LONG_ANSWER:
      return null;

    default:
      return null;
  }
}

/** FNV-1a: a 32-bit hash, to seed {@link scrambled}. */
function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * `list` in a scrambled order that is the same on every request (seeded by
 * the ids), so a question does not reshuffle each time the page reloads.
 * With 3+ items it is never `answer`, the order that is the right answer:
 * the learner must not start from it. (Two items are left to the shuffle:
 * "never the answer" would make the other order the answer.)
 */
export function scrambled<T>(
  list: T[],
  idOf: (item: T) => string,
  answer: string[],
): T[] {
  const out = [...list];
  let seed = hash32(out.map(idOf).join('\u0000'));
  const random = () => {
    // mulberry32
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  const isAnswer =
    out.length === answer.length &&
    out.every((item, i) => idOf(item) === answer[i]);
  if (out.length >= 3 && isAnswer) out.push(out.shift() as T);
  return out;
}

/**
 * Strips correct-answer fields from one question's content before it is sent
 * to a student — extracted from CourseAssessmentService._stripCorrectAnswers'
 * per-snapshot sanitization so it can be shared with chapter quizzes. Never
 * mutates the input.
 *
 * It also hides answers carried by ORDER: ORDERING items are saved in the
 * right order (the admin types them in that order) and MATCHING's right-hand
 * side lines up with the left, so both are sent scrambled.
 */
export function stripCorrectAnswerFields(content: any): any {
  if (!content) return content;
  const sanitized = { ...content };
  if (Array.isArray(sanitized.items) && sanitized.items.length > 1) {
    const rightOrder: string[] = Array.isArray(content.correctOrder)
      ? content.correctOrder
      : sanitized.items.map((item: any) => item?.id);
    sanitized.items = scrambled(
      sanitized.items,
      (item: any) => String(item?.id),
      rightOrder.map(String),
    );
  }
  delete sanitized.correctOptionId;
  delete sanitized.correctOptionIds;
  delete sanitized.correctAnswer;
  delete sanitized.correctOrder;
  if (sanitized.pairs) {
    sanitized.categories = scrambled(
      sanitized.pairs.map((p: any) => ({ id: p.id, text: p.right })),
      (category: any) => String(category.id),
      sanitized.pairs.map((p: any) => String(p.id)),
    );
    sanitized.pairs = sanitized.pairs.map((p: any) => ({
      id: p.id,
      left: p.left,
    }));
  }
  if (sanitized.options) {
    sanitized.options = sanitized.options.map((o: any) => ({
      id: o.id,
      text: o.text,
    }));
  }
  return sanitized;
}
