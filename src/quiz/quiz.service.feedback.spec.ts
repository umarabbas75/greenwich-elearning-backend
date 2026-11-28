import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma, QuestionType } from '@prisma/client';
import { CourseVersionService } from '../course-version/course-version.service';
import { CourseCompletionService } from '../course-completion/course-completion.service';
import { PrismaService } from '../prisma/prisma.service';
import { QuizService } from './quiz.service';
import {
  answerKeyLabels,
  isRichTextEmpty,
  normalizeQuizFeedback,
  resolveLearnerFeedback,
  type ReviewLesson,
  tickedEveryOption,
} from './quiz-feedback';

// Developmental feedback on chapter quiz questions: why an answer is right or
// wrong, per option, plus a lesson anywhere in the course to review. See
// src/quiz/quiz-feedback.ts.
jest.mock('../utils/chapter-progression', () => ({
  assertChapterAccessible: jest.fn().mockResolvedValue(undefined),
  enrichQuizProgressReport: jest.fn((x) => x),
  gradeChapterQuizFromStoredAnswers: jest.fn(),
  recordChapterAndModuleCompletionIfNeeded: jest
    .fn()
    .mockResolvedValue(undefined),
  resolveChapterQuizIds: jest.fn(),
  resolvePassingCriteria: jest.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const progression = require('../utils/chapter-progression');

/** What the lesson (Tiptap) editor saves: a JSON envelope carrying html. */
const rich = (html: string) =>
  JSON.stringify({ __greenwichEditor: 'tiptap', v: 1, doc: {}, html });

const EMPTY_EDITOR = rich('<p></p>');

const LESSON_1_1: ReviewLesson = {
  sectionId: 'sec-1-1',
  title: '1.1 Moral, legal and financial reasons',
  chapterId: 'ch-1',
  chapterTitle: 'Element 1',
  moduleId: 'mod-1',
};
const LESSON_2_3: ReviewLesson = {
  sectionId: 'sec-2-3',
  title: '2.3 Duty of care',
  chapterId: 'ch-2',
  chapterTitle: 'Element 2',
  moduleId: 'mod-1',
};
const LESSONS = new Map([
  [LESSON_1_1.sectionId, LESSON_1_1],
  [LESSON_2_3.sectionId, LESSON_2_3],
]);

const LEGACY_QUIZ = {
  id: 'quiz-1',
  question: 'What is a moral reason for managing health and safety?',
  options: [
    'a) Avoid prosecution',
    'b) Protect workers from harm',
    'c) Cut costs',
  ],
  answer: 'b) Protect workers from harm',
  type: null,
  content: null,
  feedback: {
    options: {
      'a) Avoid prosecution': {
        text: rich('<p>Avoiding prosecution is a <b>legal</b> reason.</p>'),
        review: { 'course-1': 'sec-1-1', 'course-test': 'sec-test' },
      },
      'b) Protect workers from harm': {
        text: rich('<p>Correct. Employers have a moral duty.</p>'),
        review: { 'course-1': 'sec-2-3' },
      },
      // A lesson only, no text.
      'c) Cut costs': { review: { 'course-1': 'sec-1-1' } },
    },
    incorrect: { text: rich('<p>Moral reasons are about people.</p>') },
  },
};

describe('quiz feedback — pure helpers', () => {
  describe('isRichTextEmpty', () => {
    it('treats an empty editor, blanks and &nbsp; as empty', () => {
      expect(isRichTextEmpty(EMPTY_EDITOR)).toBe(true);
      expect(isRichTextEmpty(rich('<p>&nbsp;</p>'))).toBe(true);
      expect(isRichTextEmpty('   ')).toBe(true);
      expect(isRichTextEmpty(null)).toBe(true);
    });
    it('keeps text, and media without text', () => {
      expect(isRichTextEmpty(rich('<p>Why</p>'))).toBe(false);
      expect(isRichTextEmpty(rich('<p><img src="x.png"></p>'))).toBe(false);
      expect(isRichTextEmpty('plain words')).toBe(false);
    });
  });

  describe('normalizeQuizFeedback', () => {
    it('drops empty editors, empty lesson picks and empty entries', () => {
      expect(
        normalizeQuizFeedback({
          options: {
            a: { text: rich('<p>Why a</p>'), review: { 'course-1': '' } },
            b: { text: EMPTY_EDITOR, review: { 'course-1': 'sec-1' } },
            c: { text: EMPTY_EDITOR, review: {} },
          },
          correct: { text: EMPTY_EDITOR },
          incorrect: null,
        }),
      ).toEqual({
        options: {
          a: { text: rich('<p>Why a</p>') },
          b: { review: { 'course-1': 'sec-1' } },
        },
      });
    });

    it('stores DbNull when nothing is left (clears the column)', () => {
      expect(normalizeQuizFeedback(null)).toBe(Prisma.DbNull);
      expect(
        normalizeQuizFeedback({ options: { a: { text: EMPTY_EDITOR } } }),
      ).toBe(Prisma.DbNull);
    });

    it('leaves feedback untouched when the request omits it', () => {
      expect(normalizeQuizFeedback(undefined)).toBeUndefined();
    });

    it('rejects inline base64 images, like lesson content', () => {
      expect(() =>
        normalizeQuizFeedback({
          options: {
            a: { text: rich('<p><img src="data:image/png;base64,AAAA"></p>') },
          },
        }),
      ).toThrow('inline base64 image');
    });

    it('keeps feedback for a long legacy option, and never drops one silently', () => {
      const longOption = 'x'.repeat(5000);
      expect(
        normalizeQuizFeedback({
          options: { [longOption]: { text: rich('<p>Why.</p>') } },
        }),
      ).toEqual({ options: { [longOption]: { text: rich('<p>Why.</p>') } } });
      expect(() =>
        normalizeQuizFeedback({
          options: { ['x'.repeat(20_001)]: { text: rich('<p>Why.</p>') } },
        }),
      ).toThrow('too long');
    });

    it('rejects malformed input', () => {
      expect(() =>
        normalizeQuizFeedback({ options: { a: { text: 5 } } }),
      ).toThrow('feedback.options.text must be text');
      expect(() => normalizeQuizFeedback({ options: ['x'] })).toThrow(
        'feedback.options must be an object',
      );
      expect(() =>
        normalizeQuizFeedback({ correct: { review: { c1: 7 } } }),
      ).toThrow('must map a course to a lesson');
    });
  });

  describe('resolveLearnerFeedback', () => {
    it('right answer: that option’s own text and lesson (any chapter)', () => {
      expect(
        resolveLearnerFeedback(
          LEGACY_QUIZ,
          { answer: 'b) Protect workers from harm' },
          true,
          'course-1',
          LESSONS,
        ),
      ).toEqual({
        explanations: [
          {
            option: 'b) Protect workers from harm',
            isCorrect: true,
            text: rich('<p>Correct. Employers have a moral duty.</p>'),
            review: LESSON_2_3,
          },
        ],
        selected: ['b) Protect workers from harm'],
        answerItems: [
          {
            label: 'b) Protect workers from harm',
            isCorrect: true,
            key: 'b) Protect workers from harm',
          },
        ],
        guessed: false,
      });
    });

    it('wrong answer: the picked option’s text, then the general wrong-answer text', () => {
      const result = resolveLearnerFeedback(
        LEGACY_QUIZ,
        { answer: 'a) Avoid prosecution' },
        false,
        'course-1',
        LESSONS,
      );
      expect(result.explanations).toEqual([
        {
          option: 'a) Avoid prosecution',
          isCorrect: false,
          text: rich('<p>Avoiding prosecution is a <b>legal</b> reason.</p>'),
          review: LESSON_1_1,
        },
        {
          option: null,
          isCorrect: null,
          text: rich('<p>Moral reasons are about people.</p>'),
          review: null,
        },
      ]);
      expect(result.answerItems).toEqual([
        {
          label: 'a) Avoid prosecution',
          isCorrect: false,
          key: 'a) Avoid prosecution',
        },
      ]);
    });

    it('an option with only a lesson still gives a block (no text)', () => {
      expect(
        resolveLearnerFeedback(
          LEGACY_QUIZ,
          { answer: 'c) Cut costs' },
          false,
          'course-1',
          LESSONS,
        ).explanations,
      ).toEqual([
        {
          option: 'c) Cut costs',
          isCorrect: false,
          text: null,
          review: LESSON_1_1,
        },
        expect.objectContaining({ option: null }),
      ]);
    });

    it('lesson links are per course: another course gets its own, or none', () => {
      const stored = { answer: 'a) Avoid prosecution' };
      // course-test's lesson is not among the loaded lessons -> no link,
      // text kept.
      const other = resolveLearnerFeedback(
        LEGACY_QUIZ,
        stored,
        false,
        'course-test',
        LESSONS,
      );
      expect(other.explanations[0].review).toBeNull();
      expect(other.explanations[0].text).toContain('legal');
      // No course at all (lookup failed): text only.
      expect(
        resolveLearnerFeedback(LEGACY_QUIZ, stored, false, null, LESSONS)
          .explanations[0].review,
      ).toBeNull();
    });

    it('falls back to the whole-question text when the picked option has none', () => {
      const quiz = {
        ...LEGACY_QUIZ,
        feedback: { ...LEGACY_QUIZ.feedback, options: {} },
      };
      expect(
        resolveLearnerFeedback(
          quiz,
          { answer: 'c) Cut costs' },
          false,
          'course-1',
          LESSONS,
        ).explanations,
      ).toEqual([
        {
          option: null,
          isCorrect: null,
          text: rich('<p>Moral reasons are about people.</p>'),
          review: null,
        },
      ]);
    });

    it('MULTIPLE_CHOICE: a block for every picked option, right and wrong', () => {
      const quiz = {
        type: QuestionType.MULTIPLE_CHOICE,
        content: {
          options: [
            { id: 'a', text: 'Moral' },
            { id: 'b', text: 'Cosmetic' },
            { id: 'c', text: 'Legal' },
          ],
          correctOptionIds: ['a', 'c'],
        },
        feedback: {
          options: {
            a: { text: rich('<p>Yes, moral.</p>') },
            b: { text: rich('<p>Not a reason.</p>') },
          },
        },
      };
      const result = resolveLearnerFeedback(
        quiz,
        { studentAnswer: { selectedOptionIds: ['a', 'b'] } },
        false,
        'course-1',
        LESSONS,
      );
      expect(result.explanations.map((e) => [e.option, e.isCorrect])).toEqual([
        ['Moral', true],
        ['Cosmetic', false],
      ]);
      expect(result.selected).toEqual(['Moral', 'Cosmetic']);
      expect(result.answerItems).toEqual([
        { label: 'Moral', isCorrect: true, key: 'a' },
        { label: 'Cosmetic', isCorrect: false, key: 'b' },
      ]);
    });

    it('MULTIPLE_CHOICE wrong pick explained AND a right option missed: the "not fully right" text is shown too', () => {
      const quiz = {
        type: QuestionType.MULTIPLE_CHOICE,
        content: {
          options: [
            { id: 'a', text: 'Moral' },
            { id: 'b', text: 'Cosmetic' },
            { id: 'c', text: 'Legal' },
          ],
          correctOptionIds: ['a', 'c'],
        },
        feedback: {
          options: { b: { text: rich('<p>Not a reason.</p>') } },
          incorrect: { text: rich('<p>Think about every kind of reason.</p>') },
        },
      };
      expect(
        resolveLearnerFeedback(
          quiz,
          { studentAnswer: { selectedOptionIds: ['a', 'b'] } },
          false,
          'course-1',
          LESSONS,
        ).explanations.map((e) => [e.option, e.text]),
      ).toEqual([
        ['Cosmetic', rich('<p>Not a reason.</p>')],
        [null, rich('<p>Think about every kind of reason.</p>')],
      ]);
    });

    it('MULTIPLE_CHOICE: marks only the picks, never anything about options not picked', () => {
      const quiz = {
        type: QuestionType.MULTIPLE_CHOICE,
        content: {
          options: ['Fuel', 'Heat', 'Oxygen', 'Chain', 'CO2', 'Smoke'].map(
            (t) => ({ id: t, text: t }),
          ),
          correctOptionIds: ['Fuel', 'Heat', 'Oxygen', 'Chain'],
        },
        feedback: null,
      };
      // Two wrong picks: a "you missed 4" count would tell them that every
      // option left is right. Nothing about the others is sent.
      const result = resolveLearnerFeedback(
        quiz,
        { studentAnswer: { selectedOptionIds: ['CO2', 'Smoke'] } },
        false,
        'course-1',
        LESSONS,
      );
      expect(result).toEqual({
        explanations: [],
        selected: ['CO2', 'Smoke'],
        answerItems: [
          { label: 'CO2', isCorrect: false, key: 'CO2' },
          { label: 'Smoke', isCorrect: false, key: 'Smoke' },
        ],
        guessed: false,
      });
      expect(JSON.stringify(result)).not.toMatch(/Fuel|Heat|Oxygen|Chain/);
    });

    describe('every option ticked (a guess)', () => {
      const FIRE = {
        type: QuestionType.MULTIPLE_CHOICE,
        content: {
          options: ['Fuel', 'Heat', 'Oxygen', 'Smoke'].map((t) => ({
            id: t,
            text: t,
          })),
          correctOptionIds: ['Fuel', 'Heat', 'Oxygen'],
        },
        feedback: {
          options: {
            Fuel: { text: rich('<p>Yes, fuel.</p>') },
            Smoke: { text: rich('<p>No, smoke is a product.</p>') },
          },
          incorrect: {
            text: rich('<p>Think about what a fire needs.</p>'),
            review: { 'course-1': 'sec-1-1' },
          },
        },
      };
      const all = { selectedOptionIds: ['Fuel', 'Heat', 'Oxygen', 'Smoke'] };

      it('marks and explains no pick, keeps the general text and lesson', () => {
        expect(tickedEveryOption(FIRE, all)).toBe(true);
        const result = resolveLearnerFeedback(
          FIRE,
          { studentAnswer: all },
          false,
          'course-1',
          LESSONS,
        );
        expect(result.guessed).toBe(true);
        expect(result.explanations).toEqual([
          {
            option: null,
            isCorrect: null,
            text: rich('<p>Think about what a fire needs.</p>'),
            review: LESSON_1_1,
          },
        ]);
        expect(result.answerItems.map((i) => i.isCorrect)).toEqual([
          null,
          null,
          null,
          null,
        ]);
        expect(JSON.stringify(result)).not.toContain('Yes, fuel');
      });

      it('is not a guess when one option is left out, or when every option is right', () => {
        expect(
          tickedEveryOption(FIRE, {
            selectedOptionIds: ['Fuel', 'Heat', 'Smoke'],
          }),
        ).toBe(false);
        expect(
          tickedEveryOption(
            {
              ...FIRE,
              content: {
                ...FIRE.content,
                correctOptionIds: ['Fuel', 'Heat', 'Oxygen', 'Smoke'],
              },
            },
            all,
          ),
        ).toBe(false);
      });

      it('visual questions too; other types never', () => {
        expect(
          tickedEveryOption(
            {
              type: QuestionType.VISUAL_ACTIVITY,
              content: {
                allowMultiple: true,
                options: [
                  { id: 'a', text: 'A', isCorrect: true },
                  { id: 'b', text: 'B' },
                ],
              },
            },
            { selectedOptionIds: ['a', 'b'] },
          ),
        ).toBe(true);
        expect(
          tickedEveryOption(
            { type: QuestionType.SINGLE_CHOICE, content: FIRE.content },
            all,
          ),
        ).toBe(false);
      });
    });

    it('TRUE_FALSE: keyed by "true"/"false"', () => {
      const quiz = {
        type: QuestionType.TRUE_FALSE,
        content: { correctAnswer: true },
        feedback: { options: { false: { text: rich('<p>It is true.</p>') } } },
      };
      expect(
        resolveLearnerFeedback(
          quiz,
          { studentAnswer: { answer: false } },
          false,
          'course-1',
          LESSONS,
        ).explanations[0],
      ).toMatchObject({ option: 'False', isCorrect: false });
    });

    it('FILL_IN_THE_BLANK: matches the word case-insensitively', () => {
      const quiz = {
        type: QuestionType.FILL_IN_THE_BLANK,
        content: { wordBank: ['Moral', 'Legal'], correctAnswer: 'Legal' },
        feedback: {
          options: { Moral: { text: rich('<p>Fines = legal.</p>') } },
        },
      };
      expect(
        resolveLearnerFeedback(
          quiz,
          { studentAnswer: { selectedWord: 'moral' } },
          false,
          'course-1',
          LESSONS,
        ).explanations[0],
      ).toMatchObject({ option: 'moral', isCorrect: false });
    });

    it('ORDERING: the whole-question text and lesson, and each item of the learner’s order marked', () => {
      const quiz = {
        type: QuestionType.ORDERING,
        content: {
          items: [
            { id: 'a', text: 'Make the area safe' },
            { id: 'b', text: 'Help the injured person' },
            { id: 'c', text: 'Report it' },
          ],
          correctOrder: ['a', 'b', 'c'],
        },
        feedback: {
          correct: { text: rich('<p>Well ordered.</p>') },
          incorrect: {
            text: rich('<p>Make it safe before you help.</p>'),
            review: { 'course-1': 'sec-2-3' },
          },
        },
      };
      expect(
        resolveLearnerFeedback(
          quiz,
          { studentAnswer: { orderedIds: ['a', 'c', 'b'] } },
          false,
          'course-1',
          LESSONS,
        ),
      ).toEqual({
        explanations: [
          {
            option: null,
            isCorrect: null,
            text: rich('<p>Make it safe before you help.</p>'),
            review: LESSON_2_3,
          },
        ],
        selected: [],
        // Which of THEIR positions are right; the right order is not sent.
        answerItems: [
          { label: '1. Make the area safe', isCorrect: true },
          { label: '2. Report it', isCorrect: false },
          { label: '3. Help the injured person', isCorrect: false },
        ],
        guessed: false,
      });
    });

    it('MATCHING: each left item with what the learner matched it to, marked', () => {
      const quiz = {
        type: QuestionType.MATCHING,
        content: {
          pairs: [
            { id: 'p1', left: 'Fire', right: 'Extinguisher' },
            { id: 'p2', left: 'Noise', right: 'Ear defenders' },
            { id: 'p3', left: 'Dust', right: 'Mask' },
          ],
        },
        feedback: { correct: { text: rich('<p>All matched.</p>') } },
      };
      const result = resolveLearnerFeedback(
        quiz,
        {
          studentAnswer: {
            pairs: [
              { leftId: 'p1', rightId: 'p1' },
              { leftId: 'p2', rightId: 'p3' },
            ],
          },
        },
        false,
        'course-1',
        LESSONS,
      );
      expect(result.answerItems).toEqual([
        { label: 'Fire → Extinguisher', isCorrect: true },
        { label: 'Noise → Mask', isCorrect: false },
        { label: 'Dust → not matched', isCorrect: false },
      ]);
      // No "when wrong" text written: nothing else to show.
      expect(result.explanations).toEqual([]);
    });

    it('MULTIPLE_CHOICE partly right (only right options picked): their blocks plus the "not fully right" text', () => {
      const quiz = {
        type: QuestionType.MULTIPLE_CHOICE,
        content: {
          options: [
            { id: 'a', text: 'Moral' },
            { id: 'c', text: 'Legal' },
          ],
          correctOptionIds: ['a', 'c'],
        },
        feedback: {
          options: { a: { text: rich('<p>Yes, moral.</p>') } },
          incorrect: { text: rich('<p>You missed one.</p>') },
        },
      };
      expect(
        resolveLearnerFeedback(
          quiz,
          { studentAnswer: { selectedOptionIds: ['a'] } },
          false,
          'course-1',
          LESSONS,
        ).explanations.map((e) => [e.option, e.isCorrect]),
      ).toEqual([
        ['Moral', true],
        [null, null],
      ]);
    });

    it('matches option keys exactly (only a fill-in word ignores case)', () => {
      const quiz = {
        type: QuestionType.SINGLE_CHOICE,
        content: {
          options: [
            { id: 'A', text: 'Upper' },
            { id: 'a', text: 'Lower' },
          ],
          correctOptionId: 'A',
        },
        feedback: { options: { A: { text: rich('<p>Upper is right</p>') } } },
      };
      expect(
        resolveLearnerFeedback(
          quiz,
          { studentAnswer: { selectedOptionId: 'a' } },
          false,
          'course-1',
          LESSONS,
        ).explanations,
      ).toEqual([]);
      expect(
        resolveLearnerFeedback(
          { ...LEGACY_QUIZ, feedback: { options: {} } },
          { answer: 'constructor' },
          false,
          'course-1',
          LESSONS,
        ).explanations,
      ).toEqual([]);
    });

    it('answer key edited after the learner answered: only the whole-question feedback for their grade', () => {
      // Graded wrong when 'a' was picked against key 'b'; the key is now 'a'.
      const quiz = { ...LEGACY_QUIZ, answer: 'a) Avoid prosecution' };
      const result = resolveLearnerFeedback(
        quiz,
        { answer: 'a) Avoid prosecution' },
        false,
        'course-1',
        LESSONS,
      );
      // Not "a is a legal reason" next to a now-right option.
      expect(result.explanations).toEqual([
        {
          option: null,
          isCorrect: null,
          text: LEGACY_QUIZ.feedback.incorrect.text,
          review: null,
        },
      ]);
      expect(result.selected).toEqual(['a) Avoid prosecution']);
    });

    it('MULTIPLE_CHOICE key edited after a right answer: no "wrong option" block under "Correct"', () => {
      const quiz = {
        type: QuestionType.MULTIPLE_CHOICE,
        content: {
          options: [
            { id: 'a', text: 'A' },
            { id: 'b', text: 'B' },
            { id: 'c', text: 'C' },
          ],
          correctOptionIds: ['a', 'c'], // was ['a', 'b'] when answered
        },
        feedback: {
          options: { b: { text: rich('<p>B is wrong.</p>') } },
          correct: { text: rich('<p>Well done.</p>') },
        },
      };
      const result = resolveLearnerFeedback(
        quiz,
        { studentAnswer: { selectedOptionIds: ['a', 'b'] } },
        true,
        'course-1',
        LESSONS,
      );
      expect(result.explanations.map((e) => [e.option, e.text])).toEqual([
        [null, rich('<p>Well done.</p>')],
      ]);
      expect(result.selected).toEqual(['A', 'B']);
      // Not marked against a key they were not graded on.
      expect(result.answerItems).toEqual([
        { label: 'A', isCorrect: null, key: 'a' },
        { label: 'B', isCorrect: null, key: 'b' },
      ]);
    });

    it('VISUAL_ACTIVITY answer stored as wrong by the old grader: consistent "incorrect" feedback', () => {
      const quiz = {
        type: QuestionType.VISUAL_ACTIVITY,
        content: {
          options: [
            { id: 'a', text: 'Policy' },
            { id: 'b', text: 'Planning' },
          ],
          correctOptionIds: ['b'],
        },
        feedback: {
          options: { b: { text: rich('<p>Yes, planning.</p>') } },
          incorrect: { text: rich('<p>Look again.</p>') },
        },
      };
      expect(
        resolveLearnerFeedback(
          quiz,
          { studentAnswer: { selectedOptionIds: ['b'] } },
          false,
          'course-1',
          LESSONS,
        ).explanations.map((e) => e.text),
      ).toEqual([rich('<p>Look again.</p>')]);
    });

    it('single-select VISUAL_ACTIVITY with two right options grades partly, so a right pick stays marked right', () => {
      const quiz = {
        type: QuestionType.VISUAL_ACTIVITY,
        content: {
          allowMultiple: false,
          options: [
            { id: 'a', text: 'Policy' },
            { id: 'b', text: 'Planning' },
          ],
          correctOptionIds: ['a', 'b'],
        },
        feedback: { options: { a: { text: rich('<p>Policy is one.</p>') } } },
      };
      expect(
        resolveLearnerFeedback(
          quiz,
          { studentAnswer: { selectedOptionIds: ['a'] } },
          false, // Jaccard 0.5: not fully right
          'course-1',
          LESSONS,
        ).explanations.map((e) => [e.option, e.isCorrect]),
      ).toEqual([['Policy', true]]);
    });

    it('VISUAL_ACTIVITY: right/wrong from correctOptionIds, like the grader', () => {
      const quiz = {
        type: QuestionType.VISUAL_ACTIVITY,
        content: {
          allowMultiple: true,
          options: [
            { id: 'a', text: 'Policy' },
            { id: 'b', text: 'Planning' },
            { id: 'c', text: 'Profit' },
          ],
          correctOptionIds: ['b'],
        },
        feedback: {
          options: {
            a: { text: rich('<p>Not this.</p>') },
            b: { text: rich('<p>Yes.</p>') },
          },
        },
      };
      expect(
        resolveLearnerFeedback(
          quiz,
          { studentAnswer: { selectedOptionIds: ['a', 'b'] } },
          false,
          'course-1',
          LESSONS,
        ).explanations.map((e) => [e.option, e.isCorrect]),
      ).toEqual([
        ['Policy', false],
        ['Planning', true],
      ]);
    });

    it('tolerates malformed stored feedback (non-text text, odd review values)', () => {
      expect(
        resolveLearnerFeedback(
          {
            ...LEGACY_QUIZ,
            feedback: {
              options: {
                'a) Avoid prosecution': { text: 5, review: { 'course-1': 9 } },
              },
            },
          },
          { answer: 'a) Avoid prosecution' },
          false,
          'course-1',
          LESSONS,
        ).explanations,
      ).toEqual([]);
    });

    it('no feedback written: nothing to show, no crash', () => {
      expect(
        resolveLearnerFeedback(
          { ...LEGACY_QUIZ, feedback: null },
          { answer: 'a) Avoid prosecution' },
          false,
          'course-1',
          LESSONS,
        ),
      ).toEqual({
        explanations: [],
        selected: ['a) Avoid prosecution'],
        answerItems: [
          {
            label: 'a) Avoid prosecution',
            isCorrect: false,
            key: 'a) Avoid prosecution',
          },
        ],
        guessed: false,
      });
    });
  });
});

describe('answerKeyLabels (right answers, shown only after a pass)', () => {
  it('legacy MCQ: the right option text', () => {
    expect(answerKeyLabels(LEGACY_QUIZ)).toEqual([
      'b) Protect workers from harm',
    ]);
    expect(answerKeyLabels({ ...LEGACY_QUIZ, answer: null })).toEqual([]);
  });

  it('choice types: the right option(s), in option order', () => {
    const options = [
      { id: 'a', text: 'Fuel' },
      { id: 'b', text: 'Smoke' },
      { id: 'c', text: 'Heat' },
    ];
    expect(
      answerKeyLabels({
        type: QuestionType.SINGLE_CHOICE,
        content: { options, correctOptionId: 'c' },
      }),
    ).toEqual(['Heat']);
    expect(
      answerKeyLabels({
        type: QuestionType.MULTIPLE_CHOICE,
        content: { options, correctOptionIds: ['c', 'a'] },
      }),
    ).toEqual(['Fuel', 'Heat']);
    // Assessment-style visual question: options marked isCorrect.
    expect(
      answerKeyLabels({
        type: QuestionType.VISUAL_ACTIVITY,
        content: {
          options: options.map((o) => ({ ...o, isCorrect: o.id === 'b' })),
        },
      }),
    ).toEqual(['Smoke']);
  });

  it('TRUE_FALSE and FILL_IN_THE_BLANK (the word as the word bank spells it)', () => {
    expect(
      answerKeyLabels({
        type: QuestionType.TRUE_FALSE,
        content: { correctAnswer: false },
      }),
    ).toEqual(['False']);
    expect(
      answerKeyLabels({
        type: QuestionType.FILL_IN_THE_BLANK,
        content: { wordBank: ['Hazard', 'Risk'], correctAnswer: 'risk' },
      }),
    ).toEqual(['Risk']);
  });

  it('ORDERING: the right order; MATCHING: the right pairs', () => {
    expect(
      answerKeyLabels({
        type: QuestionType.ORDERING,
        content: {
          items: [
            { id: 'i1', text: 'Plan' },
            { id: 'i2', text: 'Do' },
            { id: 'i3', text: 'Check' },
          ],
          correctOrder: ['i1', 'i2', 'i3'],
        },
      }),
    ).toEqual(['1. Plan', '2. Do', '3. Check']);
    expect(
      answerKeyLabels({
        type: QuestionType.MATCHING,
        content: { pairs: [{ id: 'p1', left: 'Frequency', right: 'Hertz' }] },
      }),
    ).toEqual(['Frequency → Hertz']);
  });

  it('no answer key: nothing', () => {
    expect(
      answerKeyLabels({ type: QuestionType.ORDERING, content: { items: [] } }),
    ).toEqual([]);
    expect(
      answerKeyLabels({ type: QuestionType.SINGLE_CHOICE, content: null }),
    ).toEqual([]);
  });
});

describe('QuizService — feedback', () => {
  let service: QuizService;
  let prisma: Record<string, any>;
  let courseVersionService: Record<string, jest.Mock>;

  beforeEach(async () => {
    prisma = {
      chapter: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'ch-1', module: { courseId: 'course-1' } }),
      },
      module: { findMany: jest.fn() },
      userCourse: { findUnique: jest.fn().mockResolvedValue(null) },
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'user-1' }) },
      section: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'sec-1-1',
            title: LESSON_1_1.title,
            chapterId: 'ch-1',
            chapter: { title: 'Element 1', moduleId: 'mod-1' },
          },
        ]),
      },
      quiz: {
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        update: jest.fn(),
      },
      quizAnswer: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        aggregate: jest.fn(),
      },
      quizProgress: { findUnique: jest.fn() },
      chapterQuiz: { findMany: jest.fn().mockResolvedValue([]) },
    };
    courseVersionService = {
      getVersionQuizzesForChapter: jest.fn().mockResolvedValue(null),
      resolveEnrolledVersionId: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        QuizService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: CourseVersionService, useValue: courseVersionService },
        {
          provide: CourseCompletionService,
          useValue: { checkContentCompletion: jest.fn() },
        },
      ],
    }).compile();

    service = module.get(QuizService);
    progression.resolveChapterQuizIds.mockResolvedValue(['quiz-1']);
  });

  describe('checkQuiz', () => {
    const body = { quizId: 'quiz-1', chapterId: 'ch-1', isAnswered: true };

    it('returns the feedback for the answer just graded, lesson resolved in the learner’s course', async () => {
      prisma.quiz.findUnique.mockResolvedValue(LEGACY_QUIZ);
      prisma.quizAnswer.findFirst.mockResolvedValue(null);
      prisma.quizAnswer.create.mockResolvedValue({
        id: 'ans-1',
        answer: 'a) Avoid prosecution',
        isAnswerCorrect: false,
      });

      const result: any = await service.checkQuiz('user-1', {
        ...body,
        answer: 'a) Avoid prosecution',
      });

      expect(prisma.section.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: { in: ['sec-1-1', 'sec-2-3'] },
            chapter: { module: { courseId: 'course-1' } },
          },
        }),
      );
      expect(result.data).toMatchObject({
        isAnswerCorrect: false,
        feedback: {
          explanations: [
            { option: 'a) Avoid prosecution', review: LESSON_1_1 },
            { option: null },
          ],
        },
      });
    });

    it('every option ticked on a multi-select question scores 0, with no pick marked', async () => {
      const quiz = {
        id: 'quiz-1',
        question: 'Which feed a fire?',
        options: [],
        answer: null,
        type: QuestionType.MULTIPLE_CHOICE,
        content: {
          options: ['Fuel', 'Heat', 'Smoke'].map((t) => ({ id: t, text: t })),
          correctOptionIds: ['Fuel', 'Heat'],
        },
        feedback: null,
      };
      const studentAnswer = { selectedOptionIds: ['Fuel', 'Heat', 'Smoke'] };
      prisma.quiz.findUnique.mockResolvedValue(quiz);
      prisma.quizAnswer.findFirst.mockResolvedValue(null);
      prisma.quizAnswer.create.mockImplementation(({ data }: any) =>
        Promise.resolve({ id: 'ans-1', ...data }),
      );

      const result: any = await service.checkQuiz('user-1', {
        ...body,
        studentAnswer,
      });

      // Jaccard would give 2/3; a guess gets nothing.
      expect(prisma.quizAnswer.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          systemScore: 0,
          isAnswerCorrect: false,
        }),
      });
      expect(result.data).toMatchObject({
        isAnswerCorrect: false,
        systemScore: 0,
        feedback: { guessed: true },
      });
      expect(
        result.data.feedback.answerItems.every(
          (item: any) => item.isCorrect === null,
        ),
      ).toBe(true);
    });

    it('skips the lesson lookups entirely when no lesson is linked', async () => {
      prisma.quiz.findUnique.mockResolvedValue({
        ...LEGACY_QUIZ,
        feedback: { incorrect: { text: rich('<p>No.</p>') } },
      });
      prisma.quizAnswer.findFirst.mockResolvedValue(null);
      prisma.quizAnswer.create.mockResolvedValue({ id: 'ans-1' });

      await service.checkQuiz('user-1', { ...body, answer: 'c) Cut costs' });

      expect(prisma.chapter.findUnique).not.toHaveBeenCalled();
      expect(prisma.section.findMany).not.toHaveBeenCalled();
    });

    it('does not let an answered question be re-answered (no flipping after seeing feedback)', async () => {
      prisma.quiz.findUnique.mockResolvedValue(LEGACY_QUIZ);
      prisma.quizAnswer.findFirst.mockResolvedValue({
        id: 'ans-1',
        quizId: 'quiz-1',
        chapterId: 'ch-1',
        answer: 'a) Avoid prosecution',
        isAnswerCorrect: false,
      });

      const result: any = await service.checkQuiz('user-1', {
        ...body,
        answer: 'b) Protect workers from harm',
      });

      expect(prisma.quizAnswer.update).not.toHaveBeenCalled();
      expect(prisma.quizAnswer.create).not.toHaveBeenCalled();
      expect(result.data).toMatchObject({
        isAnswerCorrect: false,
        alreadyAnswered: true,
        feedback: {
          explanations: [{ option: 'a) Avoid prosecution' }, { option: null }],
        },
      });
    });

    it('two first answers at once: the second gets the stored result, not a unique-constraint error', async () => {
      prisma.quiz.findUnique.mockResolvedValue(LEGACY_QUIZ);
      prisma.quizAnswer.findFirst
        .mockResolvedValueOnce(null) // the check, before either write
        .mockResolvedValueOnce({
          id: 'ans-1',
          quizId: 'quiz-1',
          chapterId: 'ch-1',
          answer: 'a) Avoid prosecution',
          isAnswerCorrect: false,
        });
      prisma.quizAnswer.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test',
        }),
      );

      const result: any = await service.checkQuiz('user-1', {
        ...body,
        answer: 'b) Protect workers from harm',
      });

      expect(result.data).toMatchObject({
        answer: 'a) Avoid prosecution',
        isAnswerCorrect: false,
        alreadyAnswered: true,
        feedback: {
          explanations: [{ option: 'a) Avoid prosecution' }, { option: null }],
        },
      });
    });

    it('other write errors still fail', async () => {
      prisma.quiz.findUnique.mockResolvedValue(LEGACY_QUIZ);
      prisma.quizAnswer.findFirst.mockResolvedValue(null);
      prisma.quizAnswer.create.mockRejectedValue(new Error('db down'));

      await expect(
        service.checkQuiz('user-1', { ...body, answer: 'c) Cut costs' }),
      ).rejects.toBeInstanceOf(HttpException);
    });

    it('still grades a typed quiz whose stored row predates its conversion (legacy answer only)', async () => {
      prisma.quiz.findUnique.mockResolvedValue({
        id: 'quiz-1',
        type: QuestionType.TRUE_FALSE,
        content: { correctAnswer: true },
        feedback: null,
      });
      prisma.quizAnswer.findFirst.mockResolvedValue({
        id: 'ans-1',
        answer: 'old',
        studentAnswer: null,
        isAnswerCorrect: false,
      });
      prisma.quizAnswer.update.mockResolvedValue({ id: 'ans-1' });

      await service.checkQuiz('user-1', {
        ...body,
        studentAnswer: { answer: true },
      });

      expect(prisma.quizAnswer.update).toHaveBeenCalled();
    });
  });

  describe('getChapterQuizzesReport', () => {
    const report = {
      id: 'qp-1',
      isPassed: false,
      score: 40,
      totalAttempts: 1,
      updatedAt: new Date('2026-11-20T10:00:00Z'),
    };

    it('flags answers saved after the result was recorded (a retake whose save failed)', async () => {
      prisma.quizProgress.findUnique.mockResolvedValue(report);
      prisma.quizAnswer.aggregate.mockResolvedValue({
        _max: { updatedAt: new Date('2026-11-21T09:00:00Z') },
      });
      const result: any = await service.getChapterQuizzesReport(
        'ch-1',
        'user-1',
      );
      expect(prisma.quizAnswer.aggregate).toHaveBeenCalledWith({
        where: { userId: 'user-1', chapterId: 'ch-1' },
        _max: { updatedAt: true },
      });
      expect(result.data).toMatchObject({
        ...report,
        hasUnrecordedAnswers: true,
      });
    });

    it('does not flag a result recorded after the last answer', async () => {
      prisma.quizProgress.findUnique.mockResolvedValue(report);
      prisma.quizAnswer.aggregate.mockResolvedValue({
        _max: { updatedAt: new Date('2026-11-20T09:59:59Z') },
      });
      const result: any = await service.getChapterQuizzesReport(
        'ch-1',
        'user-1',
      );
      expect(result.data.hasUnrecordedAnswers).toBe(false);
    });

    it('no result yet: still null; no answers: not flagged', async () => {
      prisma.quizProgress.findUnique.mockResolvedValueOnce(null);
      prisma.quizAnswer.aggregate.mockResolvedValue({
        _max: { updatedAt: null },
      });
      expect(
        ((await service.getChapterQuizzesReport('ch-1', 'user-1')) as any).data,
      ).toBeNull();

      prisma.quizProgress.findUnique.mockResolvedValueOnce(report);
      expect(
        ((await service.getChapterQuizzesReport('ch-1', 'user-1')) as any).data
          .hasUnrecordedAnswers,
      ).toBe(false);
    });
  });

  describe('getAllAssignQuizzes (learner)', () => {
    beforeEach(() => {
      // The live placement query selects these fields only (no feedback).
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const row = ({ feedback, ...quiz }: typeof LEGACY_QUIZ) => quiz;
      prisma.chapterQuiz.findMany.mockResolvedValue([
        { quiz: row({ ...LEGACY_QUIZ, id: 'quiz-1' }) },
        { quiz: row({ ...LEGACY_QUIZ, id: 'quiz-2', question: 'Second?' }) },
      ]);
    });

    it('sends feedback only for answered questions, never the answer key', async () => {
      prisma.quizAnswer.findMany.mockResolvedValue([
        {
          quizId: 'quiz-1',
          answer: 'a) Avoid prosecution',
          studentAnswer: null,
          isAnswerCorrect: false,
        },
      ]);
      prisma.quiz.findMany.mockResolvedValue([LEGACY_QUIZ]);

      const result: any = await service.getAllAssignQuizzes(
        'ch-1',
        'user',
        'user-1',
      );

      expect(prisma.quiz.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: { in: ['quiz-1'] } } }),
      );
      const [answered, unanswered] = result.data;
      expect(answered.userAnswered).toBe(true);
      expect(answered.feedback.explanations[0]).toMatchObject({
        option: 'a) Avoid prosecution',
        review: LESSON_1_1,
      });
      expect(unanswered.userAnswered).toBe(false);
      expect(unanswered.feedback).toBeNull();
      // Legacy answers carry no partial score; nothing is invented.
      expect(answered.systemScore).toBeNull();
      expect(unanswered.systemScore).toBeNull();
      for (const row of result.data) {
        expect(row).not.toHaveProperty('answer');
        expect(JSON.stringify(row)).not.toContain('Correct. Employers');
      }
    });

    it('serves pinned learners the same way (feedback is read live by quiz id)', async () => {
      prisma.userCourse.findUnique.mockResolvedValue({
        id: 'uc-1',
        enrolledVersionId: 'v-1',
      });
      courseVersionService.resolveEnrolledVersionId.mockResolvedValue('v-1');
      courseVersionService.getVersionQuizzesForChapter.mockResolvedValue([
        {
          id: 'quiz-1',
          question: LEGACY_QUIZ.question,
          options: LEGACY_QUIZ.options,
          type: null,
          content: null,
        },
      ]);
      prisma.quizAnswer.findMany.mockResolvedValue([
        {
          quizId: 'quiz-1',
          answer: 'a) Avoid prosecution',
          studentAnswer: null,
          isAnswerCorrect: false,
        },
      ]);
      prisma.quiz.findMany.mockResolvedValue([LEGACY_QUIZ]);

      const result: any = await service.getAllAssignQuizzes(
        'ch-1',
        'user',
        'user-1',
      );

      expect(prisma.chapterQuiz.findMany).not.toHaveBeenCalled();
      expect(result.data[0].feedback.explanations[0].option).toBe(
        'a) Avoid prosecution',
      );
    });

    describe('right answers after a pass', () => {
      const answeredBoth = [
        {
          quizId: 'quiz-1',
          answer: 'a) Avoid prosecution',
          studentAnswer: null,
          isAnswerCorrect: false,
        },
        {
          quizId: 'quiz-2',
          answer: 'b) Protect workers from harm',
          studentAnswer: null,
          isAnswerCorrect: true,
        },
      ];
      const keys = [LEGACY_QUIZ, { ...LEGACY_QUIZ, id: 'quiz-2' }];
      /** Chapters of the learner's other courses that use these quizzes. */
      let otherCoursePlacements: Array<{ quizId: string; chapterId: string }>;
      /** Chapters whose quiz the learner has passed. */
      let passedChapters: string[];

      beforeEach(() => {
        otherCoursePlacements = [];
        passedChapters = [];
        const livePlacements =
          prisma.chapterQuiz.findMany.getMockImplementation();
        prisma.chapterQuiz.findMany.mockImplementation((args: any) =>
          args?.where?.quizId
            ? Promise.resolve(otherCoursePlacements)
            : livePlacements(args),
        );
        prisma.quizProgress.findMany = jest.fn(async (args: any) =>
          passedChapters
            .filter((id) => args.where.chapterId.in.includes(id))
            .map((chapterId) => ({ chapterId })),
        );
      });

      it('passed and every question answered: each question carries its right answer', async () => {
        prisma.quizProgress.findUnique.mockResolvedValue({ isPassed: true });
        prisma.quizAnswer.findMany.mockResolvedValue(answeredBoth);
        prisma.quiz.findMany.mockResolvedValue(keys);

        const result: any = await service.getAllAssignQuizzes(
          'ch-1',
          'user',
          'user-1',
        );

        expect(result.data.map((row: any) => row.rightAnswer)).toEqual([
          ['b) Protect workers from harm'],
          ['b) Protect workers from harm'],
        ]);
      });

      it('not passed: no right answers, even with every question answered', async () => {
        prisma.quizProgress.findUnique.mockResolvedValue({ isPassed: false });
        prisma.quizAnswer.findMany.mockResolvedValue(answeredBoth);
        prisma.quiz.findMany.mockResolvedValue(keys);

        const result: any = await service.getAllAssignQuizzes(
          'ch-1',
          'user',
          'user-1',
        );

        for (const row of result.data) {
          expect(row).not.toHaveProperty('rightAnswer');
          expect(row).not.toHaveProperty('answer');
        }
        // Nothing to reveal: other courses' chapters are not even looked up.
        expect(prisma.chapterQuiz.findMany).not.toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ quizId: expect.anything() }),
          }),
        );
      });

      it('a quiz shared with another course: withheld while the learner can still answer it there', async () => {
        prisma.quizProgress.findUnique.mockResolvedValue({ isPassed: true });
        prisma.quizAnswer.findMany.mockResolvedValue(answeredBoth);
        prisma.quiz.findMany.mockResolvedValue(keys);
        otherCoursePlacements = [{ quizId: 'quiz-2', chapterId: 'ch-other' }];

        const result: any = await service.getAllAssignQuizzes(
          'ch-1',
          'user',
          'user-1',
        );

        expect(prisma.chapterQuiz.findMany).toHaveBeenCalledWith({
          where: {
            quizId: { in: ['quiz-1', 'quiz-2'] },
            chapterId: { not: 'ch-1' },
            chapter: {
              module: {
                courseId: { not: 'course-1' },
                course: { users: { some: { userId: 'user-1' } } },
              },
            },
          },
          select: { quizId: true, chapterId: true },
        });
        expect(result.data[0].rightAnswer).toEqual([
          'b) Protect workers from harm',
        ]);
        expect(result.data[1]).not.toHaveProperty('rightAnswer');
      });

      it('a quiz shared with another course: shown once that chapter is passed too', async () => {
        prisma.quizProgress.findUnique.mockResolvedValue({ isPassed: true });
        prisma.quizAnswer.findMany.mockResolvedValue(answeredBoth);
        prisma.quiz.findMany.mockResolvedValue(keys);
        otherCoursePlacements = [{ quizId: 'quiz-2', chapterId: 'ch-other' }];
        passedChapters = ['ch-other'];

        const result: any = await service.getAllAssignQuizzes(
          'ch-1',
          'user',
          'user-1',
        );

        expect(result.data.map((row: any) => row.rightAnswer)).toEqual([
          ['b) Protect workers from harm'],
          ['b) Protect workers from harm'],
        ]);
      });

      it('passed but a question is unanswered (e.g. added later): none until it is answered', async () => {
        prisma.quizProgress.findUnique.mockResolvedValue({ isPassed: true });
        prisma.quizAnswer.findMany.mockResolvedValue([answeredBoth[0]]);
        prisma.quiz.findMany.mockResolvedValue([LEGACY_QUIZ]);

        const result: any = await service.getAllAssignQuizzes(
          'ch-1',
          'user',
          'user-1',
        );

        for (const row of result.data) {
          expect(row).not.toHaveProperty('rightAnswer');
        }
      });
    });

    it('does not load answer keys when nothing is answered yet', async () => {
      await service.getAllAssignQuizzes('ch-1', 'user', 'user-1');
      expect(prisma.quiz.findMany).not.toHaveBeenCalled();
    });

    it('admins get no resolved learner feedback on this endpoint, only whether any is written', async () => {
      prisma.quiz.findMany.mockResolvedValue([{ id: 'quiz-2' }]);
      const result: any = await service.getAllAssignQuizzes(
        'ch-1',
        'admin',
        'admin-1',
      );
      expect(result.data[0].feedback).toBeUndefined();
      // The one quiz lookup is "which have feedback" (ids only), never the
      // feedback or answer keys.
      expect(prisma.quiz.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.quiz.findMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['quiz-1', 'quiz-2'] },
          feedback: { not: Prisma.DbNull },
        },
        select: { id: true },
      });
      expect(result.data.map((row: any) => row.hasFeedback)).toEqual([
        false,
        true,
      ]);
    });

    it('learners never get the hasFeedback flag', async () => {
      const result: any = await service.getAllAssignQuizzes(
        'ch-1',
        'user',
        'user-1',
      );
      for (const row of result.data)
        expect(row).not.toHaveProperty('hasFeedback');
    });
  });

  describe('retakeChapterQuiz', () => {
    beforeEach(() => {
      prisma.quizAnswer.deleteMany = jest.fn().mockResolvedValue({ count: 2 });
    });

    it('starts a fresh attempt when the quiz is not passed', async () => {
      prisma.quizProgress.findUnique.mockResolvedValue({ isPassed: false });

      await service.retakeChapterQuiz('user-1', 'ch-1');

      expect(prisma.quizAnswer.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', chapterId: 'ch-1' },
      });
    });

    it('refuses once passed (the right answers are shown then), keeping the answers', async () => {
      prisma.quizProgress.findUnique.mockResolvedValue({ isPassed: true });

      await expect(
        service.retakeChapterQuiz('user-1', 'ch-1'),
      ).rejects.toMatchObject({ status: 400 });
      expect(prisma.quizAnswer.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('admin save', () => {
    beforeEach(() => {
      jest.spyOn(service as any, 'findQuizCourses').mockResolvedValue([]);
      jest
        .spyOn(service as any, 'assertQuizCoursesEditable')
        .mockResolvedValue(undefined);
      prisma.quiz.findUnique.mockResolvedValue(LEGACY_QUIZ);
      prisma.quiz.update.mockResolvedValue(LEGACY_QUIZ);
    });

    it('stores normalized feedback with a lesson from another chapter of the course', async () => {
      prisma.section.findMany.mockResolvedValue([
        { id: 'sec-2-3', chapter: { module: { courseId: 'course-1' } } },
      ]);

      await service.updateQuiz('quiz-1', {
        feedback: {
          options: {
            'a) Avoid prosecution': {
              text: rich('<p>Legal.</p>'),
              review: { 'course-1': 'sec-2-3' },
            },
          },
        },
      });

      expect(prisma.quiz.update).toHaveBeenCalledWith({
        where: { id: 'quiz-1' },
        data: {
          feedback: {
            options: {
              'a) Avoid prosecution': {
                text: rich('<p>Legal.</p>'),
                review: { 'course-1': 'sec-2-3' },
              },
            },
          },
        },
      });
    });

    it('drops a link to a lesson that no longer exists instead of blocking the save', async () => {
      // sec-gone was deleted (e.g. its course was deleted); sec-2-3 exists.
      prisma.section.findMany.mockResolvedValue([
        { id: 'sec-2-3', chapter: { module: { courseId: 'course-1' } } },
      ]);

      await service.updateQuiz('quiz-1', {
        feedback: {
          options: {
            'a) Avoid prosecution': {
              text: rich('<p>Legal.</p>'),
              review: { 'course-1': 'sec-2-3', 'course-gone': 'sec-gone' },
            },
            'c) Cut costs': { review: { 'course-gone': 'sec-gone' } },
          },
        },
      });

      expect(prisma.quiz.update).toHaveBeenCalledWith({
        where: { id: 'quiz-1' },
        data: {
          feedback: {
            options: {
              'a) Avoid prosecution': {
                text: rich('<p>Legal.</p>'),
                review: { 'course-1': 'sec-2-3' },
              },
            },
          },
        },
      });
    });

    it('rejects a lesson from a different course', async () => {
      prisma.section.findMany.mockResolvedValue([
        { id: 'sec-x', chapter: { module: { courseId: 'course-2' } } },
      ]);

      await expect(
        service.updateQuiz('quiz-1', {
          feedback: { correct: { review: { 'course-1': 'sec-x' } } },
        }),
      ).rejects.toBeInstanceOf(HttpException);
      expect(prisma.quiz.update).not.toHaveBeenCalled();
    });

    it('leaves feedback alone when an edit does not send it', async () => {
      await service.updateQuiz('quiz-1', { question: 'Reworded?' });
      expect(prisma.quiz.update).toHaveBeenCalledWith({
        where: { id: 'quiz-1' },
        data: { question: 'Reworded?' },
      });
    });
  });

  describe('getReviewLessons', () => {
    it('lists a course’s lessons in unit › chapter › lesson order', async () => {
      prisma.module.findMany.mockResolvedValue([
        {
          title: 'Unit 1',
          chapters: [
            {
              id: 'ch-1',
              title: 'Element 1',
              sections: [{ id: 'sec-1-1', title: '1.1' }],
            },
            {
              id: 'ch-2',
              title: 'Element 2',
              sections: [{ id: 'sec-2-3', title: '2.3' }],
            },
          ],
        },
      ]);

      const result: any = await service.getReviewLessons('course-1', 'admin');

      expect(result.data).toEqual([
        {
          sectionId: 'sec-1-1',
          title: '1.1',
          chapterId: 'ch-1',
          chapterTitle: 'Element 1',
          moduleTitle: 'Unit 1',
        },
        {
          sectionId: 'sec-2-3',
          title: '2.3',
          chapterId: 'ch-2',
          chapterTitle: 'Element 2',
          moduleTitle: 'Unit 1',
        },
      ]);
    });

    it('is admin-only', async () => {
      await expect(
        service.getReviewLessons('course-1', 'user'),
      ).rejects.toBeInstanceOf(HttpException);
    });
  });
});
