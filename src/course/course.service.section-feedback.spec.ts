import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { Test, TestingModule } from '@nestjs/testing';
import { CourseVersionService } from '../course-version/course-version.service';
import { CourseCompletionService } from '../course-completion/course-completion.service';
import { FeedbackService } from '../feedback/feedback.service';
import { MailService } from '../mail/mail.service';
import { NotificationService } from '../notifications/notification.service';
import { PrismaService } from '../prisma/prisma.service';
import { ScormCloudClient } from '../scorm-cloud/scorm-cloud.client';
import { CourseService } from './course.service';
import {
  embeddedMcqReviewIds,
  filterSectionReviews,
  normalizeSectionFeedback,
  readSectionFeedback,
  sectionFeedbackKeys,
  sectionReviewIds,
} from './section-feedback';

jest.mock('../utils/assert-imported-course-tree-locked', () => ({
  assertImportedCourseTreeLocked: jest.fn().mockResolvedValue(undefined),
}));

const rich = (html: string) => JSON.stringify({ doc: {}, html });
const EMPTY_EDITOR = rich('<p></p>');

describe('section-feedback helpers', () => {
  describe('sectionFeedbackKeys', () => {
    it('reads the ids each activity type is keyed by', () => {
      expect(
        sectionFeedbackKeys({
          type: 'VISUAL_ACTIVITY',
          options: [{ id: 'o1' }, { id: 'o2' }],
        }),
      ).toEqual(new Set(['o1', 'o2']));
      expect(
        sectionFeedbackKeys({ type: 'MATCH_AND_LEARN', items: [{ id: 'i1' }] }),
      ).toEqual(new Set(['i1']));
      expect(
        sectionFeedbackKeys({ type: 'ORDERING', items: [{ id: 's1' }] }),
      ).toEqual(new Set(['s1']));
      expect(
        sectionFeedbackKeys({
          type: 'MATCHING',
          config: { pairs: [{ id: 'p1', left: 'a', right: 'b' }] },
        }),
      ).toEqual(new Set(['p1']));
    });

    it('is empty for a type without feedback or a malformed shape', () => {
      expect(sectionFeedbackKeys({ type: 'DEFAULT' }).size).toBe(0);
      expect(
        sectionFeedbackKeys({ type: 'VISUAL_ACTIVITY', options: 'x' }).size,
      ).toBe(0);
    });
  });

  describe('normalizeSectionFeedback', () => {
    const keys = new Set(['o1', 'o2']);

    it('leaves the column alone when feedback is not sent, clears on null', () => {
      expect(normalizeSectionFeedback(undefined, keys)).toBeUndefined();
      expect(normalizeSectionFeedback(null, keys)).toBe(Prisma.DbNull);
    });

    it('keeps text and lesson links, drops empty editors and unknown ids', () => {
      expect(
        normalizeSectionFeedback(
          {
            items: {
              o1: { text: rich('<p>Why</p>'), review: 'sec-9' },
              o2: { text: EMPTY_EDITOR },
              gone: { text: rich('<p>Stale</p>') },
            },
            correct: { text: rich('<p>Well done</p>') },
            incorrect: { review: 'sec-9' },
          },
          keys,
        ),
      ).toEqual({
        items: { o1: { text: rich('<p>Why</p>'), review: 'sec-9' } },
        correct: { text: rich('<p>Well done</p>') },
        incorrect: { review: 'sec-9' },
      });
    });

    it('clears the column when nothing is left', () => {
      expect(
        normalizeSectionFeedback(
          { items: { o1: { text: EMPTY_EDITOR, review: '' } }, correct: null },
          keys,
        ),
      ).toBe(Prisma.DbNull);
    });

    it('rejects bad shapes and inline images', () => {
      expect(() => normalizeSectionFeedback('text', keys)).toThrow();
      expect(() => normalizeSectionFeedback({ items: [] }, keys)).toThrow();
      expect(() =>
        normalizeSectionFeedback({ correct: { review: 42 } }, keys),
      ).toThrow();
      expect(() =>
        normalizeSectionFeedback(
          {
            correct: {
              text: rich('<p><img src="data:image/png;base64,AAAA"></p>'),
            },
          },
          keys,
        ),
      ).toThrow();
    });
  });

  it('readSectionFeedback tolerates malformed stored values', () => {
    expect(readSectionFeedback(null)).toEqual({});
    expect(readSectionFeedback('x')).toEqual({});
    expect(
      readSectionFeedback({
        items: { a: { text: 'T', review: 5 }, b: 'junk' },
        correct: { review: 'sec-1' },
      }),
    ).toEqual({ items: { a: { text: 'T' } }, correct: { review: 'sec-1' } });
  });

  describe('embeddedMcqReviewIds', () => {
    const envelope = (doc: unknown, html = '') => JSON.stringify({ doc, html });
    it('reads the review attribute of every mcq node in the editor doc', () => {
      const doc = {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'mcq talk' }] },
          { type: 'mcq', attrs: { question: 'Q', review: 'sec-1' } },
          {
            type: 'tabs',
            content: [{ type: 'mcq', attrs: { review: 'sec-2' } }, { type: 'mcq', attrs: {} }],
          },
        ],
      };
      expect(embeddedMcqReviewIds(envelope(doc)).sort()).toEqual(['sec-1', 'sec-2']);
    });
    it('falls back to data-review in plain HTML', () => {
      expect(
        embeddedMcqReviewIds('<div data-type="mcq" data-question="Q" data-review="sec-3"></div><p>x</p>'),
      ).toEqual(['sec-3']);
    });
    it('copes with huge and malformed bodies quickly', () => {
      const wide = {
        type: 'doc',
        content: [
          ...Array.from({ length: 200_000 }, () => ({ type: 'paragraph' })),
          { type: 'mcq', attrs: { review: 'sec-far' } },
        ],
      };
      expect(() => embeddedMcqReviewIds(envelope(wide))).not.toThrow();
      const broken = 'mcq ' + '<div data-type="x" '.repeat(20_000);
      const started = Date.now();
      expect(embeddedMcqReviewIds(broken)).toEqual([]);
      expect(Date.now() - started).toBeLessThan(500);
    });

    it('gives nothing for text without blocks or bad input', () => {
      expect(embeddedMcqReviewIds('<p>hello</p>')).toEqual([]);
      expect(embeddedMcqReviewIds(null)).toEqual([]);
      expect(embeddedMcqReviewIds('{"mcq": broken')).toEqual([]);
    });
  });

  it('sectionReviewIds and filterSectionReviews', () => {
    const feedback = {
      items: { a: { text: 'T', review: 'sec-1' }, b: { review: 'sec-2' } },
      incorrect: { review: 'sec-1' },
    };
    expect(sectionReviewIds(feedback)).toEqual(['sec-1', 'sec-2']);
    expect(filterSectionReviews(feedback, (id) => id === 'sec-1')).toEqual({
      items: { a: { text: 'T', review: 'sec-1' } },
      incorrect: { review: 'sec-1' },
    });
  });
});

describe('CourseService — activity feedback', () => {
  let service: CourseService;
  let prisma: Record<string, any>;
  let courseVersionService: Record<string, jest.Mock>;

  const visual = {
    id: 'sec-act',
    chapterId: 'ch-1',
    type: 'VISUAL_ACTIVITY',
    options: [
      { id: 'o1', text: 'A', isCorrect: true },
      { id: 'o2', text: 'B', isCorrect: false },
    ],
    items: null,
    config: null,
    feedback: null,
  };

  beforeEach(async () => {
    prisma = {
      section: {
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(async ({ data }) => ({ id: 'new-sec', ...data })),
        update: jest.fn(async ({ data }) => ({ ...visual, ...data })),
      },
      chapter: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'ch-1',
          module: { courseId: 'course-1' },
          quizPlacements: [],
        }),
      },
      userCourseProgress: { findMany: jest.fn().mockResolvedValue([]) },
      lastSeenSection: { findUnique: jest.fn().mockResolvedValue(null) },
      courseCompletion: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    courseVersionService = {
      resolveCurriculumTree: jest.fn().mockResolvedValue({ mode: 'live' }),
      summarizeNewSincePinnedVersion: jest.fn().mockResolvedValue(null),
      findVersionChapterBySourceId: jest.fn(),
      mapVersionSectionsForLearner: jest.fn(),
      mapVersionQuizzesForLearner: jest.fn().mockReturnValue([]),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CourseService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: MailService, useValue: { send: jest.fn() } },
        { provide: FeedbackService, useValue: {} },
        { provide: CourseVersionService, useValue: courseVersionService },
        { provide: CourseCompletionService, useValue: {} },
        { provide: NotificationService, useValue: {} },
        { provide: ScormCloudClient, useValue: {} },
      ],
    }).compile();

    service = module.get(CourseService);
    jest
      .spyOn(service as any, 'autoPublishAfterStructureChange')
      .mockResolvedValue(null);
  });

  /** The section-in-course lookup used to check lesson links. */
  const lessonsInCourse = (rows: Array<{ id: string; courseId: string }>) =>
    prisma.section.findMany.mockResolvedValue(
      rows.map((r) => ({
        id: r.id,
        chapter: { module: { courseId: r.courseId } },
      })),
    );

  describe('createSection', () => {
    it('stores cleaned feedback keyed by the new options', async () => {
      lessonsInCourse([{ id: 'sec-read', courseId: 'course-1' }]);
      await service.createSection({
        title: 'Visual',
        description: '',
        chapterId: 'ch-1',
        type: 'VISUAL_ACTIVITY',
        questionText: 'Q',
        options: visual.options,
        feedback: {
          items: { o2: { text: rich('<p>Why not</p>'), review: 'sec-read' } },
          incorrect: { text: EMPTY_EDITOR },
        },
      } as any);
      expect(prisma.section.create.mock.calls[0][0].data.feedback).toEqual({
        items: { o2: { text: rich('<p>Why not</p>'), review: 'sec-read' } },
      });
    });

    it('drops a lesson link to another course', async () => {
      lessonsInCourse([{ id: 'sec-other', courseId: 'course-2' }]);
      await service.createSection({
        title: 'Visual',
        description: '',
        chapterId: 'ch-1',
        type: 'VISUAL_ACTIVITY',
        options: visual.options,
        feedback: {
          correct: { text: rich('<p>Yes</p>') },
          incorrect: { review: 'sec-other' },
        },
      } as any);
      expect(prisma.section.create.mock.calls[0][0].data.feedback).toEqual({
        correct: { text: rich('<p>Yes</p>') },
      });
    });

    it('drops a link to a lesson that no longer exists', async () => {
      lessonsInCourse([]);
      await service.createSection({
        title: 'Visual',
        description: '',
        chapterId: 'ch-1',
        type: 'VISUAL_ACTIVITY',
        options: visual.options,
        feedback: {
          correct: { text: rich('<p>Yes</p>'), review: 'sec-gone' },
          incorrect: { review: 'sec-gone' },
        },
      } as any);
      expect(prisma.section.create.mock.calls[0][0].data.feedback).toEqual({
        correct: { text: rich('<p>Yes</p>') },
      });
    });

    it('does not store feedback on a type that takes none', async () => {
      await service.createSection({
        title: 'Text',
        description: '<p>x</p>',
        chapterId: 'ch-1',
        feedback: { correct: { text: rich('<p>Yes</p>') } },
      } as any);
      expect(prisma.section.create.mock.calls[0][0].data.feedback).toBe(
        Prisma.DbNull,
      );
    });
  });

  describe('updateSection', () => {
    it('rejects a link back to the activity itself', async () => {
      prisma.section.findUnique.mockResolvedValue(visual);
      const call = service.updateSection('sec-act', {
        feedback: { incorrect: { review: 'sec-act' } },
      });
      await expect(call).rejects.toBeInstanceOf(HttpException);
      await expect(call).rejects.toMatchObject({
        response: { error: expect.stringContaining('back to itself') },
      });
      expect(prisma.section.update).not.toHaveBeenCalled();
    });

    it('checks sent feedback against the options sent with it', async () => {
      prisma.section.findUnique.mockResolvedValue(visual);
      await service.updateSection('sec-act', {
        options: [
          { id: 'o1', text: 'A', isCorrect: true },
          { id: 'o3', text: 'C', isCorrect: false },
        ],
        feedback: {
          items: { o2: { text: rich('<p>Old</p>') }, o3: { text: rich('<p>New</p>') } },
        },
      });
      expect(prisma.section.update.mock.calls[0][0].data.feedback).toEqual({
        items: { o3: { text: rich('<p>New</p>') } },
      });
    });

    it('prunes stored feedback when options change without feedback', async () => {
      prisma.section.findUnique.mockResolvedValue({
        ...visual,
        feedback: {
          items: { o1: { text: 'Keep' }, o2: { text: 'Drop' } },
        },
      });
      await service.updateSection('sec-act', {
        options: [{ id: 'o1', text: 'A', isCorrect: true }],
      });
      expect(prisma.section.update.mock.calls[0][0].data.feedback).toEqual({
        items: { o1: { text: 'Keep' } },
      });
    });

    it('re-checks stored links when the activity moves course', async () => {
      prisma.section.findUnique.mockResolvedValue({
        ...visual,
        feedback: {
          correct: { text: 'Keep', review: 'sec-old-course' },
        },
      });
      prisma.chapter.findUnique.mockResolvedValue({
        id: 'ch-new',
        module: { courseId: 'course-2' },
      });
      lessonsInCourse([{ id: 'sec-old-course', courseId: 'course-1' }]);
      await service.updateSection('sec-act', { chapterId: 'ch-new' });
      expect(prisma.section.update.mock.calls[0][0].data.feedback).toEqual({
        correct: { text: 'Keep' },
      });
    });

    it('leaves feedback alone on an edit that does not touch the shape', async () => {
      prisma.section.findUnique.mockResolvedValue({
        ...visual,
        feedback: { correct: { text: 'Keep' } },
      });
      await service.updateSection('sec-act', { title: 'Renamed' });
      expect(prisma.section.update.mock.calls[0][0].data).toEqual({
        title: 'Renamed',
      });
    });
  });

  describe('getAllUserSections', () => {
    it('sends feedback with the lessons its links point to', async () => {
      prisma.section.findMany
        // the chapter's live sections
        .mockResolvedValueOnce([
          {
            ...visual,
            title: 'Visual',
            orderIndex: 1,
            feedback: {
              items: { o2: { text: 'Why', review: 'sec-read' } },
              incorrect: { review: 'sec-gone' },
            },
          },
          {
            id: 'sec-text',
            type: 'DEFAULT',
            orderIndex: 2,
            feedback: { correct: { text: 'stale' } },
          },
        ])
        // the review lessons
        .mockResolvedValueOnce([
          {
            id: 'sec-read',
            title: 'Reading',
            chapterId: 'ch-0',
            chapter: { title: 'Intro', moduleId: 'mod-1' },
          },
        ]);

      const result = await service.getAllUserSections(
        'ch-1',
        'user-1',
        'course-1',
      );
      const [activity, text] = result.data;
      expect(activity.feedback).toEqual({
        items: { o2: { text: 'Why', review: 'sec-read' } },
        incorrect: { review: 'sec-gone' },
      });
      expect(activity.reviewLessons).toEqual({
        'sec-read': {
          sectionId: 'sec-read',
          title: 'Reading',
          chapterId: 'ch-0',
          chapterTitle: 'Intro',
          moduleId: 'mod-1',
        },
      });
      expect(text.feedback).toBeNull();
      const lessonQuery = prisma.section.findMany.mock.calls[1][0];
      expect(lessonQuery.where).toEqual({
        id: { in: ['sec-read', 'sec-gone'] },
        isArchived: false,
        isActive: true,
        chapter: { module: { courseId: 'course-1' } },
      });
    });

    it('labels the lesson links of multiple-choice blocks in a text lesson', async () => {
      prisma.section.findMany
        .mockResolvedValueOnce([
          {
            id: 'sec-text',
            type: 'DEFAULT',
            orderIndex: 1,
            description: JSON.stringify({
              doc: {
                type: 'doc',
                content: [
                  { type: 'mcq', attrs: { review: 'sec-read' } },
                  // a block linking to its own lesson: dropped
                  { type: 'mcq', attrs: { review: 'sec-text' } },
                ],
              },
              html: '',
            }),
          },
        ])
        .mockResolvedValueOnce([
          {
            id: 'sec-read',
            title: 'Reading',
            chapterId: 'ch-0',
            chapterTitle: undefined,
            chapter: { title: 'Intro', moduleId: 'mod-1' },
          },
        ]);
      const result = await service.getAllUserSections('ch-1', 'user-1', 'course-1');
      // The block linking to its own lesson is not looked up or linked.
      expect(prisma.section.findMany.mock.calls[1][0].where.id).toEqual({ in: ['sec-read'] });
      expect(result.data[0].feedback).toBeNull();
      expect(result.data[0].reviewLessons).toEqual({
        'sec-read': {
          sectionId: 'sec-read',
          title: 'Reading',
          chapterId: 'ch-0',
          chapterTitle: 'Intro',
          moduleId: 'mod-1',
        },
      });
    });

    it('works for a version-pinned learner too', async () => {
      courseVersionService.resolveCurriculumTree.mockResolvedValue({
        mode: 'versioned',
        versionNumber: 3,
        tree: {},
      });
      courseVersionService.findVersionChapterBySourceId.mockReturnValue({
        module: { sourceModuleId: 'mod-1' },
        chapter: { title: 'C', description: '', pdfFile: null, quizzes: [] },
      });
      courseVersionService.mapVersionSectionsForLearner.mockReturnValue([
        { ...visual, feedback: { correct: { text: 'Yes' } } },
      ]);
      const result = await service.getAllUserSections(
        'ch-1',
        'user-1',
        'course-1',
      );
      expect(result.data[0].feedback).toEqual({ correct: { text: 'Yes' } });
      expect(result.data[0].reviewLessons).toEqual({});
      // No links, so no lesson query.
      expect(prisma.section.findMany).not.toHaveBeenCalled();
    });

    it('places a pinned learner\'s review lesson where THEIR version has it', async () => {
      courseVersionService.resolveCurriculumTree.mockResolvedValue({
        mode: 'versioned',
        versionNumber: 3,
        tree: {
          modules: [
            {
              sourceModuleId: 'mod-old',
              chapters: [
                {
                  sourceChapterId: 'ch-old',
                  title: 'Old chapter',
                  sections: [{ id: 'sec-read', title: 'Reading (v3)' }],
                },
              ],
            },
          ],
        },
      });
      courseVersionService.findVersionChapterBySourceId.mockReturnValue({
        module: { sourceModuleId: 'mod-1' },
        chapter: { title: 'C', description: '', pdfFile: null, quizzes: [] },
      });
      courseVersionService.mapVersionSectionsForLearner.mockReturnValue([
        {
          ...visual,
          feedback: {
            correct: { review: 'sec-read' },
            incorrect: { review: 'sec-not-in-v3' },
          },
        },
      ]);
      const result = await service.getAllUserSections('ch-1', 'user-1', 'course-1');
      expect(result.data[0].reviewLessons).toEqual({
        'sec-read': {
          sectionId: 'sec-read',
          title: 'Reading (v3)',
          chapterId: 'ch-old',
          chapterTitle: 'Old chapter',
          moduleId: 'mod-old',
        },
      });
      // Resolved from the version tree, not the live tables.
      expect(prisma.section.findMany).not.toHaveBeenCalled();
    });
  });
});
