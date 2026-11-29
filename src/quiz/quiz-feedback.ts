import { BadRequestException } from '@nestjs/common';
import { Prisma, QuestionType } from '@prisma/client';
import {
  calculateAutoScore,
  visualActivityCorrectIds,
} from '../utils/question-grading';
import { assertNoInlineBase64 } from '../utils/reject-inline-base64';

/**
 * Developmental feedback on a chapter quiz question: after answering, the
 * learner is told WHY their answer is right or wrong and can be sent to a
 * lesson to review. This is more than a correct/incorrect flag.
 *
 * Stored on `Quiz.feedback` as {@link QuizFeedback}. It is only ever sent to
 * a learner for a question they have already answered (checkQuiz, and
 * answered rows of getAllAssignQuizzes).
 *
 * It NEVER reveals the right answer: learners can retake the quiz, and a
 * retake is pointless if the first attempt gave the answers away. A learner
 * is told about what they picked (right or wrong, and why), never about what
 * they did not pick. The right answers ({@link answerKeyLabels}) are shown
 * only once the learner has passed, when no retake is left.
 */

/** One piece of feedback: rich text and/or a lesson to review. Both optional. */
export type FeedbackEntry = {
  /** Rich text from the lesson (Tiptap) editor: its JSON envelope, or HTML. */
  text?: string;
  /** Lesson to review, per course: courseId -> sectionId. A bank quiz can be
   *  used in several courses, and the lesson has to be one of the learner's
   *  own course, so each course gets its own pick. */
  review?: Record<string, string>;
};

export type QuizFeedback = {
  /** Per answer option, right or wrong, keyed like the learner's answer:
   *  legacy MCQ by option text, SINGLE/MULTIPLE_CHOICE and VISUAL_ACTIVITY by
   *  option id, TRUE_FALSE by "true"/"false", FILL_IN_THE_BLANK by word. */
  options?: Record<string, FeedbackEntry>;
  /** Whole question, shown with every right answer (after the picked
   *  options' feedback). The only feedback of ORDERING / MATCHING. */
  correct?: FeedbackEntry;
  /** Whole question, shown with every wrong or partly right answer (after
   *  the picked options' feedback): the key point and a lesson to review.
   *  It must not name the right answer (the admin form warns when it does). */
  incorrect?: FeedbackEntry;
};

/** A lesson a learner can be sent to, resolved for their course. */
export type ReviewLesson = {
  sectionId: string;
  title: string;
  chapterId: string;
  chapterTitle: string;
  moduleId: string;
};

/** What a learner gets back for one answered question. */
export type LearnerQuizFeedback = {
  /**
   * Feedback blocks to show. For an option the learner picked, `option` is
   * its label and `isCorrect` whether that option is a right one; a
   * whole-question block has `option: null` and `isCorrect: null`. `text` is
   * rich text (null when only a lesson was set); `review` is null when no
   * lesson was set or it is not in the learner's course. Empty when the
   * admin has written nothing for this outcome.
   */
  explanations: Array<{
    option: string | null;
    isCorrect: boolean | null;
    text: string | null;
    review: ReviewLesson | null;
  }>;
  /** Labels of the options the learner picked. Empty for ORDERING /
   *  MATCHING (see answerItems). */
  selected: string[];
  /**
   * The learner's answer item by item, each marked right or wrong: the
   * options they picked, their order (ORDERING, "1. …") or their matches
   * (MATCHING, "left → right"). It marks THEIR answer only and never reveals
   * the right one. `isCorrect` is null when the answer key was edited after
   * they answered.
   *
   * Nothing is said about options they did not pick, not even how many right
   * ones they missed: a learner who picked only wrong options would then know
   * whether every option left is right.
   *
   * A picked option also carries `key`, the option as their answer refers to
   * it (option id, legacy option text, "true"/"false" or the word), so the
   * page can mark that option on the question itself. ORDERING / MATCHING
   * items have no key.
   */
  answerItems: Array<{
    label: string;
    isCorrect: boolean | null;
    key?: string;
  }>;
  /**
   * The learner ticked every option of a multi-select question whose
   * options are not all right: a guess ({@link tickedEveryOption}). It
   * scores 0 and none of their picks is marked or explained.
   */
  guessed: boolean;
};

/** Rich text plus Tiptap's JSON doc is verbose; this is a sanity cap only. */
const MAX_TEXT = 100_000;
/** Course and lesson ids. */
const MAX_KEY = 1000;
/** Option keys: a legacy MCQ option is keyed by its full text. */
const MAX_OPTION_KEY = 20_000;

/** HTML of a stored rich-text value: the lesson editor saves a JSON
 *  envelope carrying `html`; older/plain values are HTML or text already. */
function richTextHtml(value: string): string {
  try {
    const parsed = JSON.parse(value);
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.html === 'string'
    ) {
      return parsed.html;
    }
  } catch {
    // not JSON: plain HTML or text
  }
  return value;
}

/** True when rich text shows nothing: no words and no media. The editor
 *  saves an empty paragraph as a non-empty string, so length is not enough. */
export function isRichTextEmpty(value: string | null | undefined): boolean {
  if (!value || !value.trim()) return true;
  const html = richTextHtml(value);
  if (/<(img|iframe|video|audio)\b/i.test(html)) return false;
  const text = html
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;|&#160;|&#xa0;|\u00a0/gi, ' ')
    .trim();
  return text.length === 0;
}

/** Admin rich text -> what is stored: rejects inline images and non-text,
 *  and drops an empty editor. Shared with lesson activity feedback. */
export function cleanText(
  value: unknown,
  field: string,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new BadRequestException(`${field} must be text`);
  }
  if (value.length > MAX_TEXT) {
    throw new BadRequestException(`${field} is too long`);
  }
  // Same rule as lesson content: images are uploaded, never inlined.
  assertNoInlineBase64(value, field);
  return isRichTextEmpty(value) ? undefined : value.trim();
}

function cleanReview(
  value: unknown,
  field: string,
): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestException(`${field} must be an object`);
  }
  const out: Record<string, string> = {};
  for (const [courseId, sectionId] of Object.entries(
    value as Record<string, unknown>,
  )) {
    if (!courseId || courseId.length > MAX_KEY) continue;
    if (sectionId === null || sectionId === undefined || sectionId === '') {
      continue;
    }
    if (typeof sectionId !== 'string' || sectionId.length > MAX_KEY) {
      throw new BadRequestException(`${field} must map a course to a lesson`);
    }
    out[courseId] = sectionId;
  }
  return Object.keys(out).length ? out : undefined;
}

function cleanEntry(raw: unknown, field: string): FeedbackEntry | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException(`${field} must be an object`);
  }
  const input = raw as Record<string, unknown>;
  const entry: FeedbackEntry = {};
  const text = cleanText(input.text, `${field}.text`);
  const review = cleanReview(input.review, `${field}.review`);
  if (text) entry.text = text;
  if (review) entry.review = review;
  return Object.keys(entry).length ? entry : undefined;
}

/**
 * Admin input -> what is stored. Drops empty text (an empty editor) and
 * empty entries; returns `Prisma.DbNull` when nothing is left, so clearing
 * every field clears the column. `undefined` = the request did not touch it.
 */
export function normalizeQuizFeedback(
  raw: unknown,
): QuizFeedback | typeof Prisma.DbNull | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return Prisma.DbNull;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('feedback must be an object');
  }
  const input = raw as Record<string, unknown>;
  const feedback: QuizFeedback = {};

  if (input.options !== undefined && input.options !== null) {
    if (typeof input.options !== 'object' || Array.isArray(input.options)) {
      throw new BadRequestException('feedback.options must be an object');
    }
    const options: Record<string, FeedbackEntry> = {};
    for (const [key, value] of Object.entries(
      input.options as Record<string, unknown>,
    )) {
      if (!key) continue;
      // Never drop an admin's feedback silently.
      if (key.length > MAX_OPTION_KEY) {
        throw new BadRequestException(
          'An answer option is too long to attach feedback to',
        );
      }
      const entry = cleanEntry(value, 'feedback.options');
      if (entry) options[key] = entry;
    }
    if (Object.keys(options).length) feedback.options = options;
  }
  const correct = cleanEntry(input.correct, 'feedback.correct');
  const incorrect = cleanEntry(input.incorrect, 'feedback.incorrect');
  if (correct) feedback.correct = correct;
  if (incorrect) feedback.incorrect = incorrect;

  return Object.keys(feedback).length ? feedback : Prisma.DbNull;
}

/** Every (courseId, sectionId) lesson link in stored feedback. */
export function reviewLinks(
  feedback: QuizFeedback,
): Array<{ courseId: string; sectionId: string }> {
  const entries = [
    ...Object.values(feedback.options ?? {}),
    feedback.correct,
    feedback.incorrect,
  ];
  const links: Array<{ courseId: string; sectionId: string }> = [];
  for (const entry of entries) {
    for (const [courseId, sectionId] of Object.entries(entry?.review ?? {})) {
      links.push({ courseId, sectionId });
    }
  }
  return links;
}

function asEntry(value: unknown): FeedbackEntry | undefined {
  if (typeof value === 'string') return value ? { text: value } : undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const entry: FeedbackEntry = {};
  if (typeof raw.text === 'string') entry.text = raw.text;
  if (raw.review && typeof raw.review === 'object') {
    const review: Record<string, string> = {};
    for (const [courseId, sectionId] of Object.entries(
      raw.review as Record<string, unknown>,
    )) {
      if (typeof sectionId === 'string' && sectionId) {
        review[courseId] = sectionId;
      }
    }
    entry.review = review;
  }
  return entry;
}

/** Feedback with only the lesson links `keep` accepts (entries left empty
 *  are dropped by normalizeQuizFeedback afterwards). */
export function filterReviewLinks(
  feedback: QuizFeedback,
  keep: (courseId: string, sectionId: string) => boolean,
): QuizFeedback {
  const filter = (entry: FeedbackEntry | undefined) =>
    entry && {
      ...entry,
      review: Object.fromEntries(
        Object.entries(entry.review ?? {}).filter(([courseId, sectionId]) =>
          keep(courseId, sectionId),
        ),
      ),
    };
  return {
    options: Object.fromEntries(
      Object.entries(feedback.options ?? {}).map(([key, entry]) => [
        key,
        filter(entry),
      ]),
    ),
    correct: filter(feedback.correct),
    incorrect: filter(feedback.incorrect),
  };
}

/** Stored JSON -> typed feedback, tolerating anything malformed. */
export function readQuizFeedback(value: unknown): QuizFeedback {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const options: Record<string, FeedbackEntry> = {};
  if (raw.options && typeof raw.options === 'object') {
    for (const [key, entry] of Object.entries(
      raw.options as Record<string, unknown>,
    )) {
      const parsed = asEntry(entry);
      if (parsed) options[key] = parsed;
    }
  }
  return {
    options,
    correct: asEntry(raw.correct),
    incorrect: asEntry(raw.incorrect),
  };
}

type GradableQuiz = {
  type: QuestionType | null;
  answer?: string | null;
  content?: unknown;
  feedback?: unknown;
};

type StoredAnswer = {
  answer?: string | null;
  studentAnswer?: unknown;
};

/** One option the learner picked: its feedback key, label, and whether it is
 *  a correct option. */
type PickedOption = { key: string; label: string; isCorrect: boolean };

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}

/** The options a learner picked, per question type. ORDERING and MATCHING
 *  have no options to pick, so they return []. */
function pickedOptions(
  quiz: GradableQuiz,
  stored: StoredAnswer,
): PickedOption[] {
  if (!quiz.type) {
    const chosen = stored.answer;
    if (!chosen) return [];
    return [{ key: chosen, label: chosen, isCorrect: chosen === quiz.answer }];
  }

  const content = asRecord(quiz.content);
  const studentAnswer = asRecord(stored.studentAnswer);
  const options: Array<{ id: string; text: string }> = Array.isArray(
    content.options,
  )
    ? content.options
    : [];
  const labelOf = (id: string) => options.find((o) => o?.id === id)?.text ?? id;

  switch (quiz.type) {
    case QuestionType.SINGLE_CHOICE: {
      const id = studentAnswer.selectedOptionId;
      if (typeof id !== 'string') return [];
      return [
        {
          key: id,
          label: labelOf(id),
          isCorrect: id === content.correctOptionId,
        },
      ];
    }
    case QuestionType.MULTIPLE_CHOICE:
    case QuestionType.VISUAL_ACTIVITY: {
      const ids: unknown[] = Array.isArray(studentAnswer.selectedOptionIds)
        ? studentAnswer.selectedOptionIds
        : [];
      // Same right-answer set the grader uses (question-grading.ts).
      const correctIds: unknown[] =
        quiz.type === QuestionType.VISUAL_ACTIVITY
          ? [...visualActivityCorrectIds(content)]
          : Array.isArray(content.correctOptionIds)
            ? content.correctOptionIds
            : [];
      return ids
        .filter((id): id is string => typeof id === 'string')
        .map((id) => ({
          key: id,
          label: labelOf(id),
          isCorrect: correctIds.includes(id),
        }));
    }
    case QuestionType.TRUE_FALSE: {
      if (typeof studentAnswer.answer !== 'boolean') return [];
      return [
        {
          key: String(studentAnswer.answer),
          label: studentAnswer.answer ? 'True' : 'False',
          isCorrect: studentAnswer.answer === content.correctAnswer,
        },
      ];
    }
    case QuestionType.FILL_IN_THE_BLANK: {
      const word = studentAnswer.selectedWord;
      if (typeof word !== 'string' || !word) return [];
      const correct =
        typeof content.correctAnswer === 'string' &&
        word.trim().toLowerCase() ===
          content.correctAnswer.trim().toLowerCase();
      return [{ key: word, label: word, isCorrect: correct }];
    }
    default:
      return [];
  }
}

/** Option entry lookup (own keys only). A fill-in word is matched
 *  case-insensitively, as the grader does; option ids and texts exactly. */
function entryFor(
  options: Record<string, FeedbackEntry> | undefined,
  key: string,
  caseInsensitive: boolean,
): FeedbackEntry | undefined {
  if (!options) return undefined;
  if (Object.prototype.hasOwnProperty.call(options, key)) return options[key];
  if (!caseInsensitive) return undefined;
  const lower = key.trim().toLowerCase();
  const match = Object.keys(options).find(
    (k) => k.trim().toLowerCase() === lower,
  );
  return match ? options[match] : undefined;
}

/**
 * The lesson ids a learner in `courseId` could be sent to by this quiz's
 * feedback. Load these (QuizService.loadReviewLessons) before resolving.
 */
export function reviewSectionIdsForCourse(
  quizFeedback: unknown,
  courseId: string,
): string[] {
  return reviewLinks(readQuizFeedback(quizFeedback))
    .filter((link) => link.courseId === courseId)
    .map((link) => link.sectionId);
}

/**
 * The feedback a learner in `courseId` sees for their stored answer to
 * `quiz`. Only call this for a question the learner has answered.
 * `lessons` holds the review lessons that exist in that course; a link to
 * anything else is dropped.
 */
export function resolveLearnerFeedback(
  quiz: GradableQuiz,
  stored: StoredAnswer,
  isAnswerCorrect: boolean,
  courseId: string | null,
  lessons: Map<string, ReviewLesson>,
): LearnerQuizFeedback {
  const feedback = readQuizFeedback(quiz.feedback);
  // If the answer key was edited after the learner answered, the per-option
  // feedback (written for the current key) can contradict their grade, e.g.
  // "Correct" next to "why this option is wrong". Then only the whole-question
  // feedback for the grade they got is shown.
  const keyChanged = gradeNow(quiz, stored) !== isAnswerCorrect;
  // Every option ticked: marking each pick would hand over the whole key.
  const guessed = tickedEveryOption(quiz, stored.studentAnswer);
  const picks = keyChanged || guessed ? [] : pickedOptions(quiz, stored);
  // A one-answer question's pick is right exactly when the stored grade says
  // so. Same single-answer rule as the grader: a visual question is one only
  // with exactly one right option and allowMultiple off.
  const multiSelect =
    quiz.type === QuestionType.MULTIPLE_CHOICE ||
    (quiz.type === QuestionType.VISUAL_ACTIVITY &&
      (Boolean(asRecord(quiz.content).allowMultiple) ||
        visualActivityCorrectIds(quiz.content).size !== 1));
  if (!multiSelect && picks.length === 1) picks[0].isCorrect = isAnswerCorrect;

  const lessonFor = (entry: FeedbackEntry | undefined) => {
    const sectionId = courseId ? entry?.review?.[courseId] : undefined;
    return (sectionId && lessons.get(sectionId)) || null;
  };
  const block = (
    entry: FeedbackEntry | undefined,
    option: string | null,
    isCorrect: boolean | null,
  ) => {
    const text =
      entry?.text && !isRichTextEmpty(entry.text) ? entry.text : null;
    const review = lessonFor(entry);
    return text || review ? { option, isCorrect, text, review } : null;
  };

  // Feedback for each option the learner picked (a right one explains why
  // it is right, a wrong one why it is wrong)…
  const fillIn = quiz.type === QuestionType.FILL_IN_THE_BLANK;
  const explanations = picks
    .map((pick) =>
      block(
        entryFor(feedback.options, pick.key, fillIn),
        pick.label,
        pick.isCorrect,
      ),
    )
    .filter((b): b is NonNullable<typeof b> => b !== null);

  // …then the whole-question feedback for the outcome, with every right or
  // every wrong answer: for a wrong one, the key point and a lesson to
  // review; for ORDERING / MATCHING it is the only feedback.
  const general = block(
    isAnswerCorrect ? feedback.correct : feedback.incorrect,
    null,
    null,
  );
  if (general) explanations.push(general);

  const allPicks = keyChanged || guessed ? pickedOptions(quiz, stored) : picks;
  const items =
    quiz.type === QuestionType.ORDERING
      ? orderingItems(quiz.content, stored.studentAnswer)
      : quiz.type === QuestionType.MATCHING
        ? matchingItems(quiz.content, stored.studentAnswer)
        : allPicks.map((p) => ({
            label: p.label,
            isCorrect: p.isCorrect,
            key: p.key,
          }));

  return {
    explanations,
    selected: allPicks.map((p) => p.label),
    answerItems:
      keyChanged || guessed
        ? items.map((item) => ({ ...item, isCorrect: null }))
        : items,
    guessed,
  };
}

/**
 * The learner ticked EVERY option of a multi-select question (multiple
 * choice or visual) whose options are not all right. That is a guess, not
 * an answer: marking each pick right or wrong would show them the whole
 * answer key, to use on a retake. So it scores 0 and the picks are not
 * marked (checkQuiz and {@link resolveLearnerFeedback}). If every option is
 * right, ticking them all is the right answer and is graded as usual.
 * Chapter quizzes only; final assessments keep their own grading.
 */
export function tickedEveryOption(
  quiz: GradableQuiz,
  studentAnswer: unknown,
): boolean {
  if (
    quiz.type !== QuestionType.MULTIPLE_CHOICE &&
    quiz.type !== QuestionType.VISUAL_ACTIVITY
  ) {
    return false;
  }
  const content = asRecord(quiz.content);
  const optionIds = (Array.isArray(content.options) ? content.options : [])
    .map((option) => asRecord(option).id)
    .filter((id): id is string => typeof id === 'string');
  if (optionIds.length < 2) return false;
  const given = asRecord(studentAnswer).selectedOptionIds;
  const picked = new Set(Array.isArray(given) ? given : []);
  if (!optionIds.every((id) => picked.has(id))) return false;
  const right: Set<unknown> =
    quiz.type === QuestionType.VISUAL_ACTIVITY
      ? visualActivityCorrectIds(content)
      : new Set(
          Array.isArray(content.correctOptionIds)
            ? content.correctOptionIds
            : [],
        );
  return !optionIds.every((id) => right.has(id));
}

/** ORDERING: the learner's order, each item marked in the right place or not. */
function orderingItems(
  rawContent: unknown,
  rawAnswer: unknown,
): Array<{ label: string; isCorrect: boolean }> {
  const content = asRecord(rawContent);
  const items: unknown[] = Array.isArray(content.items) ? content.items : [];
  const correctOrder: unknown[] = Array.isArray(content.correctOrder)
    ? content.correctOrder
    : [];
  const orderedIds: unknown[] = Array.isArray(asRecord(rawAnswer).orderedIds)
    ? (asRecord(rawAnswer).orderedIds as unknown[])
    : [];
  const textOf = (id: unknown) => {
    const item = items.find((i) => asRecord(i).id === id);
    return item ? String(asRecord(item).text ?? '') : String(id);
  };
  return orderedIds.map((id, index) => ({
    label: `${index + 1}. ${textOf(id)}`,
    isCorrect: correctOrder[index] === id,
  }));
}

/** MATCHING: each left item with what the learner matched it to, marked. */
function matchingItems(
  rawContent: unknown,
  rawAnswer: unknown,
): Array<{ label: string; isCorrect: boolean }> {
  const pairs = (
    Array.isArray(asRecord(rawContent).pairs)
      ? (asRecord(rawContent).pairs as unknown[])
      : []
  ).map(asRecord);
  const given = (
    Array.isArray(asRecord(rawAnswer).pairs)
      ? (asRecord(rawAnswer).pairs as unknown[])
      : []
  ).map(asRecord);
  return pairs.map((pair) => {
    const match = given.find((g) => g.leftId === pair.id);
    const chosen = match
      ? pairs.find((p) => p.id === match.rightId)
      : undefined;
    return {
      label: `${String(pair.left ?? '')} → ${
        chosen ? String(chosen.right ?? '') : 'not matched'
      }`,
      isCorrect: Boolean(match) && match!.rightId === pair.id,
    };
  });
}

/**
 * The right answer, as labels a learner can read: the right option(s), the
 * right word, True/False, the right order ("1. …") or the right matches
 * ("left → right"). Only for a learner who has PASSED the chapter quiz (they
 * cannot retake it), on the results summary. [] when the key is missing.
 */
export function answerKeyLabels(quiz: GradableQuiz): string[] {
  if (!quiz.type) return quiz.answer ? [quiz.answer] : [];
  const content = asRecord(quiz.content);
  const options = (Array.isArray(content.options) ? content.options : []).map(
    asRecord,
  );
  const optionTexts = (isRight: (id: unknown) => boolean) =>
    options.filter((o) => isRight(o.id)).map((o) => String(o.text ?? ''));

  switch (quiz.type) {
    case QuestionType.SINGLE_CHOICE:
      return optionTexts((id) => id === content.correctOptionId);
    case QuestionType.MULTIPLE_CHOICE: {
      const right: unknown[] = Array.isArray(content.correctOptionIds)
        ? content.correctOptionIds
        : [];
      return optionTexts((id) => right.includes(id));
    }
    case QuestionType.VISUAL_ACTIVITY: {
      const right = visualActivityCorrectIds(content);
      return optionTexts((id) => typeof id === 'string' && right.has(id));
    }
    case QuestionType.TRUE_FALSE:
      return typeof content.correctAnswer === 'boolean'
        ? [content.correctAnswer ? 'True' : 'False']
        : [];
    case QuestionType.FILL_IN_THE_BLANK: {
      if (typeof content.correctAnswer !== 'string') return [];
      const right = content.correctAnswer.trim();
      if (!right) return [];
      // The word as the word bank spells it (graded case-insensitively).
      const words: unknown[] = Array.isArray(content.wordBank)
        ? content.wordBank
        : [];
      const asListed = words.find(
        (w) =>
          typeof w === 'string' &&
          w.trim().toLowerCase() === right.toLowerCase(),
      );
      return [typeof asListed === 'string' ? asListed.trim() : right];
    }
    case QuestionType.ORDERING: {
      const items = (Array.isArray(content.items) ? content.items : []).map(
        asRecord,
      );
      const order: unknown[] = Array.isArray(content.correctOrder)
        ? content.correctOrder
        : [];
      return order
        .map((id) => items.find((item) => item.id === id))
        .filter((item): item is Record<string, any> => Boolean(item))
        .map((item, index) => `${index + 1}. ${String(item.text ?? '')}`);
    }
    case QuestionType.MATCHING:
      return (Array.isArray(content.pairs) ? content.pairs : [])
        .map(asRecord)
        .map(
          (pair) => `${String(pair.left ?? '')} → ${String(pair.right ?? '')}`,
        );
    default:
      return [];
  }
}

/** Whether the stored answer is fully right against the CURRENT answer key
 *  (the same grading checkQuiz does). */
function gradeNow(quiz: GradableQuiz, stored: StoredAnswer): boolean {
  if (!quiz.type) return Boolean(stored.answer) && stored.answer == quiz.answer;
  if (tickedEveryOption(quiz, stored.studentAnswer)) return false;
  const max = 1;
  try {
    const score = calculateAutoScore(
      quiz.type,
      asRecord(quiz.content),
      stored.studentAnswer,
      max,
    );
    return (score ?? 0) >= max;
  } catch {
    return false;
  }
}

/**
 * Same rule getAllAssignQuizzes uses for `userAnswered`: a typed quiz counts
 * as answered once `studentAnswer` is stored, a legacy one once `answer` is.
 * (A row written before a quiz was converted to a typed one is unanswered.)
 */
export function isStoredAnswerComplete(
  quiz: { type: QuestionType | null },
  stored: StoredAnswer | null | undefined,
): boolean {
  if (!stored) return false;
  return quiz.type ? stored.studentAnswer != null : Boolean(stored.answer);
}
