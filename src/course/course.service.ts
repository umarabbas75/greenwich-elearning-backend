import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Course, Module, Chapter, Section, Policy, PolicyItem, Prisma, Role, NotificationType, CourseDeliveryMode, ScormPackageStatus, SectionType as PrismaSectionType, UserFormCompletion } from '@prisma/client';
import {
  // AssignCourseDto,
  CourseDto,
  ModuleDto,
  ResponseDto,
  UpdateCourseDto,
  CreateSectionDto,
  CreateMatchAndLearnSectionDto,
  CreateVisualActivitySectionDto,
  CreateOrderingSectionDto,
  CreateMatchingSectionDto,
  CreateFlashcardsSectionDto,
  UpdateSectionDto,
  UpdateMatchAndLearnSectionDto,
  UpdateVisualActivitySectionDto,
  UpdateOrderingSectionDto,
  UpdateMatchingSectionDto,
  UpdateFlashcardsSectionDto,
  UpdateSectionOrderDto,
  SectionType,
} from '../dto';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { courseCategorySelect } from './course-category.service';
import {
  assertChapterAccessible,
  recordChapterAndModuleCompletionIfNeeded,
} from '../utils/chapter-progression';
import {
  ScormCloudClient,
  ScormCloudHttpError,
  ScormCloudNetworkError,
  ScormCloudTimeoutError,
} from '../scorm-cloud/scorm-cloud.client';
import { errorMessage } from '../utils/error-message';
import {
  evaluateScormPublishGate,
  scormGateCandidateSectionsWhere,
  scormPackageSectionIds,
} from '../utils/scorm-publish-gate';
import { assertEnrollmentUsable } from '../utils/assert-enrollment-usable';
import { isPolicyComplete } from '../utils/policy-completion';
import { assertImportedCourseTreeLocked } from '../utils/assert-imported-course-tree-locked';
import {
  applyModuleRollup,
  buildChapterActivityMaps,
  buildChapterReportRow,
  SectionReportMeta,
} from '../utils/course-report';
import { assertNoInlineBase64 } from '../utils/reject-inline-base64';
import { buildFlashcardsConfig, FlashcardsConfig } from '../utils/flashcards-section';
import {
  FEEDBACK_SECTION_TYPES,
  filterSectionReviews,
  normalizeSectionFeedback,
  readSectionFeedback,
  sectionFeedbackKeys,
  sectionReviewIds,
  safeEmbeddedMcqReviewIds,
  type SectionFeedback,
  type SectionReviewLessons,
} from './section-feedback';
import {
  promoteFormPhotoToUserIfMissing,
  replacePromotedFormPhoto,
} from '../utils/promote-form-photo-to-user';
import { promoteFormAddressToUserIfMissing } from '../utils/promote-form-address-to-user';
import {
  courseFormAppliesToEnrollment,
  courseFormAttachedForEnrollment,
  policyAppliesToEnrollment,
  policyItemAppliesToEnrollment,
  reattachData,
} from '../utils/course-form-applicability';
import { courseAccessExpiresAt } from '../utils/course-access-expiry';
import { feedbackAppliesToCompletion } from '../utils/feedback-applicability';
import { coursePoliciesSignature } from '../utils/course-policy-signature';
import {
  appendReviewHistory,
  assertValidAdvisorReviewMetadata,
  evaluateRegistrationAccess,
  getAdvisorComments,
  getAdvisorRegistrationStatus,
  getChangesRequest,
  getResubmissionRound,
  getReviewHistory,
  isV2BookingMetadata,
  learnerPartOfMetadata,
  sendBackMetadata,
} from '../utils/advisor-review-metadata';
import { MailService } from '../mail/mail.service';
import { ADMIN_EMAIL } from '../mail/templates/mail-layout';
import { FeedbackService } from '../feedback/feedback.service';
import { CourseVersionService } from '../course-version/course-version.service';
import {
  parseManifest,
  isIdReferencedInManifest,
  type PinnedCurriculumTree,
} from '../course-version/course-version.manifest';
import {
  exposeQuizCount,
  LIVE_PLACEMENT,
  PLACEMENT_ORDER,
  quizPlacementInCourse,
  quizzesOnlyInChapters,
} from '../quiz/chapter-quiz';
import { CourseCompletionService } from '../course-completion/course-completion.service';
import { NotificationService } from '../notifications/notification.service';
import {
  computeLearnerPercentages,
  percentageKey,
} from '../course-version/learner-percentage';

type RegistrationReviewResult = {
  success: true;
  form: {
    id: string;
    userId: string;
    courseId: string;
    formId: string;
    courseFormId: string;
    isComplete: boolean;
    completedAt: Date | null;
    metadata: Prisma.JsonValue;
  };
};

function registrationReviewResult(
  row: UserFormCompletion,
): RegistrationReviewResult {
  return {
    success: true,
    form: {
      id: row.id,
      userId: row.userId,
      courseId: row.courseId,
      formId: row.formId,
      courseFormId: row.courseFormId,
      isComplete: row.isComplete,
      completedAt: row.completedAt,
      metadata: row.metadata,
    },
  };
}

/**
 * The advisor acts on the submission they looked at. `seen` is that
 * submission's completedAt (null while sent back); undefined from older
 * clients, which skip the check.
 */
function assertSubmissionUnchanged(
  row: UserFormCompletion,
  seen: string | null | undefined,
): void {
  if (seen === undefined) {
    return;
  }
  const stored = row.completedAt?.getTime() ?? null;
  const looked = seen === null ? null : new Date(seen).getTime();
  if (stored !== looked) {
    throw new ConflictException({
      detail:
        'The learner has changed this registration since you opened it. Reload the page to review the latest submission.',
    });
  }
}

function parseIsoDate(value: string | null): Date | null {
  if (!value) {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

@Injectable()
export class CourseService {
  private static readonly completionLogger = new Logger(CourseService.name);

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    private mail: MailService,
    private feedbackService: FeedbackService,
    private courseVersionService: CourseVersionService,
    private courseCompletion: CourseCompletionService,
    private notifications: NotificationService,
    private scormCloud: ScormCloudClient,
  ) {}

  /** True iff the learner has been certified-complete on this course. */
  private async isCourseFrozen(
    userId: string,
    courseId: string,
  ): Promise<boolean> {
    const completion = await this.prisma.courseCompletion.findUnique({
      where: { userId_courseId: { userId, courseId } },
      select: { courseCompletedAt: true },
    });
    return !!completion?.courseCompletedAt;
  }

  private shuffleArray<T>(arr: T[]): T[] {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  /** Publishes a new version after admin structural edits (add/remove module/chapter/section). */
  private async autoPublishAfterStructureChange(
    courseId: string,
    adminId: string | null | undefined,
    changeNotes: string,
  ): Promise<{ versionNumber: number; versionId: string } | null> {
    try {
      const published =
        await this.courseVersionService.autoPublishAfterStructuralChange(
          courseId,
          adminId,
          changeNotes,
        );
      // `published` is null when nothing structural changed (dedup skip) — guard
      // the deref so a skipped publish doesn't throw here and get logged as a
      // spurious "Auto-publish failed".
      if (published) {
        CourseService.completionLogger.log(
          `Auto-published v${published.versionNumber} for course ${courseId}`,
        );
      }
      return published;
    } catch (error) {
      CourseService.completionLogger.error(
        `Auto-publish failed for course ${courseId}: ${
          error?.message ?? error
        }`,
      );
      return null;
    }
  }

  private async resolveCourseIdFromModuleId(moduleId: string): Promise<string> {
    const mod = await this.prisma.module.findUnique({
      where: { id: moduleId },
      select: { courseId: true },
    });
    if (!mod) {
      throw new Error('Module not found');
    }
    return mod.courseId;
  }

  private async resolveCourseIdFromChapterId(
    chapterId: string,
  ): Promise<string> {
    const chapter = await this.prisma.chapter.findUnique({
      where: { id: chapterId },
      include: { module: { select: { courseId: true } } },
    });
    if (!chapter) {
      throw new Error('Chapter not found');
    }
    return chapter.module.courseId;
  }

  /**
   * Enumerates every learner-state table keyed by (userId, courseId, …) that
   * needs to be cleaned up when an enrollment is destroyed. This is the shared
   * source of truth for both:
   *
   *   - unAssignCourse's "hasResidualState" refusal (the 409 guard)
   *   - resetUserCourseProgress's transaction body (via wipeUserCourseState)
   *
   * Keeping both paths driven by this single enumeration prevents the failure
   * mode Claude's review caught: unassign shipped with 6 tables checked while
   * reset already deleted 13, so a learner with quiz answers and an assessment
   * attempt but no section progress passed as "clean" and the loophole was
   * only narrowed, not closed.
   *
   * Returns per-table row counts (so the 409 body can tell the admin exactly
   * what would be wiped) plus a rolled-up `hasAny` boolean.
   */
  private async probeUserCourseResidualState(
    userId: string,
    courseId: string,
  ): Promise<{
    hasAny: boolean;
    counts: {
      progressRows: number;
      chapterCompletions: number;
      moduleCompletions: number;
      courseCompleted: boolean;
      certified: boolean;
      timeSpentRows: number;
      lastSeenRows: number;
      quizProgressRows: number;
      quizAnswerRows: number;
      formCompletionRows: number;
      policyCompletionRows: number;
      policyItemCompletionRows: number;
      feedbackSubmissionRows: number;
      assessmentAttemptRows: number;
      scormRegistrationRows: number;
    };
    // Returned so the caller can forward them to wipeUserCourseState and avoid
    // the same two findMany round-trips being made twice per force-unassign.
    chapterIds: string[];
    assessmentIds: string[];
  }> {
    // QuizProgress / QuizAnswer / AssessmentAttempt aren't keyed by courseId;
    // they scope by chapterId / assessmentId. Resolve those ID sets first so
    // the counts are course-bounded and match what wipeUserCourseState will
    // actually delete.
    const [chapters, assessments] = await Promise.all([
      this.prisma.chapter.findMany({
        where: { module: { courseId } },
        select: { id: true },
      }),
      this.prisma.assessment.findMany({
        where: { courseId },
        select: { id: true },
      }),
    ]);
    const chapterIds = chapters.map((c) => c.id);
    const assessmentIds = assessments.map((a) => a.id);

    const [
      progressRows,
      chapterCompletions,
      moduleCompletions,
      courseCompletion,
      timeSpentRows,
      lastSeenRows,
      quizProgressRows,
      quizAnswerRows,
      formCompletionRows,
      policyCompletionRows,
      policyItemCompletionRows,
      feedbackSubmissionRows,
      assessmentAttemptRows,
      scormRegistrationRows,
    ] = await Promise.all([
      this.prisma.userCourseProgress.count({ where: { userId, courseId } }),
      this.prisma.userChapterCompletion.count({ where: { userId, courseId } }),
      this.prisma.userModuleCompletion.count({ where: { userId, courseId } }),
      this.prisma.courseCompletion.findUnique({
        where: { userId_courseId: { userId, courseId } },
        select: { id: true, isPassed: true, courseCompletedAt: true },
      }),
      this.prisma.sectionTimeSpent.count({ where: { userId, courseId } }),
      this.prisma.lastSeenSection.count({ where: { userId, courseId } }),
      chapterIds.length > 0
        ? this.prisma.quizProgress.count({
            where: { userId, chapterId: { in: chapterIds } },
          })
        : Promise.resolve(0),
      chapterIds.length > 0
        ? this.prisma.quizAnswer.count({
            where: { userId, chapterId: { in: chapterIds } },
          })
        : Promise.resolve(0),
      this.prisma.userFormCompletion.count({ where: { userId, courseId } }),
      this.prisma.userPolicyCompletion.count({ where: { userId, courseId } }),
      this.prisma.userPolicyItemCompletion.count({
        where: { userId, item: { policy: { courseId } } },
      }),
      this.prisma.courseFeedbackSubmission.count({
        where: { userId, courseId },
      }),
      assessmentIds.length > 0
        ? this.prisma.assessmentAttempt.count({
            where: { userId, assessmentId: { in: assessmentIds } },
          })
        : Promise.resolve(0),
      // SCORM learner state lives outside the native tables above: a learner
      // can have a Cloud registration (and a launch history) with zero rows
      // anywhere else. Counted here so every force path sees the same picture
      // the SCORM course destroy does.
      this.prisma.scormRegistration.count({ where: { userId, courseId } }),
    ]);

    const counts = {
      progressRows,
      chapterCompletions,
      moduleCompletions,
      courseCompleted: !!courseCompletion?.courseCompletedAt,
      certified: !!courseCompletion?.isPassed,
      timeSpentRows,
      lastSeenRows,
      quizProgressRows,
      quizAnswerRows,
      formCompletionRows,
      policyCompletionRows,
      policyItemCompletionRows,
      feedbackSubmissionRows,
      assessmentAttemptRows,
      scormRegistrationRows,
    };

    const hasAny =
      progressRows > 0 ||
      chapterCompletions > 0 ||
      moduleCompletions > 0 ||
      !!courseCompletion ||
      timeSpentRows > 0 ||
      lastSeenRows > 0 ||
      quizProgressRows > 0 ||
      quizAnswerRows > 0 ||
      formCompletionRows > 0 ||
      policyCompletionRows > 0 ||
      policyItemCompletionRows > 0 ||
      feedbackSubmissionRows > 0 ||
      assessmentAttemptRows > 0 ||
      scormRegistrationRows > 0;

    return { hasAny, counts, chapterIds, assessmentIds };
  }

  /**
   * Deletes every learner-state row scoped to (userId, courseId) inside the
   * supplied transaction. Shared between unAssignCourse (force path) and
   * resetUserCourseProgress so the two enumerations cannot drift.
   *
   * `options.deleteSectionTimeSpent`:
   *   - true → hard-delete SectionTimeSpent rows (unassign: enrollment gone).
   *   - false → only reset attempt counters, preserving totalSeconds
   *     (resetUserCourseProgress: the enrollment survives).
   *
   * `options.deleteScormRegistrations`:
   *   - true → delete the learner's ScormRegistration rows and return the
   *     Cloud ids they carried, so the caller can tear those down over HTTP
   *     once the transaction has committed (unassign).
   *   - false → leave them alone (resetUserCourseProgress).
   *
   * Deleting the local row is what actually closes the re-assign loophole for
   * SCORM: `ensureCloudRegistration` keys on `@@unique([userId, packageId])`
   * and mints a fresh registration id when it finds nothing, so a learner who
   * is re-assigned starts clean even if the Cloud-side delete later fails.
   * This is an explicit option rather than unconditional because a caller that
   * wipes the rows without tearing down Cloud leaks registrations silently —
   * the flag makes each caller say which it is doing.
   */
  private async wipeUserCourseState(
    tx: Prisma.TransactionClient,
    userId: string,
    courseId: string,
    options: {
      deleteSectionTimeSpent: boolean;
      deleteScormRegistrations: boolean;
      // Pre-resolved by probeUserCourseResidualState in the force-unassign
      // path so the same findMany pair isn't run again inside the interactive
      // transaction. Callers that don't have them (resetUserCourseProgress)
      // can omit and we'll resolve here.
      chapterIds?: string[];
      assessmentIds?: string[];
    },
  ): Promise<{
    sectionProgress: number;
    lastSeen: number;
    quizProgress: number;
    quizAnswers: number;
    formCompletions: number;
    policyCompletions: number;
    policyItemCompletions: number;
    feedbackSubmissions: number;
    courseCompletions: number;
    chapterCompletions: number;
    moduleCompletions: number;
    sectionTimeSpent: number;
    assessmentAttempts: number;
    scormRegistrations: number;
    /** Cloud ids the deleted rows pointed at. Empty unless the option is set. */
    scormCloudRegistrationIds: string[];
  }> {
    let chapterIds = options.chapterIds;
    let assessmentIds = options.assessmentIds;
    if (!chapterIds || !assessmentIds) {
      const [chapters, assessments] = await Promise.all([
        tx.chapter.findMany({
          where: { module: { courseId } },
          select: { id: true },
        }),
        tx.assessment.findMany({
          where: { courseId },
          select: { id: true },
        }),
      ]);
      chapterIds = chapters.map((c) => c.id);
      assessmentIds = assessments.map((a) => a.id);
    }

    const sectionProgress = await tx.userCourseProgress.deleteMany({
      where: { userId, courseId },
    });
    const lastSeen = await tx.lastSeenSection.deleteMany({
      where: { userId, courseId },
    });
    const quizProgress =
      chapterIds.length > 0
        ? await tx.quizProgress.deleteMany({
            where: { userId, chapterId: { in: chapterIds } },
          })
        : { count: 0 };
    const quizAnswers =
      chapterIds.length > 0
        ? await tx.quizAnswer.deleteMany({
            where: { userId, chapterId: { in: chapterIds } },
          })
        : { count: 0 };
    const formCompletions = await tx.userFormCompletion.deleteMany({
      where: { userId, courseId },
    });
    const policyCompletions = await tx.userPolicyCompletion.deleteMany({
      where: { userId, courseId },
    });
    const policyItemCompletions = await tx.userPolicyItemCompletion.deleteMany({
      where: { userId, item: { policy: { courseId } } },
    });
    const feedbackSubmissions = await tx.courseFeedbackSubmission.deleteMany({
      where: { userId, courseId },
    });
    const courseCompletions = await tx.courseCompletion.deleteMany({
      where: { userId, courseId },
    });
    const chapterCompletions = await tx.userChapterCompletion.deleteMany({
      where: { userId, courseId },
    });
    const moduleCompletions = await tx.userModuleCompletion.deleteMany({
      where: { userId, courseId },
    });
    let sectionTimeSpentCount = 0;
    if (options.deleteSectionTimeSpent) {
      const res = await tx.sectionTimeSpent.deleteMany({
        where: { userId, courseId },
      });
      sectionTimeSpentCount = res.count;
    } else {
      // resetUserCourseProgress semantics: keep the row (preserve totalSeconds
      // as an engagement metric) but reset the attempt counters.
      const res = await tx.sectionTimeSpent.updateMany({
        where: { userId, courseId },
        data: {
          totalAttempts: 0,
          firstAttemptAt: null,
          lastAttemptAt: null,
        },
      });
      sectionTimeSpentCount = res.count;
    }
    const assessmentAttempts =
      assessmentIds.length > 0
        ? await tx.assessmentAttempt.deleteMany({
            where: { userId, assessmentId: { in: assessmentIds } },
          })
        : { count: 0 };

    // Read the Cloud ids and delete the rows in the same transaction. The
    // caller's residual probe ran outside it, so a launch that landed in
    // between would have created a registration the probe never saw — reading
    // here rather than reusing the probe's list is what stops that row's Cloud
    // registration from being orphaned with nobody holding its id.
    let scormCloudRegistrationIds: string[] = [];
    let scormRegistrationCount = 0;
    if (options.deleteScormRegistrations) {
      const rows = await tx.scormRegistration.findMany({
        where: { userId, courseId },
        select: { scormCloudRegistrationId: true },
      });
      scormCloudRegistrationIds = rows.map((r) => r.scormCloudRegistrationId);
      const deleted = await tx.scormRegistration.deleteMany({
        where: { userId, courseId },
      });
      scormRegistrationCount = deleted.count;
    }

    return {
      scormRegistrations: scormRegistrationCount,
      scormCloudRegistrationIds,
      sectionProgress: sectionProgress.count,
      lastSeen: lastSeen.count,
      quizProgress: quizProgress.count,
      quizAnswers: quizAnswers.count,
      formCompletions: formCompletions.count,
      policyCompletions: policyCompletions.count,
      policyItemCompletions: policyItemCompletions.count,
      feedbackSubmissions: feedbackSubmissions.count,
      courseCompletions: courseCompletions.count,
      chapterCompletions: chapterCompletions.count,
      moduleCompletions: moduleCompletions.count,
      sectionTimeSpent: sectionTimeSpentCount,
      assessmentAttempts: assessmentAttempts.count,
    };
  }

  /**
   * Builds the delete-response `message` string when a live row was archived
   * instead of hard-deleted (because it is referenced by a published version).
   * The response now carries `outcome`, `stillServedTo`, and
   * `versionsReferencing` in structured form for the FE; this string is the
   * human-friendly summary the admin sees in a toast.
   *
   * Example:
   *   "Archived — hidden from new users, but still shown to 12 active users
   *    on Version 3, 2."
   */
  private buildArchiveMessage(
    entity: 'Module' | 'Chapter' | 'Section' | 'Quiz',
    stillServedTo: number,
    versions: Array<{ versionNumber: number }>,
  ): string {
    // Delegates to CourseVersionService.buildArchiveMessage so QuizService and
    // CourseService produce identical wording.
    return this.courseVersionService.buildArchiveMessage(
      entity,
      stillServedTo,
      versions,
    );
  }

  /**
   * Archiving a module/chapter/section/quiz is the highest-consequence
   * structural action an admin takes — a section referenced by v3 is still
   * shown to every learner pinned to v3 even though it "disappeared" from
   * the admin list. Prior to this audit write, that action left no trace at
   * all; only the follow-up auto-publish (which the admin doesn't attribute
   * to their own click) hit the log.
   *
   * Best-effort — never throws — delegates to CourseVersionService.writeAudit
   * so all admin audit rows go through the same denormalisation and
   * failure-swallow path.
   */
  private async writeArchiveAudit(params: {
    adminId?: string;
    entity: 'Module' | 'Chapter' | 'Section' | 'Quiz';
    targetId: string;
    courseId: string;
    title?: string | null;
    stillServedTo: number;
    versions: Array<{
      versionId: string;
      versionNumber: number;
      status: string;
      enrollmentCount: number;
    }>;
  }): Promise<void> {
    if (!params.adminId) return;
    await this.courseVersionService.writeAudit({
      adminId: params.adminId,
      action: `ARCHIVE_${params.entity.toUpperCase()}`,
      targetType: params.entity,
      targetId: params.targetId,
      courseId: params.courseId,
      metadata: {
        title: params.title ?? null,
        stillServedTo: params.stillServedTo,
        versions: params.versions.map((v) => ({
          versionNumber: v.versionNumber,
          status: v.status,
          enrollmentCount: v.enrollmentCount,
        })),
      },
    });
  }

  private assertValidOrderingItems(
    items: { id: string }[],
    correctOrder: string[],
  ): void {
    const ids = new Set(items.map((i) => i.id));
    if (ids.size !== items.length) {
      throw new Error('Ordering items must have unique ids');
    }
    if (correctOrder.length !== ids.size) {
      throw new Error('correctOrder must list each item id exactly once');
    }
    for (const id of correctOrder) {
      if (!ids.has(id)) {
        throw new Error(`correctOrder references unknown id: ${id}`);
      }
    }
  }

  /**
   * Admin feedback input -> what to store on `sections.feedback` (see
   * section-feedback.ts). `undefined` = not touched; `Prisma.DbNull` clears.
   * A lesson link must be a lesson of the same course and not the activity
   * itself; a link to a lesson that no longer exists is dropped so a stale
   * link never blocks a save.
   */
  private async prepareSectionFeedback(
    raw: unknown,
    shape: { type?: string | null; options?: unknown; items?: unknown; config?: unknown },
    chapterId: string,
    selfId?: string,
  ): Promise<Prisma.InputJsonValue | typeof Prisma.DbNull | undefined> {
    if (raw === undefined) return undefined;
    if (raw !== null && !FEEDBACK_SECTION_TYPES.has(String(shape.type))) {
      return Prisma.DbNull;
    }
    const normalized = normalizeSectionFeedback(raw, sectionFeedbackKeys(shape));
    if (normalized === undefined || normalized === Prisma.DbNull) {
      return normalized;
    }
    const feedback = normalized as SectionFeedback;
    const ids = sectionReviewIds(feedback);
    if (selfId && ids.includes(selfId)) {
      throw new BadRequestException(
        'An activity cannot send learners back to itself. Pick the lesson that teaches it.',
      );
    }
    if (ids.length === 0) return feedback as Prisma.InputJsonValue;
    const courseId = await this.resolveCourseIdFromChapterId(chapterId);
    const rows = await this.prisma.section.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        chapter: { select: { module: { select: { courseId: true } } } },
      },
    });
    // Only lessons of this course: a link to another course (e.g. left
    // behind when the activity was moved) is dropped like a dead one, so it
    // never blocks a save. The admin picker only offers this course's lessons.
    const found = new Set(
      rows
        .filter((row) => row.chapter?.module?.courseId === courseId)
        .map((row) => row.id),
    );
    if (ids.every((id) => found.has(id))) {
      return feedback as Prisma.InputJsonValue;
    }
    const kept = filterSectionReviews(feedback, (id) => found.has(id));
    return Object.keys(kept).length
      ? (kept as Prisma.InputJsonValue)
      : Prisma.DbNull;
  }

  /**
   * Learner payload: each activity's feedback in a clean shape plus
   * `reviewLessons`, the lessons its links point to (by section id), with
   * one query for the whole chapter. A version-pinned learner's links are
   * resolved in THEIR version's tree (`pinnedTree`): where the lesson sits
   * there, and nothing for a lesson their version lacks. A live learner gets
   * only the course's live, active lessons. The page still checks a lesson
   * is served before it offers the link (as for quiz feedback).
   */
  private async attachSectionFeedbackForLearner(
    sections: Array<Record<string, any>>,
    courseId: string,
    pinnedTree?: PinnedCurriculumTree,
  ): Promise<void> {
    // Each section's lesson links: its activity feedback, plus any
    // multiple-choice blocks embedded in its text.
    const linksOf = new Map<Record<string, any>, string[]>();
    for (const section of sections) {
      const feedback = FEEDBACK_SECTION_TYPES.has(String(section.type))
        ? readSectionFeedback(section.feedback)
        : {};
      const hasFeedback = Object.keys(feedback).length > 0;
      section.feedback = hasFeedback ? feedback : null;
      const links = [
        ...new Set([
          ...(hasFeedback ? sectionReviewIds(feedback) : []),
          ...safeEmbeddedMcqReviewIds(section.description),
        ]),
        // A lesson never sends learners back to itself.
      ].filter((id) => id !== section.id);
      if (hasFeedback || links.length > 0) linksOf.set(section, links);
    }
    const ids = [...new Set([...linksOf.values()].flat())];
    const lessons = new Map<string, SectionReviewLessons[string]>();
    if (ids.length > 0 && pinnedTree) {
      const wanted = new Set(ids);
      for (const mod of pinnedTree.modules) {
        for (const ch of mod.chapters) {
          for (const sec of ch.sections) {
            if (!wanted.has(sec.id)) continue;
            lessons.set(sec.id, {
              sectionId: sec.id,
              title: sec.title,
              chapterId: ch.sourceChapterId,
              chapterTitle: ch.title,
              moduleId: mod.sourceModuleId,
            });
          }
        }
      }
    } else if (ids.length > 0) {
      const rows = await this.prisma.section.findMany({
        where: {
          id: { in: ids },
          isArchived: false,
          isActive: true,
          chapter: { module: { courseId } },
        },
        select: {
          id: true,
          title: true,
          chapterId: true,
          chapter: { select: { title: true, moduleId: true } },
        },
      });
      for (const row of rows) {
        lessons.set(row.id, {
          sectionId: row.id,
          title: row.title,
          chapterId: row.chapterId,
          chapterTitle: row.chapter.title,
          moduleId: row.chapter.moduleId,
        });
      }
    }
    for (const [section, links] of linksOf) {
      const map: SectionReviewLessons = {};
      for (const id of links) {
        const lesson = lessons.get(id);
        if (lesson) map[id] = lesson;
      }
      section.reviewLessons = map;
    }
  }

  private sanitizeLessonSectionForStudent(
    section: Record<string, unknown>,
  ): void {
    if (section.type === SectionType.ORDERING) {
      section.config = null;
    } else if (section.type === SectionType.MATCHING) {
      const cfg = section.config as {
        pairs?: Array<{ id: string; left: string; right: string }>;
      } | null;
      if (cfg?.pairs?.length) {
        const categories = this.shuffleArray(
          cfg.pairs.map((p) => ({ id: p.id, text: p.right })),
        );
        section.config = {
          pairs: cfg.pairs.map((p) => ({ id: p.id, left: p.left })),
          categories,
        };
      }
    }
  }

  async markFormComplete(
    userId: string,
    userRole: Role,
    courseId: string,
    formId: string,
    metadata: Record<string, unknown> | undefined,
    courseFormId: string,
    /**
     * `changesRequested.requestedAt` of the request the learner was answering,
     * when resubmitting a registration that was sent back. Older clients omit it.
     */
    seenChangesRequestedAt?: string,
  ): Promise<any> {
    // Links in older emails, notifications and bookmarks carry the course
    // form id from when they were made, and a course save may have replaced
    // that row since. Fall back to course + form, which is stable.
    const courseForm =
      (await this.prisma.courseForm.findUnique({
        where: { id: courseFormId },
      })) ??
      (await this.prisma.courseForm.findUnique({
        where: { courseId_formId: { courseId, formId } },
      }));
    if (!courseForm) {
      throw new BadRequestException({
        detail:
          'Invalid courseFormId: that course form assignment was not found',
      });
    }
    if (courseForm.courseId !== courseId || courseForm.formId !== formId) {
      throw new BadRequestException({
        detail: 'courseFormId does not match the given courseId and formId',
      });
    }

    const enrollment = await assertEnrollmentUsable(
      this.prisma,
      userId,
      courseId,
      userRole,
    );

    // A learner can only submit a form that is attached to the course and was
    // part of it for their enrolment. An old link to a removed form, or to one
    // added after they enrolled, must not create a submission or email every
    // admin. (Whether it is *required* of them is a separate question.)
    if (
      userRole === Role.user &&
      (courseForm.detachedAt ||
        !courseFormAttachedForEnrollment(courseForm, enrollment.createdAt))
    ) {
      throw new BadRequestException({
        detail: 'This form is not part of your enrolment on this course',
      });
    }

    const alreadyCompleted = (row: UserFormCompletion) => ({
      alreadyCompleted: true,
      id: row.id,
      courseFormId: row.courseFormId,
      formId: row.formId,
      completedAt: row.completedAt,
      metadata: row.metadata,
    });

    const existing = await this.prisma.userFormCompletion.findUnique({
      where: {
        userId_courseId_formId: { userId, courseId, formId },
      },
    });
    if (existing?.isComplete) {
      return alreadyCompleted(existing);
    }

    // Only the current (v2) registration form goes through advisor approval;
    // a submission without its version would be read as a legacy form and
    // skip it. The app has submitted v2 only since August, so nothing honest
    // is refused here.
    if (formId === 'registration-form' && !isV2BookingMetadata(metadata)) {
      throw new BadRequestException({
        detail:
          'This registration form is out of date. Reload the page and submit the current form.',
      });
    }

    // A learner never writes the advisor's part of a registration form. On a
    // resubmission after the advisor sent it back, the review trail carries
    // over from the stored row and the old review is dropped: the new
    // submission waits for a fresh decision.
    const completedAt = new Date();
    let storedMetadata: Record<string, unknown> = metadata ?? {};
    const changesRequest =
      formId === 'registration-form' && existing
        ? getChangesRequest(existing.metadata)
        : null;
    if (
      changesRequest &&
      seenChangesRequestedAt !== undefined &&
      seenChangesRequestedAt !== changesRequest.requestedAt
    ) {
      throw new ConflictException({
        detail:
          'Your learning advisor updated their request while you were editing this form. Reload the page to see what they asked for now, then submit again.',
      });
    }
    if (formId === 'registration-form') {
      storedMetadata = learnerPartOfMetadata(metadata);
      if (existing) {
        const history = changesRequest
          ? appendReviewHistory(existing.metadata, {
              action: 'RESUBMITTED',
              at: completedAt.toISOString(),
              round: getResubmissionRound(existing.metadata) + 1,
              replaced: {
                completedAt: changesRequest.previousCompletedAt,
                metadata: learnerPartOfMetadata(existing.metadata),
              },
            })
          : getReviewHistory(existing.metadata);
        if (history.length > 0) {
          storedMetadata.reviewHistory = history;
        }
      }
    }

    // Only the call that turns the row complete runs the side effects below,
    // so a double submit cannot email the admins or the learner twice.
    const data = {
      isComplete: true,
      completedAt,
      metadata: storedMetadata as Prisma.InputJsonValue,
      courseFormId: courseForm.id,
    };
    let completion: UserFormCompletion;
    if (existing) {
      // A resubmission must also be based on the advisor's latest request: if
      // they changed or withdrew it meanwhile, the learner has to see that.
      const claimed = await this.prisma.userFormCompletion.updateMany({
        where: changesRequest
          ? {
              id: existing.id,
              isComplete: false,
              updatedAt: existing.updatedAt,
            }
          : { id: existing.id, isComplete: false },
        data,
      });
      const current = await this.prisma.userFormCompletion.findUnique({
        where: { id: existing.id },
      });
      if (claimed.count === 0) {
        if (changesRequest && current && !current.isComplete) {
          throw new ConflictException({
            detail:
              'Your learning advisor updated this registration while you were editing it. Reload the page to see their latest comments, then submit again.',
          });
        }
        return alreadyCompleted(current ?? existing);
      }
      completion = current ?? existing;
    } else {
      try {
        completion = await this.prisma.userFormCompletion.create({
          data: { userId, courseId, formId, ...data },
        });
      } catch (error) {
        if (
          !(error instanceof Prisma.PrismaClientKnownRequestError) ||
          error.code !== 'P2002'
        ) {
          throw error;
        }
        const winner = await this.prisma.userFormCompletion.findUnique({
          where: {
            userId_courseId_formId: { userId, courseId, formId },
          },
        });
        if (!winner) throw error;
        return alreadyCompleted(winner);
      }
    }

    try {
      await promoteFormPhotoToUserIfMissing(this.prisma, userId, metadata);
    } catch (photoErr) {
      const msg =
        photoErr instanceof Error ? photoErr.message : String(photoErr);
      CourseService.completionLogger.warn(
        `Form photo promotion failed for user ${userId}: ${msg}`,
      );
    }

    if (changesRequest && existing) {
      try {
        await replacePromotedFormPhoto(
          this.prisma,
          userId,
          existing.metadata,
          storedMetadata,
        );
      } catch (photoErr) {
        const msg =
          photoErr instanceof Error ? photoErr.message : String(photoErr);
        CourseService.completionLogger.warn(
          `Resubmitted form photo replacement failed for user ${userId}: ${msg}`,
        );
      }
    }

    try {
      await promoteFormAddressToUserIfMissing(this.prisma, userId, metadata);
    } catch (addressErr) {
      const msg =
        addressErr instanceof Error ? addressErr.message : String(addressErr);
      CourseService.completionLogger.warn(
        `Form address promotion failed for user ${userId}: ${msg}`,
      );
    }

    try {
      await this.notifyRegistrationSubmittedIfV2({
        learnerUserId: userId,
        courseId,
        formId,
        courseFormId: courseForm.id,
        metadata,
        resubmissionRound: getResubmissionRound(storedMetadata),
      });
    } catch (notifyErr) {
      const msg =
        notifyErr instanceof Error ? notifyErr.message : String(notifyErr);
      CourseService.completionLogger.warn(
        `Registration submit notify failed for user ${userId}: ${msg}`,
      );
    }

    return completion;
  }

  /**
   * Admin-only advisor review of a v2 registration form. Writes the advisor's
   * part of the metadata; the learner's answers are kept as stored, never
   * taken from the request, so a stale review tab cannot overwrite a newer
   * submission. Deciding on a form that was sent back withdraws the request:
   * the learner's original submission stands again.
   */
  async updateFormMetadata(
    adminId: string,
    adminRole: Role,
    learnerUserId: string,
    courseId: string,
    formId: string,
    courseFormId: string,
    metaData: Record<string, unknown>,
    submissionCompletedAt?: string | null,
  ): Promise<RegistrationReviewResult> {
    if (adminRole !== Role.admin) {
      throw new ForbiddenException({
        detail: 'Only admins can review registration forms',
      });
    }

    if (formId !== 'registration-form') {
      throw new BadRequestException({
        detail: 'Advisor review is only supported for registration-form',
      });
    }

    assertValidAdvisorReviewMetadata(metaData);

    const existing = await this.findRegistrationSubmission(
      learnerUserId,
      courseId,
      formId,
      courseFormId,
    );
    if (!isV2BookingMetadata(existing.metadata)) {
      throw new BadRequestException({
        detail:
          'Advisor review is only allowed for v2 registration forms (GWTC/IQA-R0014 · 15/08/2026)',
      });
    }
    assertSubmissionUnchanged(existing, submissionCompletedAt);

    const now = new Date();
    const changesRequest = getChangesRequest(existing.metadata);
    // Leaving it Pending would lock the form again with nothing for the
    // learner to do: the very dead end sending it back exists to avoid.
    if (
      changesRequest &&
      getAdvisorRegistrationStatus(metaData) === 'Pending'
    ) {
      throw new BadRequestException({
        detail:
          'This registration is with the learner to update. Approve or reject it, or update your request to the learner.',
      });
    }
    const history = changesRequest
      ? appendReviewHistory(existing.metadata, {
          action: 'REQUEST_WITHDRAWN',
          at: now.toISOString(),
          byId: adminId,
        })
      : getReviewHistory(existing.metadata);
    const metadata: Record<string, unknown> = {
      ...learnerPartOfMetadata(existing.metadata),
      advisor: metaData.advisor,
      advisorSignature: metaData.advisorSignature,
      advisorDate: metaData.advisorDate,
      ...(history.length > 0 ? { reviewHistory: history } : {}),
    };

    const updated = await this.writeAdvisorUpdate(existing, {
      metadata: metadata as Prisma.InputJsonValue,
      ...(changesRequest
        ? {
            isComplete: true,
            completedAt:
              parseIsoDate(changesRequest.previousCompletedAt) ?? now,
          }
        : {}),
    });

    try {
      await this.notifyRegistrationReviewed({
        learnerUserId,
        courseId,
        metadata,
      });
    } catch (notifyErr) {
      const msg =
        notifyErr instanceof Error ? notifyErr.message : String(notifyErr);
      CourseService.completionLogger.warn(
        `Registration review notify failed for user ${learnerUserId}: ${msg}`,
      );
    }

    return registrationReviewResult(updated);
  }

  /**
   * Admin sends a v2 registration form back for the learner to update. The
   * submission becomes editable again and stays out of the approval queue
   * until the learner resubmits; course content stays locked meanwhile.
   * Sending back again while waiting replaces the request.
   */
  async requestFormChanges(args: {
    adminId: string;
    adminRole: Role;
    learnerUserId: string;
    courseId: string;
    formId: string;
    courseFormId: string;
    comments: string;
    submissionCompletedAt?: string | null;
  }): Promise<RegistrationReviewResult> {
    if (args.adminRole !== Role.admin) {
      throw new ForbiddenException({
        detail: 'Only admins can send a registration back to the learner',
      });
    }
    if (args.formId !== 'registration-form') {
      throw new BadRequestException({
        detail: 'Only the registration form can be sent back to the learner',
      });
    }
    const comments = (args.comments ?? '').trim();
    if (!comments) {
      throw new BadRequestException({
        detail: 'Tell the learner what they need to change',
      });
    }
    if (comments.length > 2000) {
      throw new BadRequestException({
        detail: 'Comments must be 2000 characters or fewer',
      });
    }

    const existing = await this.findRegistrationSubmission(
      args.learnerUserId,
      args.courseId,
      args.formId,
      args.courseFormId,
    );
    if (!isV2BookingMetadata(existing.metadata)) {
      throw new BadRequestException({
        detail:
          'Only v2 registration forms (GWTC/IQA-R0014 · 15/08/2026) can be sent back to the learner',
      });
    }
    if (!existing.isComplete && !getChangesRequest(existing.metadata)) {
      throw new BadRequestException({
        detail: 'The learner has not submitted this registration form yet',
      });
    }
    assertSubmissionUnchanged(existing, args.submissionCompletedAt);

    // Sending it back is only useful if the learner can submit it again;
    // otherwise it would lock them out of the course for good. Resubmitting
    // runs the learner's enrolment check, so the same check applies here.
    const [courseForm, enrollment, admin] = await Promise.all([
      this.prisma.courseForm.findUnique({
        where: {
          courseId_formId: { courseId: args.courseId, formId: args.formId },
        },
      }),
      assertEnrollmentUsable(
        this.prisma,
        args.learnerUserId,
        args.courseId,
        Role.user,
      ).catch((error: unknown) => {
        if (error instanceof ForbiddenException) {
          return null;
        }
        throw error;
      }),
      this.prisma.user.findUnique({
        where: { id: args.adminId },
        select: { firstName: true, lastName: true },
      }),
    ]);
    if (!enrollment) {
      throw new BadRequestException({
        detail:
          "This learner's enrolment on the course is inactive or their access has expired, so they could not resubmit. Reactivate it first.",
      });
    }
    if (
      !courseForm ||
      courseForm.detachedAt ||
      !courseFormAttachedForEnrollment(courseForm, enrollment.createdAt)
    ) {
      throw new BadRequestException({
        detail:
          "The registration form is no longer part of this learner's course, so they could not resubmit it",
      });
    }

    const requestedAt = new Date();
    const metadata = sendBackMetadata(existing.metadata, {
      at: requestedAt,
      byId: args.adminId,
      byName:
        `${admin?.firstName ?? ''} ${admin?.lastName ?? ''}`.trim() || null,
      comments,
      submissionCompletedAt: existing.completedAt,
    });

    const updated = await this.writeAdvisorUpdate(existing, {
      isComplete: false,
      completedAt: null,
      metadata: metadata as Prisma.InputJsonValue,
    });

    try {
      await this.notifyRegistrationChangesRequested({
        learnerUserId: args.learnerUserId,
        courseId: args.courseId,
        courseFormId: courseForm.id,
        comments,
        requestedAt: requestedAt.toISOString(),
      });
    } catch (notifyErr) {
      const msg =
        notifyErr instanceof Error ? notifyErr.message : String(notifyErr);
      CourseService.completionLogger.warn(
        `Registration changes-requested notify failed for user ${args.learnerUserId}: ${msg}`,
      );
    }

    return registrationReviewResult(updated);
  }

  /**
   * The submission is unique per (learner, course, form), and that is what is
   * reviewed. courseFormId comes from links in notifications and emails, which
   * keep the id of the course form row that existed when the learner
   * submitted; a course save may have replaced that row since (as on 17 Oct),
   * so a stale id must not block the review.
   */
  private async findRegistrationSubmission(
    learnerUserId: string,
    courseId: string,
    formId: string,
    courseFormId: string,
  ): Promise<UserFormCompletion> {
    const existing = await this.prisma.userFormCompletion.findUnique({
      where: {
        userId_courseId_formId: {
          userId: learnerUserId,
          courseId,
          formId,
        },
      },
    });
    if (!existing) {
      throw new BadRequestException({
        detail: 'No registration form submission was found for this user',
      });
    }
    if (existing.courseFormId !== courseFormId) {
      CourseService.completionLogger.warn(
        `Advisor review for user ${learnerUserId}, course ${courseId} sent stale courseFormId ${courseFormId}; reviewing submission on ${existing.courseFormId}`,
      );
    }
    return existing;
  }

  /**
   * Writes an advisor change only if the row is still the one the decision was
   * based on, so a concurrent learner resubmission or another advisor's save
   * is never silently overwritten.
   */
  private async writeAdvisorUpdate(
    existing: UserFormCompletion,
    data: Prisma.UserFormCompletionUpdateManyMutationInput,
  ): Promise<UserFormCompletion> {
    const written = await this.prisma.userFormCompletion.updateMany({
      where: { id: existing.id, updatedAt: existing.updatedAt },
      data,
    });
    const updated =
      written.count > 0
        ? await this.prisma.userFormCompletion.findUnique({
            where: { id: existing.id },
          })
        : null;
    if (!updated) {
      throw new ConflictException({
        detail:
          'This registration changed while you were reviewing it. Reload the page to see the latest version.',
      });
    }
    return updated;
  }

  private async notifyRegistrationSubmittedIfV2(args: {
    learnerUserId: string;
    courseId: string;
    formId: string;
    courseFormId: string;
    metadata: Record<string, unknown> | undefined;
    /** 0 for a first submission, n for the n-th resubmission after a send-back. */
    resubmissionRound: number;
  }): Promise<void> {
    if (args.formId !== 'registration-form' || !isV2BookingMetadata(args.metadata)) {
      return;
    }
    const resubmitted = args.resubmissionRound > 0;
    // First submissions keep their original key; each resubmission needs its
    // own, or the admins would never hear about it.
    const roundSuffix = resubmitted ? `:r${args.resubmissionRound}` : '';

    const [learner, course, admins] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: args.learnerUserId },
        select: { id: true, email: true, firstName: true, lastName: true },
      }),
      this.prisma.course.findUnique({
        where: { id: args.courseId },
        select: { title: true },
      }),
      this.prisma.user.findMany({
        where: { role: Role.admin, deletedAt: null },
        select: { id: true },
      }),
    ]);
    if (!learner || !course) {
      return;
    }

    const studentName =
      `${learner.firstName ?? ''} ${learner.lastName ?? ''}`.trim() ||
      'A learner';
    const adminIds = admins.map((a) => a.id);

    if (adminIds.length > 0) {
      await this.notifications.createNotificationForMany({
        userIds: adminIds,
        emailCcAddresses: [ADMIN_EMAIL],
        type: NotificationType.REGISTRATION_SUBMITTED,
        message: `${studentName} ${
          resubmitted ? 'resubmitted' : 'submitted'
        } a registration form for ${course.title}`,
        payload: {
          userId: learner.id,
          courseId: args.courseId,
          courseTitle: course.title,
          formId: args.formId,
          courseFormId: args.courseFormId,
          studentFirstName: learner.firstName,
          studentLastName: learner.lastName,
          resubmitted,
        },
        groupKey: `registration-submitted:${args.courseId}`,
        dedupeKeyFor: (adminId) =>
          `registration-submitted:${args.courseFormId}:${learner.id}:${adminId}${roundSuffix}`,
        referenceId: args.courseId,
        commenterId: learner.id,
        email: {
          excludeUserId: learner.id,
          build: (recipient) => ({
            kind: 'REGISTRATION_SUBMITTED',
            to: recipient.email,
            userId: recipient.id,
            recipientFirstName: recipient.firstName,
            studentName,
            courseTitle: course.title,
            learnerUserId: learner.id,
            courseId: args.courseId,
            courseFormId: args.courseFormId,
            resubmitted,
          }),
        },
      });
    } else {
      await this.mail.sendNotificationEmail({
        kind: 'REGISTRATION_SUBMITTED',
        to: ADMIN_EMAIL,
        userId: null,
        recipientFirstName: 'there',
        studentName,
        courseTitle: course.title,
        learnerUserId: learner.id,
        courseId: args.courseId,
        courseFormId: args.courseFormId,
        resubmitted,
      });
    }

    if (learner.email) {
      await this.mail.sendRegistrationReceived({
        to: learner.email,
        userId: learner.id,
        firstName: learner.firstName,
        courseTitle: course.title,
        courseId: args.courseId,
      });
    }
  }

  private async notifyRegistrationReviewed(args: {
    learnerUserId: string;
    courseId: string;
    metadata: Record<string, unknown>;
  }): Promise<void> {
    const status = getAdvisorRegistrationStatus(args.metadata);
    if (!status) {
      return;
    }
    const comments = getAdvisorComments(args.metadata);
    // The same decision again is not news; after a send-back, a withdrawal
    // or a resubmission (each one a review event) it is. Forms that never
    // went through one keep their original key.
    const history = getReviewHistory(args.metadata);
    const lastEvent = history[history.length - 1];
    const eventSuffix = lastEvent ? `:h${lastEvent.at}` : '';

    const [learner, course] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: args.learnerUserId },
        select: { id: true, firstName: true },
      }),
      this.prisma.course.findUnique({
        where: { id: args.courseId },
        select: { title: true },
      }),
    ]);
    if (!learner || !course) {
      return;
    }

    await this.notifications.createNotification({
      userId: learner.id,
      type: NotificationType.REGISTRATION_REVIEWED,
      message: `Your registration for ${course.title} is ${status}`,
      payload: {
        courseId: args.courseId,
        courseTitle: course.title,
        registrationStatus: status,
        comments,
      },
      groupKey: `registration-reviewed:${args.courseId}`,
      dedupeKey: `registration-reviewed:${args.courseId}:${learner.id}:${status}:${
        comments ?? ''
      }${eventSuffix}`,
      referenceId: args.courseId,
      email: {
        build: (recipient) => ({
          kind: 'REGISTRATION_REVIEWED',
          to: recipient.email,
          userId: recipient.id,
          recipientFirstName: recipient.firstName,
          courseTitle: course.title,
          courseId: args.courseId,
          registrationStatus: status,
          comments,
        }),
      },
    });
  }

  private async notifyRegistrationChangesRequested(args: {
    learnerUserId: string;
    courseId: string;
    courseFormId: string;
    comments: string;
    requestedAt: string;
  }): Promise<void> {
    const [learner, course] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: args.learnerUserId },
        select: { id: true, firstName: true },
      }),
      this.prisma.course.findUnique({
        where: { id: args.courseId },
        select: { title: true },
      }),
    ]);
    if (!learner || !course) {
      return;
    }

    await this.notifications.createNotification({
      userId: learner.id,
      type: NotificationType.REGISTRATION_REVIEWED,
      message: `Your learning advisor asked you to update your registration for ${course.title}`,
      payload: {
        courseId: args.courseId,
        courseTitle: course.title,
        registrationStatus: 'Pending',
        comments: args.comments,
        changesRequested: true,
        formId: 'registration-form',
        courseFormId: args.courseFormId,
      },
      groupKey: `registration-reviewed:${args.courseId}`,
      dedupeKey: `registration-changes-requested:${args.courseId}:${learner.id}:${args.requestedAt}`,
      referenceId: args.courseId,
      email: {
        build: (recipient) => ({
          kind: 'REGISTRATION_REVIEWED',
          to: recipient.email,
          userId: recipient.id,
          recipientFirstName: recipient.firstName,
          courseTitle: course.title,
          courseId: args.courseId,
          registrationStatus: 'Pending',
          comments: args.comments,
          changesRequested: true,
          courseFormId: args.courseFormId,
        }),
      },
    });
  }

  /** Which requirement forms exist for the course and whether the current user completed them. */
  async getStudentCourseFormsStatus(
    userId: string,
    userRole: Role,
    courseId: string,
  ): Promise<{
    courseId: string;
    forms: Array<{
      courseFormId: string;
      formId: string;
      formName: string;
      isRequired: boolean;
      isComplete: boolean;
      completedAt: Date | null;
    }>;
  }> {
    const enrollment = await assertEnrollmentUsable(
      this.prisma,
      userId,
      courseId,
      userRole,
    );

    const forms = await this.prisma.courseForm.findMany({
      where: { courseId, detachedAt: null },
      orderBy: { createdAt: 'asc' },
      include: {
        userFormCompletions: {
          where: { userId },
          take: 1,
        },
      },
    });

    // Learners see the forms that were part of the course for their
    // enrolment, and each is flagged required only if it applies to them.
    const isLearner = userRole === Role.user;
    const visibleForms = isLearner
      ? forms.filter((f) =>
          courseFormAttachedForEnrollment(f, enrollment.createdAt),
        )
      : forms;

    return {
      courseId,
      forms: visibleForms.map((f) => {
        const c = f.userFormCompletions[0];
        return {
          courseFormId: f.id,
          formId: f.formId,
          formName: f.formName,
          isRequired: isLearner
            ? f.isRequired &&
              courseFormAppliesToEnrollment(f, enrollment.createdAt)
            : f.isRequired,
          isComplete: c?.isComplete ?? false,
          completedAt: c?.completedAt ?? null,
        };
      }),
    };
  }

  /**
   * Course forms for a user, including submitted answers (e.g. registration
   * form metadata). A form removed from the course still appears, flagged
   * isDetached, when the learner submitted it, so the record stays reviewable.
   */
  private async getCourseFormsWithMetadataForUser(
    userId: string,
    courseId: string,
  ): Promise<
    Array<{
      courseFormId: string;
      formId: string;
      formName: string;
      isRequired: boolean;
      isDetached: boolean;
      isComplete: boolean;
      completedAt: Date | null;
      metadata: Prisma.JsonValue | null;
    }>
  > {
    const forms = await this.prisma.courseForm.findMany({
      where: {
        courseId,
        OR: [
          { detachedAt: null },
          { userFormCompletions: { some: { userId } } },
        ],
      },
      orderBy: { createdAt: 'asc' },
      include: {
        userFormCompletions: {
          where: { userId },
          take: 1,
          select: {
            isComplete: true,
            completedAt: true,
            metadata: true,
          },
        },
      },
    });

    return forms.map((f) => {
      const c = f.userFormCompletions[0];
      return {
        courseFormId: f.id,
        formId: f.formId,
        formName: f.formName,
        isRequired: f.isRequired,
        isDetached: f.detachedAt !== null,
        isComplete: c?.isComplete ?? false,
        completedAt: c?.completedAt ?? null,
        metadata: c?.metadata ?? null,
      };
    });
  }

  /** Course completion feedback form + this learner's submission (if any). */
  private async getCourseFeedbackForUserReport(
    userId: string,
    courseId: string,
  ): Promise<{
    formName: string;
    isRequired: boolean;
    isActive: boolean;
    isSubmitted: boolean;
    submittedAt: Date | null;
    formVersion: string | null;
    meanRating: number | null;
    overallRating: string | null;
    learnerEmail: string | null;
    responses: Prisma.JsonValue | null;
  } | null> {
    const [form, submission] = await Promise.all([
      this.prisma.courseFeedbackForm.findUnique({
        where: { courseId },
        select: { formName: true, isRequired: true, isActive: true },
      }),
      this.prisma.courseFeedbackSubmission.findUnique({
        where: { userId_courseId: { userId, courseId } },
        select: {
          submittedAt: true,
          formVersion: true,
          meanRating: true,
          overallRating: true,
          learnerEmail: true,
          responses: true,
        },
      }),
    ]);

    if (!form) return null;

    return {
      formName: form.formName,
      isRequired: form.isRequired,
      isActive: form.isActive,
      isSubmitted: !!submission,
      submittedAt: submission?.submittedAt ?? null,
      formVersion: submission?.formVersion ?? null,
      meanRating:
        submission?.meanRating != null ? Number(submission.meanRating) : null,
      overallRating: submission?.overallRating ?? null,
      learnerEmail: submission?.learnerEmail ?? null,
      responses: submission?.responses ?? null,
    };
  }

  private async fetchReportActivityData(
    userId: string,
    courseId: string,
    chapterIds: string[],
  ) {
    const [
      progressRows,
      quizAnswerRows,
      lastSeenRows,
      quizProgressRows,
      timeSpentRows,
    ] = await Promise.all([
      this.prisma.userCourseProgress.findMany({
        where: { userId, courseId },
        select: { sectionId: true, chapterId: true, createdAt: true },
      }),
      chapterIds.length === 0
        ? Promise.resolve([] as { chapterId: string | null }[])
        : this.prisma.quizAnswer.findMany({
            where: {
              userId,
              isAnswerCorrect: true,
              chapterId: { in: chapterIds },
            },
            select: { chapterId: true },
          }),
      chapterIds.length === 0
        ? Promise.resolve(
            [] as Array<{
              chapterId: string;
              sectionId: string;
              createdAt: Date;
              updatedAt: Date;
            }>,
          )
        : this.prisma.lastSeenSection.findMany({
            where: { userId, chapterId: { in: chapterIds } },
            select: {
              chapterId: true,
              sectionId: true,
              createdAt: true,
              updatedAt: true,
            },
          }),
      chapterIds.length === 0
        ? Promise.resolve([])
        : this.prisma.quizProgress.findMany({
            where: { userId, chapterId: { in: chapterIds } },
          }),
      this.prisma.sectionTimeSpent.findMany({
        where: { userId, courseId },
        select: { sectionId: true, totalSeconds: true, totalAttempts: true },
      }),
    ]);

    return buildChapterActivityMaps({
      progressRows,
      quizAnswerRows,
      lastSeenRows,
      quizProgressRows,
      timeSpentRows,
    });
  }

  async markPolicyItemAsComplete({
    userId,
    userRole = Role.user,
    courseId,
    policyId,
    policyItemId,
  }: {
    userId: string;
    userRole?: Role;
    courseId: string;
    policyId: string;
    policyItemId: string;
  }): Promise<ResponseDto> {
    try {
      // Only the items that apply to this learner's enrolment decide whether
      // the policy is complete: an item added after they enrolled doesn't.
      // When none apply (the whole policy came later), completing it still
      // means acknowledging every required item, never just the first one.
      //
      // The item must be a current item of a current policy on this course,
      // and the learner must be enrolled on it; otherwise anyone could record
      // acknowledgements against any course.
      // Same enrolment rule as form submission: a learner needs an active
      // enrolment whose post-completion access has not expired.
      const [enrollment, item] = await Promise.all([
        assertEnrollmentUsable(this.prisma, userId, courseId, userRole),
        this.prisma.policyItem.findFirst({
          where: {
            id: policyItemId,
            policyId,
            detachedAt: null,
            policy: { courseId, detachedAt: null },
          },
          select: { id: true },
        }),
      ]);
      if (!item) {
        throw new Error('That policy item is not part of this course');
      }
      const requiredItems = await this.prisma.policyItem.findMany({
        where: { policyId, isRequired: true, detachedAt: null },
        select: { id: true, requiredSince: true, detachedWindows: true },
      });
      const applicableItemIds = requiredItems
        .filter((item) =>
          policyItemAppliesToEnrollment(item, enrollment?.createdAt),
        )
        .map((item) => item.id);
      const requiredItemIds =
        applicableItemIds.length > 0
          ? applicableItemIds
          : requiredItems.map((item) => item.id);

      // Execute all operations in a single transaction
      const [itemCompletion, completedItems] = await this.prisma.$transaction([
        // 1. Mark the individual Policy Item as completed
        this.prisma.userPolicyItemCompletion.upsert({
          where: {
            userId_itemId: {
              userId,
              itemId: policyItemId,
            },
          },
          update: {
            isComplete: true,
            completedAt: new Date(),
          },
          create: {
            userId,
            itemId: policyItemId,
            isComplete: true,
            completedAt: new Date(),
          },
        }),

        // 2. Get completed items (including the one we just marked)
        this.prisma.userPolicyItemCompletion.findMany({
          where: {
            userId,
            itemId: { in: requiredItemIds },
            isComplete: true,
          },
          select: { itemId: true },
        }),
      ]);

      // Check if all required items are completed
      const allRequiredItemsCompleted =
        requiredItemIds.length === completedItems.length;

      // 4. If all required items completed, mark policy as complete
      const policyCompletion = allRequiredItemsCompleted
        ? await this.prisma.userPolicyCompletion.upsert({
            where: {
              userId_courseId_policyId: {
                userId,
                courseId,
                policyId,
              },
            },
            update: {
              isComplete: true,
              completedAt: new Date(),
            },
            create: {
              userId,
              courseId,
              policyId,
              isComplete: true,
              completedAt: new Date(),
            },
          })
        : null;

      return {
        message:
          'Policy item marked as completed' +
          (allRequiredItemsCompleted ? ', Policy completed as well' : ''),
        statusCode: HttpStatus.OK,
        data: {
          itemCompletion,
          policyCompletion,
        },
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error:
            error?.response?.detail ||
            error?.message ||
            'Failed to mark policy item as completed',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  async getUserPolicyCompletions({ courseId, userId }): Promise<any> {
    try {
      // Get all policies with their items and completion status. Policies and
      // items an admin removed are kept as evidence but no longer listed.
      const policies = await this.prisma.policy.findMany({
        where: { courseId, detachedAt: null },
        orderBy: { order: 'asc' },
        include: {
          items: {
            where: { detachedAt: null },
            orderBy: { order: 'asc' },
            include: {
              completions: {
                where: { userId },
                select: {
                  isComplete: true,
                  completedAt: true,
                },
              },
            },
          },
          completions: {
            where: { userId },
            select: {
              isComplete: true,
              completedAt: true,
            },
          },
        },
      });

      // A policy or item attached after this learner enrolled is shown but is
      // not required of them, matching canAccessCourseContent.
      const enrollment = await this.prisma.userCourse.findUnique({
        where: { userId_courseId: { userId, courseId } },
        select: { createdAt: true },
      });

      // Transform the data to match the frontend expectations
      const transformedPolicies = policies.map((policy) => {
        // Calculate policy item completion status
        const items = policy.items.map((item) => ({
          policyItemId: item.id,
          title: item.title,
          description: item.description,
          link: item.link,
          isRequired:
            item.isRequired &&
            policyAppliesToEnrollment(policy, enrollment?.createdAt) &&
            policyItemAppliesToEnrollment(item, enrollment?.createdAt),
          isComplete: item.completions[0]?.isComplete || false,
          completedAt: item.completions[0]?.completedAt || null,
        }));

        const policyComplete = isPolicyComplete(
          Boolean(policy.completions[0]?.isComplete),
          items
            .filter((_, index) => policy.items[index].isRequired)
            .map((item) => ({
              applies: item.isRequired,
              isComplete: item.isComplete,
            })),
        );

        return {
          policyId: policy.id,
          title: policy.title,
          description: policy.description,
          isComplete: policyComplete,
          completedAt: policy.completions[0]?.completedAt || null,
          items,
        };
      });

      // Calculate completion counts
      const totalPolicies = policies.length;
      const completedPolicies = transformedPolicies.filter(
        (p) => p.isComplete,
      ).length;
      const totalItems = transformedPolicies.reduce(
        (sum, policy) => sum + policy.items.length,
        0,
      );
      const completedItems = transformedPolicies.reduce(
        (sum, policy) =>
          sum + policy.items.filter((item) => item.isComplete).length,
        0,
      );

      // Calculate required items specific counts
      const allItems = transformedPolicies.flatMap((policy) => policy.items);
      const requiredItems = allItems.filter((item) => item.isRequired).length;
      const completedRequiredItems = allItems.filter(
        (item) => item.isRequired && item.isComplete,
      ).length;

      return {
        totalPolicies,
        completedPolicies,
        totalItems,
        completedItems,
        requiredItems, // Total number of required items
        completedRequiredItems, // Number of completed required items
        policies: transformedPolicies,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.INTERNAL_SERVER_ERROR,
          error: 'Failed to fetch policy completions',
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  async getCourseReport(courseId: any, userId: any): Promise<any> {
    try {
      const [
        userDetails,
        completion,
        curriculum,
        courseForms,
        courseFeedback,
        chapterCompletions,
        moduleCompletions,
        newSinceCompletion,
        firstProgress,
        courseDeliveryInfo,
      ] = await Promise.all([
        this.prisma.user.findUnique({
          where: { id: userId },
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
            address: true,
            photo: true,
            role: true,
            status: true,
            timezone: true,
            createdAt: true,
          },
        }),
        this.prisma.courseCompletion.findUnique({
          where: { userId_courseId: { userId, courseId } },
          select: { courseCompletedAt: true },
        }),
        this.courseVersionService.resolveCurriculumTreeForReport(
          userId,
          courseId,
        ),
        this.getCourseFormsWithMetadataForUser(userId, courseId),
        this.getCourseFeedbackForUserReport(userId, courseId),
        this.prisma.userChapterCompletion.findMany({
          where: { userId, courseId },
          select: { chapterId: true, completedAt: true },
        }),
        this.prisma.userModuleCompletion.findMany({
          where: { userId, courseId },
          select: { moduleId: true, completedAt: true },
        }),
        this.courseVersionService.summarizeNewSincePinnedVersion(
          userId,
          courseId,
        ),
        this.prisma.userCourseProgress.findFirst({
          where: { userId, courseId },
          orderBy: { createdAt: 'asc' },
          select: { createdAt: true },
        }),
        // FE handoff: deliveryMode was missing from this endpoint's response,
        // so Grades.tsx had to fall back to a separate /courses/:id call to
        // decide whether to render the SCORM report instead of the
        // modules/chapters/quiz tables below (which don't exist for
        // IMPORTED_SCORM courses). Cheap dedicated lookup, kept out of the
        // versioned/live branches below so both paths get it uniformly.
        this.prisma.course.findUnique({
          where: { id: courseId },
          select: { deliveryMode: true },
        }),
      ]);

      const isFrozen = !!completion?.courseCompletedAt;
      const courseStartDate = firstProgress?.createdAt ?? null;
      const chapterCompletedAtById = new Map(
        chapterCompletions.map((row) => [row.chapterId, row.completedAt]),
      );
      const moduleCompletedAtById = new Map(
        moduleCompletions.map((row) => [row.moduleId, row.completedAt]),
      );

      const reportMeta = {
        message: 'Successfully retrieved datas',
        statusCode: 200,
        user: userDetails,
        courseForms,
        courseFeedback,
        isCompleted: isFrozen,
        completedAt: completion?.courseCompletedAt ?? null,
        courseStartDate,
        deliveryMode: courseDeliveryInfo?.deliveryMode ?? null,
        ...(newSinceCompletion ? { newSinceCompletion } : {}),
      };

      if (curriculum.mode === 'versioned') {
        const { tree } = curriculum;
        const liveChapterIds = tree.modules.flatMap((m) =>
          m.chapters.map((c) => c.sourceChapterId),
        );

        const activity = await this.fetchReportActivityData(
          userId,
          courseId,
          liveChapterIds,
        );

        const totalSectionsInCourse = tree.modules.reduce((sum, mod) => {
          return (
            sum +
            mod.chapters.reduce(
              (chSum, chapter) => chSum + chapter.sections.length,
              0,
            )
          );
        }, 0);

        const modules = tree.modules.map((mod) => {
          const moduleId = mod.sourceModuleId;
          const chapters = mod.chapters.map((chapter) => {
            const sourceChapterId = chapter.sourceChapterId;
            const sectionMetas: SectionReportMeta[] = chapter.sections
              .sort(
                (a, b) =>
                  (a.orderIndex ?? Number.MAX_SAFE_INTEGER) -
                  (b.orderIndex ?? Number.MAX_SAFE_INTEGER),
              )
              .map((s) => ({
                id: s.id,
                title: s.title,
                orderIndex: s.orderIndex,
                type: s.type,
              }));

            return buildChapterReportRow({
              id: sourceChapterId,
              title: chapter.title,
              sectionMetas,
              quizzesTotal: chapter.quizzesTotal,
              activity,
              chapterCompletedAt:
                chapterCompletedAtById.get(sourceChapterId) ?? null,
              isFrozen,
            });
          });

          return applyModuleRollup(
            {
              id: moduleId,
              title: mod.title,
              completedAt: moduleCompletedAtById.get(moduleId) ?? null,
              chapters,
            },
            totalSectionsInCourse,
            isFrozen,
          );
        });

        return {
          ...reportMeta,
          data: modules,
          enrolledVersionNumber: curriculum.versionNumber,
        };
      }

      const course = await this.prisma.course.findUnique({
        where: { id: courseId },
        select: {
          id: true,
          title: true,
          // Live fallback (unpinned learner). Sections already filtered
          // isArchived:false / isActive:true, but modules and chapters were
          // not — so archived modules and chapters used to render as empty
          // shells with a "0/0" activity block. Filter them out here so the
          // live report tree matches the versioned tree above.
          modules: {
            where: { isArchived: false },
            select: {
              id: true,
              title: true,
              chapters: {
                where: { isArchived: false },
                select: {
                  id: true,
                  title: true,
                  sections: {
                    where: { isArchived: false, isActive: true },
                    select: {
                      id: true,
                      title: true,
                      orderIndex: true,
                      type: true,
                    },
                    orderBy: { orderIndex: 'asc' },
                  },
                  _count: {
                    select: {
                      quizPlacements: { where: LIVE_PLACEMENT },
                    },
                  },
                },
                orderBy: { createdAt: 'asc' },
              },
            },
            orderBy: { createdAt: 'asc' },
          },
        },
      });

      const liveChapterIds = course.modules.flatMap((m) =>
        m.chapters.map((c) => c.id),
      );
      const activity = await this.fetchReportActivityData(
        userId,
        courseId,
        liveChapterIds,
      );

      const totalSectionsInCourse = course.modules.reduce(
        (sum, mod) =>
          sum +
          mod.chapters.reduce((chSum, ch) => chSum + ch.sections.length, 0),
        0,
      );

      const modules = course.modules.map((mod) => {
        const chapters = mod.chapters.map((chapter) => {
          const sectionMetas: SectionReportMeta[] = chapter.sections.map(
            (s) => ({
              id: s.id,
              title: s.title,
              orderIndex: s.orderIndex,
              type: s.type,
            }),
          );

          return buildChapterReportRow({
            id: chapter.id,
            title: chapter.title,
            sectionMetas,
            quizzesTotal: chapter._count.quizPlacements,
            activity,
            chapterCompletedAt: chapterCompletedAtById.get(chapter.id) ?? null,
            isFrozen,
          });
        });

        return applyModuleRollup(
          {
            id: mod.id,
            title: mod.title,
            completedAt: moduleCompletedAtById.get(mod.id) ?? null,
            chapters,
          },
          totalSectionsInCourse,
          isFrozen,
        );
      });

      return {
        ...reportMeta,
        data: modules,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  async getCourseDates(courseId: any, userId: any): Promise<any> {
    try {
      const allProgressItem = await this.prisma.userCourseProgress.findMany({
        where: {
          courseId,
          userId,
        },
        orderBy: {
          createdAt: 'asc',
        },
      });

      const courseStartDate = allProgressItem?.[0]?.createdAt;

      return {
        message: 'Successfully retrieved datas',
        statusCode: 200,
        data: { courseStartDate },
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }
  // apis related to comments
  async deletePostComment(postId: any, commentId: any): Promise<ResponseDto> {
    try {
      const post = await this.prisma.comment.findUnique({
        where: { id: commentId, postId },
      });
      if (!post) {
        throw new Error('Post not found');
      }

      await this.prisma.comment.delete({
        where: { id: commentId, postId },
      });

      return {
        message: 'Successfully deleted post comment record',
        statusCode: 200,
        data: post,
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2003'
      ) {
        // Foreign key constraint violation
        throw new HttpException(
          {
            status: HttpStatus.FORBIDDEN,
            error:
              'Cannot delete it because it is associated with other records.',
          },
          HttpStatus.FORBIDDEN,
        );
      } else {
        // Other errors
        throw new HttpException(
          {
            status: HttpStatus.FORBIDDEN,
            error: error?.message || 'Something went wrong',
          },
          HttpStatus.FORBIDDEN,
          {
            cause: error,
          },
        );
      }
    }
  }

  async getPostComments(postId: any): Promise<any> {
    try {
      const postComments = await this.prisma.comment.findMany({
        where: {
          postId: postId,
        },
        include: {
          user: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
            },
          },
        },
      });

      return {
        message: 'Successfully retrieved data',
        statusCode: 200,
        data: postComments,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  async createPostComment(
    postId: any,
    userId: any,
    body: any,
  ): Promise<ResponseDto> {
    try {
      const comment = await this.prisma.comment.create({
        data: {
          content: body.content, // Assuming 'content' is the main content of the post
          postId: postId,
          userId, // Assuming you also have a userId field in the request body
        },
      });
      return {
        message: 'Successfully created post comment record',
        statusCode: 200,
        data: comment,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  async updatePostComment(
    postId: string,
    commentId: any,
    body: any,
  ): Promise<ResponseDto> {
    try {
      const doesCommentExist = await this.prisma.comment.findUnique({
        where: { id: commentId, postId },
      });
      if (!doesCommentExist) {
        throw new Error('Comment does not exist');
      }
      if (Object.entries(body).length === 0) {
        throw new Error('wrong keys');
      }
      const updatePost = {};

      for (const [key, value] of Object.entries(body)) {
        updatePost[key] = value;
      }
      // Save the updated user
      const updatedPostComment = await this.prisma.comment.update({
        where: { id: commentId, postId }, // Specify the unique identifier for the user you want to update
        data: updatePost, // Pass the modified user object
      });

      return {
        message: 'Successfully updated post record',
        statusCode: 200,
        data: updatedPostComment,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  // api related to post
  async deletePost(id: string): Promise<ResponseDto> {
    try {
      const post = await this.prisma.post.findUnique({
        where: { id },
      });
      if (!post) {
        throw new Error('Post not found');
      }

      await this.prisma.post.delete({
        where: { id },
      });

      return {
        message: 'Successfully deleted post record',
        statusCode: 200,
        data: post,
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2003'
      ) {
        // Foreign key constraint violation
        throw new HttpException(
          {
            status: HttpStatus.FORBIDDEN,
            error:
              'Cannot delete it because it is associated with other records.',
          },
          HttpStatus.FORBIDDEN,
        );
      } else {
        // Other errors
        throw new HttpException(
          {
            status: HttpStatus.FORBIDDEN,
            error: error?.message || 'Something went wrong',
          },
          HttpStatus.FORBIDDEN,
          {
            cause: error,
          },
        );
      }
    }
  }

  async getPost(postId: any): Promise<any> {
    try {
      const posts = await this.prisma.post.findUnique({
        where: {
          id: postId,
        },
        include: {
          user: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
            },
          },
        },
      });

      return {
        message: 'Successfully retrieved data',
        statusCode: 200,
        data: posts,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }
  async getAllPosts(courseId: any): Promise<any> {
    try {
      const posts = await this.prisma.post.findMany({
        where: {
          courseId,
        },
        include: {
          user: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
            },
          },
          comments: true,
        },
        orderBy: {
          createdAt: 'desc',
        },
      });

      return {
        message: 'Successfully fetch all posts',
        statusCode: 200,
        data: posts,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  async createPost(
    courseId: any,
    userId: any,
    body: any,
  ): Promise<ResponseDto> {
    try {
      const post = await this.prisma.post.create({
        data: {
          title: body.title,
          content: body.content, // Assuming 'content' is the main content of the post
          courseId: courseId,
          userId, // Assuming you also have a userId field in the request body
        },
      });
      return {
        message: 'Successfully create post record',
        statusCode: 200,
        data: post,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }
  async createPolicies(userId: any, body: any): Promise<ResponseDto> {
    try {
      const isCourseExist: any =
        await this.prisma.policiesAndProcedures.findUnique({
          where: { policiesId: body.policiesId },
        });
      if (isCourseExist) {
        throw new Error('Course already exist with specified title');
      }

      const policiesAndProcedures =
        await this.prisma.policiesAndProcedures.create({
          data: {
            policiesId: body?.policiesId,
            userId,
          },
        });
      return {
        message: 'Successfully updated record',
        statusCode: 200,
        data: policiesAndProcedures,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }
  async getUserPolicies(userId: any): Promise<ResponseDto> {
    try {
      const policiesAndProcedures =
        await this.prisma.policiesAndProcedures.findMany({
          where: {
            userId,
          },
        });
      return {
        message: 'Record fetched successfully',
        statusCode: 200,
        data: policiesAndProcedures,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }
  /**
   * Admin-only: deletes every user's site-wide policies acknowledgement, so
   * everyone is asked to accept them again. Audited because it erases
   * learner records platform-wide.
   */
  async deletePolicies(adminId: string): Promise<ResponseDto> {
    try {
      const user = await this.prisma.policiesAndProcedures.deleteMany();
      await this.courseVersionService.writeAudit({
        adminId,
        action: 'DELETE_ALL_POLICY_ACKNOWLEDGEMENTS',
        targetType: 'PoliciesAndProcedures',
        metadata: { deleted: user.count },
      });

      return {
        message: 'Successfully deleted policies record',
        statusCode: 200,
        data: user,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  async updatePost(id: string, body: UpdateCourseDto): Promise<ResponseDto> {
    try {
      const isPostExist = await this.prisma.post.findUnique({
        where: { id: id },
      });
      if (!isPostExist) {
        throw new Error('Post does not exist');
      }
      if (Object.entries(body).length === 0) {
        throw new Error('wrong keys');
      }
      const updatePost = {};

      for (const [key, value] of Object.entries(body)) {
        updatePost[key] = value;
      }
      // Save the updated user
      const updatedPost = await this.prisma.post.update({
        where: { id }, // Specify the unique identifier for the user you want to update
        data: updatePost, // Pass the modified user object
      });

      return {
        message: 'Successfully updated post record',
        statusCode: 200,
        data: updatedPost,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  async createCourse(body: CourseDto, adminId?: string): Promise<ResponseDto> {
    try {
      // Check if course exists
      const isCourseExist: Course = await this.prisma.course.findUnique({
        where: { title: body.title },
      });

      if (isCourseExist) {
        throw new Error('Course already exist with specified title');
      }
      if (body.categoryId) {
        await this.assertCourseCategoryExists(body.categoryId);
      }
      // Create transaction for atomic operations
      const result = await this.prisma.$transaction(async (prisma) => {
        // 1. Create the course
        const course: Course = await prisma.course.create({
          data: {
            title: body.title,
            description: body.description,
            assessment: body.assessment,
            duration: body.duration,
            overview: body.overview,
            image: body.image,
            syllabusOverview: body.syllabusOverview,
            resourcesOverview: body.resourcesOverview,
            tutorInfo: body.tutorInfo,
            assessments: body.assessments,
            resources: body.resources,
            syllabus: body.syllabus,
            price: body.price,
            // Omit when not provided so the schema default (365) applies.
            ...(body.validityDays != null
              ? { validityDays: body.validityDays }
              : {}),
            ...(body.certificateIssueMode != null
              ? { certificateIssueMode: body.certificateIssueMode }
              : {}),
            ...(body.categoryId ? { categoryId: body.categoryId } : {}),
          },
        });

        // 2. Add required forms if specified
        if (body.courseForms && body.courseForms.length > 0) {
          await prisma.courseForm.createMany({
            data: body.courseForms.map((form) => ({
              courseId: course.id,
              formId: form.value,
              formName: form.label,
              isRequired: form.isRequired ?? true, // Use specified value or default to true
            })),
          });
        }

        // 3. Add feedback form if specified
        if (body.feedbackForm) {
          await prisma.courseFeedbackForm.create({
            data: {
              courseId: course.id,
              formName:
                body.feedbackForm.formName || 'Course Completion Feedback',
              formStructure: body.feedbackForm.formStructure || {},
              isRequired: body.feedbackForm.isRequired,
            },
          });
        }

        return course;
      });

      if (adminId) {
        await this.courseVersionService.writeAudit({
          adminId,
          action: 'CREATE_COURSE',
          targetType: 'Course',
          targetId: result.id,
          courseId: result.id,
          metadata: {
            title: result.title,
            courseForms: (body.courseForms ?? []).map((form) => form.value),
            feedbackForm: body.feedbackForm
              ? { isRequired: body.feedbackForm.isRequired }
              : null,
            validityDays: result.validityDays,
            certificateIssueMode: result.certificateIssueMode,
            categoryId: result.categoryId,
          },
        });
      }

      return {
        message: 'Successfully created course record with forms',
        statusCode: 200,
        data: result,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }
  async createModule(body: ModuleDto, adminId?: string): Promise<ResponseDto> {
    try {
      await assertImportedCourseTreeLocked(this.prisma, { courseId: body.id });
      const module: Module = await this.prisma.module.create({
        data: {
          title: body.title,
          description: body.description,

          courseId: body.id,
        },
      });
      const publishedVersion = await this.autoPublishAfterStructureChange(
        body.id,
        adminId,
        `Added module "${body.title}"`,
      );
      return {
        message: publishedVersion
          ? `Successfully created module (published v${publishedVersion.versionNumber})`
          : 'Successfully create module record',
        statusCode: 200,
        data: module,
        publishedVersion: publishedVersion ?? undefined,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }
  async createChapter(body: ModuleDto, adminId?: string): Promise<ResponseDto> {
    try {
      await assertImportedCourseTreeLocked(this.prisma, { moduleId: body.id });
      const courseId = await this.resolveCourseIdFromModuleId(body.id);
      const chapter: Chapter = await this.prisma.chapter.create({
        data: {
          title: body.title,
          description: body.description,
          pdfFile: body.pdfFile,
          moduleId: body.id,
        },
      });
      const publishedVersion = await this.autoPublishAfterStructureChange(
        courseId,
        adminId,
        `Added chapter "${body.title}"`,
      );
      return {
        message: publishedVersion
          ? `Successfully created chapter (published v${publishedVersion.versionNumber})`
          : 'Successfully create chapter record',
        statusCode: 200,
        data: chapter,
        publishedVersion: publishedVersion ?? undefined,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }
  async createSection(
    body:
      | CreateSectionDto
      | CreateMatchAndLearnSectionDto
      | CreateVisualActivitySectionDto
      | CreateOrderingSectionDto
      | CreateMatchingSectionDto
      | CreateFlashcardsSectionDto,
    adminId?: string,
  ): Promise<ResponseDto> {
    try {
      await assertImportedCourseTreeLocked(this.prisma, {
        chapterId: body.chapterId || (body as any).id,
      });
      assertNoInlineBase64(body.description);
      assertNoInlineBase64(body.shortDescription, 'shortDescription');
      const data: any = {
        title: body.title,
        description: body.description,
        shortDescription: body.shortDescription ?? '',
        type: body.type || SectionType.DEFAULT,
        chapterId: body.chapterId || (body as any).id, // Support old format with body.id
        moduleId: body.moduleId,
        orderIndex: body.orderIndex || null, // Order within chapter (null by default)
      };

      // Handle Match and Learn specific fields
      if (body.type === SectionType.MATCH_AND_LEARN) {
        const matchData = body as CreateMatchAndLearnSectionDto;

        // Extract unique categories from items if not provided
        const categories = matchData.categories || [
          ...new Set(matchData.items.map((item) => item.correctCategory)),
        ];

        data.itemLabel = matchData.itemLabel;
        data.categoryLabel = matchData.categoryLabel;
        data.categories = categories;
        data.maxPerCategory = matchData.maxPerCategory || 1;
        data.isActive = matchData.isActive ?? true;
        data.items = matchData.items; // Stored as JSON
      }

      // Handle Visual Activity specific fields
      if (body.type === SectionType.VISUAL_ACTIVITY) {
        const visualData = body as CreateVisualActivitySectionDto;

        // Validate that at least one option is correct
        const hasCorrectOption = visualData.options.some(
          (option) => option.isCorrect === true,
        );
        if (!hasCorrectOption) {
          throw new Error(
            'At least one option must be marked as correct for Visual Activity sections',
          );
        }

        data.questionText = visualData.questionText;
        data.imageUrl = visualData.imageUrl || null;
        data.allowMultipleSelection =
          visualData.allowMultipleSelection ?? false;
        data.options = visualData.options; // Stored as JSON
      }

      if (body.type === SectionType.ORDERING) {
        const ord = body as CreateOrderingSectionDto;
        this.assertValidOrderingItems(ord.items, ord.correctOrder);
        data.type = SectionType.ORDERING as any;
        data.questionText = ord.questionText ?? null;
        data.items = ord.items as unknown as Prisma.InputJsonValue;
        data.config = {
          correctOrder: ord.correctOrder,
        } as unknown as Prisma.InputJsonValue;
      }

      if (body.type === SectionType.MATCHING) {
        const mat = body as CreateMatchingSectionDto;
        const ids = new Set(mat.pairs.map((p) => p.id));
        if (ids.size !== mat.pairs.length) {
          throw new Error('Matching pairs must have unique ids');
        }
        data.type = SectionType.MATCHING as any;
        data.questionText = mat.questionText ?? null;
        data.config = { pairs: mat.pairs } as unknown as Prisma.InputJsonValue;
      }

      if (body.type === SectionType.FLASHCARDS) {
        const fc = body as CreateFlashcardsSectionDto;
        data.type = SectionType.FLASHCARDS as any;
        data.config = buildFlashcardsConfig(
          fc.cards,
          fc.layout,
        ) as unknown as Prisma.InputJsonValue;
      }

      const feedback = await this.prepareSectionFeedback(
        (body as { feedback?: unknown }).feedback,
        data,
        data.chapterId,
      );
      if (feedback !== undefined) data.feedback = feedback;

      const section: Section = await this.prisma.section.create({
        data,
      });

      const chapterId = section.chapterId;
      const courseId = await this.resolveCourseIdFromChapterId(chapterId);
      const publishedVersion = await this.autoPublishAfterStructureChange(
        courseId,
        adminId,
        `Added section "${section.title}"`,
      );

      return {
        message: publishedVersion
          ? `Successfully created section (published v${publishedVersion.versionNumber})`
          : 'Successfully create section record',
        statusCode: 200,
        data: section,
        publishedVersion: publishedVersion ?? undefined,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  async getCourse(id: string): Promise<ResponseDto> {
    try {
      const course = await this.prisma.course.findUnique({
        where: { id },
        include: {
          category: { select: courseCategorySelect },
          // Forms an admin removed stay in the table (with their submissions)
          // but are not part of the course any more.
          courseForms: { where: { detachedAt: null } },
          // Removed policies and items are kept as evidence, not edited.
          Policy: {
            where: { detachedAt: null },
            include: {
              items: { where: { detachedAt: null } },
            },
          },
          feedbackForm: true, // Include the feedback form
        },
      });

      if (!course) {
        throw new Error('Course not found');
      }

      return {
        message: 'Successfully fetched course info',
        statusCode: 200,
        data: {
          ...course,
          // Maintain backward compatibility by mapping Policy to CoursePolicy
          CoursePolicy:
            course.Policy?.flatMap((policy) => ({
              id: policy.id,
              courseId: policy.courseId,
              title: policy.title,
              description: policy.description,
              link: policy.items?.[0]?.link, // Use first item's link for backward compatibility
              isRequired: true, // Default to true for backward compatibility
              order: policy.order,
              createdAt: policy.createdAt,
              updatedAt: policy.updatedAt,
            })) || [],
          // Include feedback form information
          feedbackForm: course.feedbackForm
            ? {
                id: course.feedbackForm.id,
                formName: course.feedbackForm.formName,
                formStructure: course.feedbackForm.formStructure,
                isRequired: course.feedbackForm.isRequired,
                isActive: course.feedbackForm.isActive,
              }
            : null,
        },
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  async canAccessCourseContent(
    userId: string,
    courseId: string,
    userRole: Role = Role.user,
  ): Promise<ResponseDto> {
    // Inactive enrolment and expired access only gate learners, as in
    // assertEnrollmentUsable.
    const isLearner = userRole === Role.user;
    try {
      // First get the course with basic info and user assignment
      const course = await this.prisma.course.findUnique({
        where: { id: courseId },
        include: {
          users: {
            where: { userId },
            select: { id: true, createdAt: true, isActive: true },
          },
        },
      });

      if (!course) {
        throw new Error('Course not found');
      }
      const enrolledAt = course.users[0]?.createdAt;

      // Check if user is assigned to this course
      if (course.users.length === 0) {
        return {
          message: 'User is not assigned to this course',
          statusCode: 403,
          data: { canAccessContent: false },
        };
      }

      // Same rule as the course list and assertEnrollmentUsable: an enrolment
      // an admin has not activated (or has deactivated) gives no access.
      if (isLearner && !course.users[0].isActive) {
        return {
          message:
            'Your enrolment on this course is not active. Please contact your administrator.',
          statusCode: 403,
          data: { canAccessContent: false, inactive: true },
        };
      }

      // Post-completion access window: once the course is completed, access
      // lasts validityDays (default 365) — the larger of the value granted at
      // completion and the course's current one. After that the learner is
      // locked out until an admin renews access. No row mutated.
      const completion = await this.prisma.courseCompletion.findUnique({
        where: { userId_courseId: { userId, courseId } },
        select: { courseCompletedAt: true, validityDaysAtCompletion: true },
      });
      if (isLearner && completion?.courseCompletedAt) {
        const expiresAt = courseAccessExpiresAt(
          completion.courseCompletedAt,
          completion.validityDaysAtCompletion,
          course.validityDays,
        );
        if (new Date() > expiresAt) {
          return {
            message: `Your access to this course expired on ${
              expiresAt.toISOString().split('T')[0]
            }. Please contact your administrator to renew access.`,
            statusCode: 403,
            data: { canAccessContent: false, expired: true, expiresAt },
          };
        }
      }

      // Now get all required data in parallel
      const [allForms, allPolicies, allPolicyCompletions, allPolicyItemCompletions, attachedRegistrationForm] =
        await Promise.all([
          // Get required forms and their completions
          this.prisma.courseForm.findMany({
            where: {
              courseId,
              isRequired: true,
              detachedAt: null,
            },
            include: {
              userFormCompletions: {
                where: { userId },
                select: { isComplete: true, metadata: true },
              },
            },
          }),

          // Get all current policies with their required items (removed
          // ones are kept as evidence but no longer apply)
          this.prisma.policy.findMany({
            where: { courseId, detachedAt: null },
            include: {
              items: {
                where: { isRequired: true, detachedAt: null },
                select: { id: true, requiredSince: true, detachedWindows: true },
              },
            },
          }),

          // Get policy completions (current policies only; acknowledgements
          // of removed ones are kept as evidence but never counted)
          this.prisma.userPolicyCompletion.findMany({
            where: {
              userId,
              courseId,
              isComplete: true,
              policy: { detachedAt: null },
            },
            select: { policyId: true },
          }),

          // Get policy item completions (current items of current policies)
          this.prisma.userPolicyItemCompletion.findMany({
            where: {
              userId,
              isComplete: true,
              item: {
                policy: {
                  courseId,
                  detachedAt: null,
                },
                isRequired: true,
                detachedAt: null,
              },
            },
            select: { itemId: true },
          }),

          this.prisma.courseForm.findFirst({
            where: { courseId, formId: 'registration-form', detachedAt: null },
            include: {
              userFormCompletions: {
                where: { userId },
                select: { isComplete: true, metadata: true },
              },
            },
          }),
        ]);

      const forms = allForms.filter((f) =>
        courseFormAppliesToEnrollment(f, enrolledAt),
      );
      // Advisor review covers anyone the registration form was part of the
      // course for, even if it only became required after they enrolled: a
      // Pending or Rejected registration keeps blocking.
      const registrationForm =
        attachedRegistrationForm &&
        courseFormAttachedForEnrollment(attachedRegistrationForm, enrolledAt)
          ? attachedRegistrationForm
          : null;
      const policies = allPolicies.filter((p) =>
        policyAppliesToEnrollment(p, enrolledAt),
      );
      const applicablePolicyIds = new Set(policies.map((p) => p.id));
      // An item added to a policy after this learner enrolled is not required
      // of them, even though the policy itself is.
      const applicableItemIds = new Set(
        policies.flatMap((p) =>
          p.items
            .filter((i) => policyItemAppliesToEnrollment(i, enrolledAt))
            .map((i) => i.id),
        ),
      );
      const policyCompletions = allPolicyCompletions.filter((c) =>
        applicablePolicyIds.has(c.policyId),
      );
      const policyItemCompletions = allPolicyItemCompletions.filter((c) =>
        applicableItemIds.has(c.itemId),
      );

      // Calculate form completion status
      const totalRequiredForms = forms.length;
      let completedForms = 0;
      const formStatus = forms.map((form) => {
        const isComplete = form.userFormCompletions[0]?.isComplete || false;
        if (isComplete) completedForms++;
        return {
          formId: form.formId,
          formName: form.formName,
          isRequired: form.isRequired,
          isComplete,
        };
      });

      // Calculate policy completion status (shared rule: isPolicyComplete).
      const completedPolicyIds = new Set(
        policyCompletions.map((c) => c.policyId),
      );
      const completedItemIds = new Set(
        allPolicyItemCompletions.map((c) => c.itemId),
      );
      const completePolicyIds = new Set(
        policies
          .filter((policy) =>
            isPolicyComplete(
              completedPolicyIds.has(policy.id),
              policy.items.map((item) => ({
                applies: applicableItemIds.has(item.id),
                isComplete: completedItemIds.has(item.id),
              })),
            ),
          )
          .map((policy) => policy.id),
      );
      const totalRequiredPolicies = policies.length;
      const completedPolicies = completePolicyIds.size;

      // Calculate policy item completion status
      const totalRequiredPolicyItems = applicableItemIds.size;
      const completedPolicyItems = policyItemCompletions.length;

      // Get detailed policy info for response
      const detailedPolicies = await this.prisma.policy.findMany({
        where: { courseId, detachedAt: null },
        include: {
          items: {
            where: { detachedAt: null },
            include: {
              completions: {
                where: { userId },
                select: { isComplete: true },
              },
            },
          },
          completions: {
            where: { userId },
            select: { isComplete: true },
          },
        },
      });

      const policyStatus = detailedPolicies
        .filter((policy) => applicablePolicyIds.has(policy.id))
        .map((policy) => ({
        policyId: policy.id,
        title: policy.title,
        description: policy.description,
        isComplete: completePolicyIds.has(policy.id),
        items: policy.items.map((item) => ({
          itemId: item.id,
          title: item.title,
          description: item.description,
          link: item.link,
          isRequired: applicableItemIds.has(item.id),
          isComplete: item.completions[0]?.isComplete || false,
        })),
      }));

      // Determine access
      const requirementsMet =
        completedForms === totalRequiredForms &&
        completedPolicyItems === totalRequiredPolicyItems;
      const registrationGate = evaluateRegistrationAccess([
        {
          formId: 'registration-form',
          metadata: registrationForm?.userFormCompletions[0]?.metadata,
        },
      ]);
      const canAccessContent = requirementsMet && !registrationGate.blocked;
      const registrationBlocksContent =
        requirementsMet && registrationGate.blocked;

      return {
        message: registrationBlocksContent
          ? registrationGate.message
          : 'Course access status retrieved',
        statusCode: 200,
        data: {
          canAccessContent,
          ...(registrationBlocksContent
            ? {
                reason: registrationGate.reason,
                registrationStatus: registrationGate.registrationStatus,
                registrationComments: registrationGate.comments,
                message: registrationGate.message,
              }
            : registrationGate.registrationStatus
              ? {
                  registrationStatus: registrationGate.registrationStatus,
                  registrationComments: registrationGate.comments,
                }
              : {}),
          // Sent back for the learner to update: the form shows as incomplete,
          // so `reason` is usually absent and this is what tells them why.
          ...(registrationGate.changesRequestedAt
            ? {
                registrationChangesRequestedAt:
                  registrationGate.changesRequestedAt,
              }
            : {}),
          formStatus: {
            completedForms,
            totalForms: totalRequiredForms,
            forms: formStatus,
          },
          policyStatus: {
            completedPolicies,
            totalPolicies: totalRequiredPolicies,
            completedPolicyItems,
            totalPolicyItems: totalRequiredPolicyItems,
            policies: policyStatus,
          },
        },
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.INTERNAL_SERVER_ERROR,
          error: error?.message || 'Failed to check course access',
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
        {
          cause: error,
        },
      );
    }
  }
  async getCourseDetailPublic(id: string): Promise<ResponseDto> {
    try {
      const course = await this.prisma.course.findFirst({
        where: { id, isActive: true },
        select: {
          id: true,
          title: true,
          description: true,
          image: true,
          price: true,
          category: { select: courseCategorySelect },
          // Public marketing page must show the CURRENT (non-archived)
          // curriculum. Prior to these filters an archived module would
          // vanish from the admin list (we filter isArchived:false there
          // now) but still render on the public course page — the new
          // divergence the admin-facing archive changes introduced. Also
          // hides archived chapters and inactive/archived sections; matches
          // getAllChapters / getAllSections behaviour so admin and public
          // views agree on what "exists".
          modules: {
            where: { isArchived: false },
            select: {
              id: true,
              title: true,
              chapters: {
                where: { isArchived: false },
                orderBy: {
                  createdAt: 'asc',
                },
              },
              _count: {
                select: {
                  chapters: { where: { isArchived: false } },
                  sections: { where: { isArchived: false, isActive: true } },
                },
              },
            },
            orderBy: {
              createdAt: 'asc',
            },
          },
        },
      });
      if (!course) {
        throw new Error('course not found');
      }
      return {
        message: 'Successfully fetch Course info',
        statusCode: 200,
        data: course,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  async getModule(id: string): Promise<ResponseDto> {
    try {
      const module = await this.prisma.module.findUnique({ where: { id } });
      if (!module) {
        throw new Error('Module not found');
      }
      return {
        message: 'Successfully fetch module info',
        statusCode: 200,
        data: module,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  async getChapter(id: string): Promise<ResponseDto> {
    try {
      const chapter = await this.prisma.chapter.findUnique({ where: { id } });
      if (!chapter) {
        throw new Error('Chapter not found');
      }
      return {
        message: 'Successfully fetch Chapter info',
        statusCode: 200,
        data: chapter,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  async getSection(id: string): Promise<ResponseDto> {
    try {
      const section = await this.prisma.section.findUnique({ where: { id } });
      if (!section) {
        throw new Error('section not found');
      }
      return {
        message: 'Successfully fetch section info',
        statusCode: 200,
        data: section,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }
  async getAllCourses(): Promise<ResponseDto> {
    try {
      const courses = await this.prisma.course.findMany({
        include: {
          category: { select: courseCategorySelect },
          _count: {
            select: {
              // Match getAllModules — archived modules are hidden from the
              // admin list, so the count on the card must not include them.
              // Otherwise the card says "5 Modules" but clicking in shows 4,
              // which is exactly the "did my delete work?" confusion the
              // rest of this batch was meant to end.
              modules: { where: { isArchived: false } },
              users: true,
            },
          },
          // Latest published version only. The admin list wants "what are new
          // learners getting?", which is exactly the isLatest row; the full
          // history lives behind the manage page.
          courseVersions: {
            where: { status: 'PUBLISHED', isLatest: true },
            select: {
              id: true,
              versionNumber: true,
              publishedAt: true,
              sectionCount: true,
              changeNotes: true,
            },
            take: 1,
          },
        },
        orderBy: {
          createdAt: 'desc',
        },
      });

      if (!(courses.length > 0)) {
        throw new Error('No Courses found');
      }

      // Active enrollments per course, in one grouped query rather than a
      // count per row. `_count.UserCourse` above is every enrollment ever;
      // this is the subset actually studying, which is the more useful number
      // on an admin list.
      const activeEnrollments = await this.prisma.userCourse.groupBy({
        by: ['courseId'],
        where: { isActive: true },
        _count: { _all: true },
      });
      const activeByCourse = new Map(
        activeEnrollments.map((row) => [row.courseId, row._count._all]),
      );

      // SCORM import state for the admin list. Without it an IMPORTED_SCORM
      // course whose Cloud import died (account course-limit reached, bad zip,
      // policy-gate refusal) is indistinguishable from one that is merely
      // unpublished: both render as "Unpublished / 0 units" with no reason and
      // no way to act. The admin then tries to activate it and gets the
      // "exactly one live SCORM section on a READY package" refusal, which
      // explains the symptom rather than the cause. Carry the latest package's
      // status + failureReason so the list can say what actually happened.
      const scormCourseIds = courses
        .filter((c) => c.deliveryMode === CourseDeliveryMode.IMPORTED_SCORM)
        .map((c) => c.id);
      const latestPackageByCourse = new Map<
        string,
        {
          packageId: string;
          versionNumber: number;
          status: string;
          failureReason: string | null;
          importWarning: string | null;
          hasSection: boolean;
        }
      >();
      if (scormCourseIds.length > 0) {
        const packages = await this.prisma.scormPackage.findMany({
          where: { courseId: { in: scormCourseIds } },
          // Highest version first, so the first row seen per course wins.
          orderBy: [{ courseId: 'asc' }, { versionNumber: 'desc' }],
          select: {
            id: true,
            courseId: true,
            versionNumber: true,
            status: true,
            failureReason: true,
            importWarning: true,
            sectionId: true,
          },
        });
        for (const pkg of packages) {
          if (latestPackageByCourse.has(pkg.courseId)) continue;
          latestPackageByCourse.set(pkg.courseId, {
            packageId: pkg.id,
            versionNumber: pkg.versionNumber,
            status: pkg.status,
            failureReason: pkg.failureReason,
            importWarning: pkg.importWarning,
            hasSection: !!pkg.sectionId,
          });
        }
      }

      const data = courses.map((course) => {
        const { courseVersions, ...rest } = course;
        const latest = courseVersions?.[0] ?? null;
        return {
          ...rest,
          status: course.isActive ? 'active' : 'inactive',
          latestVersion: latest
            ? {
                versionId: latest.id,
                versionNumber: latest.versionNumber,
                publishedAt: latest.publishedAt,
                sectionCount: latest.sectionCount,
                changeNotes: latest.changeNotes,
              }
            : null,
          enrollmentCount: course._count?.users ?? 0,
          activeEnrollmentCount: activeByCourse.get(course.id) ?? 0,
          // null for NATIVE courses, and for an imported course that somehow
          // has no package row at all (nothing was ever submitted).
          scormImport:
            course.deliveryMode === CourseDeliveryMode.IMPORTED_SCORM
              ? latestPackageByCourse.get(course.id) ?? null
              : null,
        };
      });

      return {
        message: 'Successfully fetched all Courses with form information',
        statusCode: 200,
        data,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }
  async getAllPublicCourses(): Promise<ResponseDto> {
    try {
      const courses = await this.prisma.course.findMany({
        where: { isActive: true },
        include: {
          category: { select: courseCategorySelect },
          _count: {
            select: {
              // Public listing must agree with the public detail page — the
              // detail page filters archived modules, so the list card's
              // count must too.
              modules: { where: { isArchived: false } },
            },
          },
        },

        orderBy: {
          createdAt: 'desc',
        },
      });
      if (!(courses.length > 0)) {
        return {
          message: 'Successfully fetch all Courses info',
          statusCode: 200,
          data: [],
        };
      }
      return {
        message: 'Successfully fetch all Courses info',
        statusCode: 200,
        data: courses,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  /**
   * Publish gate for an imported SCORM course: the live SCORM sections must be
   * EXACTLY the sections the newest READY package produced — not a count.
   *
   * A Rise package whose manifest parsed materialises one section per lesson
   * (package.lessons[].sectionId); without a manifest it is the single
   * synthetic `package.sectionId`. Both halves of "exactly" matter:
   *  - missing ⇒ countCompletionDenominator has fewer sections than the
   *    package reports progress for; either an admin deactivated some (fixable
   *    in place) or they were archived / never built (re-import).
   *  - extra ⇒ a leftover from a previous package is still live, and the
   *    denominator would demand progress on a section no learner can reach,
   *    so certification could never clear.
   *
   * Also refuses a course whose destroy stopped part-way (a
   * DELETE_SCORM_COURSE_PARTIAL audit newer than the READY package): its Cloud
   * registrations — and possibly Cloud courses — may already be gone.
   * Importing a package afresh clears it, as does finishing the delete. A
   * destroy also marks each package whose Cloud course it deleted PRUNED, so
   * the READY lookup alone already refuses those (no reliance on the audit).
   */
  private async assertCourseCategoryExists(categoryId: string): Promise<void> {
    const category = await this.prisma.courseCategory.findUnique({
      where: { id: categoryId },
      select: { id: true },
    });
    if (!category) {
      throw new Error('Category not found');
    }
  }

  private async assertScormCoursePublishable(courseId: string): Promise<void> {
    const ready = await this.prisma.scormPackage.findFirst({
      where: { courseId, status: 'READY' },
      orderBy: { versionNumber: 'desc' },
      select: { id: true, sectionId: true, lessons: true, createdAt: true },
    });
    const expected = scormPackageSectionIds(ready);
    if (!ready || expected.size === 0) {
      throw new Error(
        'Imported SCORM course cannot be published without a READY package — import the package first',
      );
    }

    const unfinishedDelete = await this.prisma.adminAuditLog.findFirst({
      where: {
        courseId,
        action: CourseService.PARTIAL_SCORM_DELETE_ACTION,
        createdAt: { gt: ready.createdAt },
      },
      select: { id: true },
    });
    if (unfinishedDelete) {
      throw new Error(
        'Imported SCORM course cannot be published: a delete of this course stopped part-way and its SCORM Cloud content may already be gone — finish the delete, or import the package again',
      );
    }

    // isActive is split out inside evaluateScormPublishGate, not filtered
    // here — see scormGateCandidateSectionsWhere.
    const candidates = await this.prisma.section.findMany({
      where: scormGateCandidateSectionsWhere(courseId),
      select: { id: true, isActive: true },
    });
    const { problems } = evaluateScormPublishGate(expected, candidates);
    if (problems.length === 0) return;
    throw new Error(
      `Imported SCORM course cannot be published: ${problems.join('; ')}`,
    );
  }

  async setCourseActive(
    courseId: string,
    isActive: boolean,
    adminId?: string,
  ): Promise<ResponseDto> {
    try {
      const existing = await this.prisma.course.findUnique({
        where: { id: courseId },
      });
      if (!existing) {
        throw new Error('Course not found');
      }
      if (isActive && existing.deliveryMode === CourseDeliveryMode.IMPORTED_SCORM) {
        await this.assertScormCoursePublishable(courseId);
      }
      const course = await this.prisma.course.update({
        where: { id: courseId },
        data: { isActive },
      });
      if (adminId && existing.isActive !== isActive) {
        await this.courseVersionService.writeAudit({
          adminId,
          action: isActive ? 'ACTIVATE_COURSE' : 'DEACTIVATE_COURSE',
          targetType: 'Course',
          targetId: courseId,
          courseId,
          metadata: { from: existing.isActive, to: isActive },
        });
      }
      return {
        message: isActive
          ? 'Course activated successfully'
          : 'Course deactivated successfully',
        statusCode: 200,
        data: course,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }
  async getAllModules(id: string): Promise<ResponseDto> {
    try {
      const modules = await this.prisma.module.findMany({
        where: {
          courseId: id,
          // Hide archived modules from the admin list — consistent with
          // getAllSections / getAllAssignQuizzes. When admin "deletes" a
          // module that is referenced by a published version, we archive
          // instead of hard-delete; the delete response now carries
          // outcome/stillServedTo so the FE can explain what happened.
          // The archived row remains discoverable via the dedicated
          // /courses/:courseId/archived endpoint (to be built) and remains
          // the content source for pinned learners.
          isArchived: false,
        },
        include: {
          _count: {
            select: {
              // Also only count non-archived chapters so badges match the
              // getAllChapters list, which filters isArchived: false too.
              chapters: { where: { isArchived: false } },
            },
          },
        },
        orderBy: {
          createdAt: 'asc',
        },
        // limit: 10,
        // offset: 10,
      });
      // Empty is a legitimate outcome, not a 403 condition — a course may
      // have no modules yet, or every module may have been archived (which is
      // now newly reachable since the isArchived filter above hides archived
      // rows). Matches getAllChapters / getAllSections, which both return an
      // empty array. Preserves the prior contract shape.
      return {
        message: 'Successfully fetch all Modules info against course',
        statusCode: 200,
        data: modules,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }
  async getAllUserModules(id: string, userId: string): Promise<any> {
    try {
      const [completion, curriculum, quizProgressRows, chapterCompletions] =
        await Promise.all([
          this.prisma.courseCompletion.findUnique({
            where: { userId_courseId: { userId, courseId: id } },
            select: { courseCompletedAt: true },
          }),
          this.courseVersionService.resolveCurriculumTree(userId, id),
          this.prisma.quizProgress.findMany({ where: { userId } }),
          this.prisma.userChapterCompletion.findMany({
            where: { userId, courseId: id },
            select: { chapterId: true, completedAt: true },
          }),
        ]);

      const isFrozen = !!completion?.courseCompletedAt;
      // A chapter's recorded completion is final (assertChapterAccessible
      // honours it), so the learner UI must not re-lock the next chapter
      // when content is added to this one later. Sent per chapter as
      // `completedAt`; the live counts still show what is new.
      const chapterCompletedAt = new Map(
        chapterCompletions.map((row) => [row.chapterId, row.completedAt]),
      );
      const newSinceCompletion =
        await this.courseVersionService.summarizeNewSincePinnedVersion(
          userId,
          id,
        );

      if (curriculum.mode === 'versioned') {
        const progressRows = await this.prisma.userCourseProgress.findMany({
          where: { userId, courseId: id },
          select: { sectionId: true, chapterId: true, moduleId: true },
        });
        const progressByChapter = new Map<string, number>();
        const progressByModule = new Map<string, number>();
        const progressSectionIds = new Set(
          progressRows.map((p) => p.sectionId),
        );

        for (const mod of curriculum.tree.modules) {
          const sourceModuleId = mod.sourceModuleId;
          let modCount = 0;
          for (const ch of mod.chapters) {
            const sourceChapterId = ch.sourceChapterId;
            const sectionIds = ch.sections.map((s) => s.id);
            const chCount = sectionIds.filter((sid) =>
              progressSectionIds.has(sid),
            ).length;
            progressByChapter.set(sourceChapterId, chCount);
            modCount += chCount;
          }
          progressByModule.set(sourceModuleId, modCount);
        }

        let modules = this.courseVersionService.buildUserModulesFromVersion(
          curriculum.tree,
          progressByChapter,
          progressByModule,
        );

        const quizByChapter = new Map(
          quizProgressRows.map((q) => [q.chapterId, q]),
        );
        modules = modules.map((mod) => ({
          ...mod,
          chapters: mod.chapters.map((ch) => ({
            ...ch,
            completedAt: chapterCompletedAt.get(ch.id) ?? null,
            QuizProgress: quizByChapter.has(ch.id)
              ? [quizByChapter.get(ch.id)]
              : [],
          })),
        }));

        if (isFrozen) {
          for (const mod of modules) {
            if (mod._count?.sections != null) {
              mod._count.UserCourseProgress = mod._count.sections;
            }
            for (const chapter of mod.chapters ?? []) {
              if (chapter._count?.sections != null) {
                chapter._count.UserCourseProgress = chapter._count.sections;
              }
            }
          }
        }

        return {
          message: 'Successfully fetched all Modules info against course',
          statusCode: 200,
          data: modules,
          isCompleted: isFrozen,
          completedAt: completion?.courseCompletedAt ?? null,
          enrolledVersionNumber: curriculum.versionNumber,
          ...(newSinceCompletion ? { newSinceCompletion } : {}),
        };
      }

      // Live (unpinned) branch. Filters below must mirror
      // countCompletionDenominator's live path (isArchived:false everywhere,
      // isActive:true on sections) so the module/chapter ratios shown here
      // agree with the completion gate. Prior to these filters, archived
      // sections/chapters/modules — which now routinely exist because
      // "delete" archives when referenced by a version — inflated the
      // denominators and produced <100% here while the gate considered the
      // learner done.
      const [courses]: any = await Promise.all([
        this.prisma.course.findFirst({
          where: { id },
          select: {
            id: true,
            title: true,
            modules: {
              where: { isArchived: false },
              select: {
                id: true,
                title: true,
                chapters: {
                  where: { isArchived: false },
                  select: {
                    id: true,
                    title: true,
                    // Numerator (UserCourseProgress) is scoped by Section
                    // so it matches the denominator's isArchived:false /
                    // isActive:true filter. The FE's calculateProgress does
                    // (completed * 100) / total with no clamp
                    // (docs/frontend-progress-display-guide.md §4.3 line
                    // 106), so a numerator counting progress on
                    // now-archived sections could produce >100% chapter
                    // rings. UserCourseProgress rows survive a section
                    // archive (only cascade on hard delete), which is why
                    // this filter is required.
                    _count: {
                      select: {
                        UserCourseProgress: {
                          where: {
                            userId,
                            Section: {
                              isArchived: false,
                              isActive: true,
                            },
                          },
                        },
                        sections: {
                          where: { isArchived: false, isActive: true },
                        },
                        quizPlacements: { where: LIVE_PLACEMENT },
                      },
                    },
                    QuizProgress: {
                      where: { userId },
                    },
                  },
                  orderBy: {
                    createdAt: 'asc',
                  },
                },
                // Same numerator/denominator alignment at module level: the
                // module ring in CourseContent.tsx uses the same
                // calculateProgress(_count.UserCourseProgress,
                // _count.sections) helper.
                _count: {
                  select: {
                    UserCourseProgress: {
                      where: {
                        userId,
                        Section: {
                          isArchived: false,
                          isActive: true,
                        },
                      },
                    },
                    sections: {
                      where: { isArchived: false, isActive: true },
                    },
                  },
                },
              },
            },
          },
        }),
      ]);

      // Certified completers keep 100% at every aggregate level even when
      // admin adds sections later. Clamp _count.UserCourseProgress so the FE
      // ratio (progressed / total sections) stays at 100%.
      if (isFrozen && courses?.modules) {
        for (const mod of courses.modules) {
          if (mod._count?.sections != null) {
            mod._count.UserCourseProgress = mod._count.sections;
          }
          for (const chapter of mod.chapters ?? []) {
            if (chapter._count?.sections != null) {
              chapter._count.UserCourseProgress = chapter._count.sections;
            }
          }
        }
      }
      for (const mod of courses?.modules ?? []) {
        for (const chapter of mod.chapters ?? []) {
          chapter.completedAt = chapterCompletedAt.get(chapter.id) ?? null;
          exposeQuizCount(chapter);
        }
      }

      return {
        message: 'Successfully fetched all Modules info against course',
        statusCode: 200,
        data: courses?.modules,
        isCompleted: isFrozen,
        completedAt: completion?.courseCompletedAt ?? null,
        ...(newSinceCompletion ? { newSinceCompletion } : {}),
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  async getAllChapters(id: string): Promise<ResponseDto> {
    try {
      const chapters = await this.prisma.chapter.findMany({
        where: {
          moduleId: id,
          // Hide archived chapters from the admin list — consistent with
          // getAllSections / getAllAssignQuizzes / getAllModules. Prior to
          // this filter, archiving a chapter left it in the list with no
          // visible flag; the admin thought their delete had silently
          // failed. Archived chapters remain the content source for pinned
          // learners and will be surfaced via the /archived inventory
          // endpoint.
          isArchived: false,
        },
        include: {
          _count: {
            select: {
              // Count only non-archived rows so these badges match the lists
              // returned by getAllSections / getAllAssignQuizzes, which both
              // filter isArchived: false. An unfiltered count over-reports by
              // the number of archived sections/quizzes.
              sections: { where: { isArchived: false } },
              quizPlacements: { where: LIVE_PLACEMENT },
            },
          },
        },
        orderBy: {
          createdAt: 'asc',
        },
        // limit: 10,
        // offset: 10,
      });

      return {
        message: 'Successfully fetch all Chapters info against module',
        statusCode: 200,
        data: chapters.map(exposeQuizCount),
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }
  async getAllSections(id: string): Promise<ResponseDto> {
    try {
      const sections = await this.prisma.section.findMany({
        where: {
          chapterId: id,
          isArchived: false,
        },
        orderBy: {
          createdAt: 'asc',
        },
        // Return all fields including new type-specific fields
      });

      // Sort sections: non-null orderIndex first (ascending), then nulls at the end
      sections.sort((a, b) => {
        const aOrder = (a as any).orderIndex;
        const bOrder = (b as any).orderIndex;
        if (aOrder === null && bOrder === null) return 0;
        if (aOrder === null) return 1; // nulls go to end
        if (bOrder === null) return -1; // nulls go to end
        return aOrder - bOrder;
      });
      // if (!(sections.length > 0)) {
      //   throw new Error('No Sections found');
      // }
      return {
        message: 'Successfully fetch all Sections info against chapter',
        statusCode: 200,
        data: sections,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }
  async getAllUserSections(
    id: string,
    userId: string,
    courseId: string,
  ): Promise<any> {
    try {
      const [userCourseProgress, lastSeenLesson, completion, curriculum] =
        await Promise.all([
          this.prisma.userCourseProgress.findMany({
            where: { userId, courseId, chapterId: id },
          }),
          this.prisma.lastSeenSection.findUnique({
            where: { userId_chapterId: { userId, chapterId: id } },
          }),
          this.prisma.courseCompletion.findUnique({
            where: { userId_courseId: { userId, courseId } },
            select: { courseCompletedAt: true },
          }),
          this.courseVersionService.resolveCurriculumTree(userId, courseId),
        ]);

      const newSinceCompletion =
        await this.courseVersionService.summarizeNewSincePinnedVersion(
          userId,
          courseId,
        );

      if (curriculum.mode === 'versioned') {
        const found = this.courseVersionService.findVersionChapterBySourceId(
          curriculum.tree,
          id,
        );
        if (!found) {
          throw new Error('Chapter not found in enrolled course version');
        }

        const { chapter: versionChapter } = found;
        const allSections =
          this.courseVersionService.mapVersionSectionsForLearner(
            versionChapter.sections,
          );
        const completedSections = userCourseProgress ?? [];

        allSections.forEach((section: any) => {
          const isCompleted = completedSections.some(
            (completedSection: any) =>
              completedSection.sectionId === section.id,
          );
          section.isLastSeen = lastSeenLesson?.sectionId === section.id;
          section.isCompleted = isCompleted;

          if (
            section.type === SectionType.ORDERING ||
            section.type === SectionType.MATCHING
          ) {
            this.sanitizeLessonSectionForStudent(section);
          }
        });

        if (allSections.length === 0) {
          throw new Error('No Sections found');
        }
        await this.attachSectionFeedbackForLearner(
          allSections,
          courseId,
          curriculum.tree,
        );

        const quizzes = this.courseVersionService.mapVersionQuizzesForLearner(
          versionChapter.quizzes,
          false,
        );

        return {
          message: 'Successfully fetch all Sections info against chapter',
          statusCode: 200,
          data: allSections,
          chapter: {
            id,
            title: versionChapter.title,
            description: versionChapter.description,
            pdfFile: versionChapter.pdfFile,
            moduleId: found.module.sourceModuleId,
            quizzes,
          },
          isCompleted: !!completion?.courseCompletedAt,
          completedAt: completion?.courseCompletedAt ?? null,
          enrolledVersionNumber: curriculum.versionNumber,
          ...(newSinceCompletion ? { newSinceCompletion } : {}),
        };
      }

      const [sections, chapterRow] = await Promise.all([
        this.prisma.section.findMany({
          // isActive:true to match every other live path. The lesson-player
          // sidebar derives its "N/N" from this array's length, so including
          // inactive sections made its denominator disagree with the chapter
          // percentage and the completion gate.
          where: { chapterId: id, isArchived: false, isActive: true },
          orderBy: {
            createdAt: 'asc',
          },
        }),
        this.prisma.chapter.findUnique({
          where: { id },
          include: {
            quizPlacements: {
              where: LIVE_PLACEMENT,
              orderBy: PLACEMENT_ORDER,
              // No `answer`: this is the learner lesson endpoint, and the
              // pinned branch above already strips answers too.
              select: {
                quiz: { select: { id: true, question: true, options: true } },
              },
            },
          },
        }),
      ]);
      // Same `chapter.quizzes` shape as before placements existed.
      const { quizPlacements, ...chapterFields } = chapterRow ?? {};
      const chapter = chapterRow
        ? { ...chapterFields, quizzes: quizPlacements.map((p) => p.quiz) }
        : null;

      // Sort sections: non-null orderIndex first (ascending), then nulls at the end
      const sortedSections = [...sections].sort((a, b) => {
        const aOrder = (a as any).orderIndex;
        const bOrder = (b as any).orderIndex;
        if (aOrder === null && bOrder === null) return 0;
        if (aOrder === null) return 1; // nulls go to end
        if (bOrder === null) return -1; // nulls go to end
        return aOrder - bOrder;
      });

      const allSections = sortedSections?.length > 0 ? [...sortedSections] : [];
      const completedSections =
        userCourseProgress?.length > 0 ? [...userCourseProgress] : [];

      allSections?.forEach((section: any) => {
        // Check if the section ID exists in completedSections
        const isCompleted = completedSections?.some(
          (completedSection: any) => completedSection.sectionId === section.id,
        );
        section.isLastSeen =
          lastSeenLesson?.sectionId === section.id ? true : false;
        // Insert the boolean value into the section object
        section.isCompleted = isCompleted;

        if (
          section.type === SectionType.ORDERING ||
          section.type === SectionType.MATCHING
        ) {
          this.sanitizeLessonSectionForStudent(section);
        }
      });

      if (!(sections.length > 0)) {
        throw new Error('No Sections found');
      }
      await this.attachSectionFeedbackForLearner(allSections, courseId);
      return {
        message: 'Successfully fetch all Sections info against chapter',
        statusCode: 200,
        data: allSections,
        chapter: chapter,
        isCompleted: !!completion?.courseCompletedAt,
        completedAt: completion?.courseCompletedAt ?? null,
        ...(newSinceCompletion ? { newSinceCompletion } : {}),
      };
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  /**
   * The course fields an update actually changed, for the audit log. Short
   * values are recorded as from/to; long text and JSON are only flagged so the
   * audit row stays small.
   */
  private static courseFieldChanges(
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    keys: string[],
  ): Record<string, unknown> {
    const isLarge = (value: unknown) =>
      (typeof value === 'string' && value.length > 200) ||
      (value !== null && typeof value === 'object' && !(value instanceof Date));
    const changes: Record<string, unknown> = {};
    for (const key of keys) {
      const from = before[key];
      const to = after[key];
      if (JSON.stringify(from) === JSON.stringify(to)) continue;
      changes[key] = isLarge(from) || isLarge(to) ? 'changed' : { from, to };
    }
    return changes;
  }

  /**
   * Applies the course editor's policies without recreating them. Policies and
   * items are matched by id (by title when a client sends no id), so the ones
   * that are kept keep their id, createdAt and every learner's
   * acknowledgement. Policies or items the admin removed are detached, never
   * deleted, so learners' acknowledgements survive as evidence. Returns what
   * changed, for the audit log.
   */
  /**
   * `existing` is every policy of the course with every item, removed ones
   * included. Something the admin adds back (same id, or same title) is
   * re-attached rather than created again: a new row would carry a new
   * anchor, waiving it for everyone already enrolled, and hide every earlier
   * acknowledgement of it.
   */
  private async syncCoursePolicies(
    courseId: string,
    incoming: any[],
    existing: Array<Policy & { items: PolicyItem[] }>,
  ): Promise<{
    added: string[];
    reattached: string[];
    updated: string[];
    removed: string[];
    itemsAdded: number;
    itemsReattached: number;
    itemsRemoved: number;
  }> {
    const summary = {
      added: [] as string[],
      reattached: [] as string[],
      updated: [] as string[],
      removed: [] as string[],
      itemsAdded: 0,
      itemsReattached: 0,
      itemsRemoved: 0,
    };
    const takeMatch = <T extends { id: string; title: string }>(
      pool: T[],
      candidate: { id?: string; title?: string },
    ): T | undefined => {
      const index = candidate.id
        ? pool.findIndex((row) => row.id === candidate.id)
        : pool.findIndex((row) => row.title === candidate.title);
      return index === -1 ? undefined : pool.splice(index, 1)[0];
    };
    // Entries carrying an id claim their rows first, so a new entry that
    // happens to share a title can never take a row another entry names.
    // Attached rows are preferred over removed ones.
    const matchAll = <T extends { id: string; title: string }>(
      entries: any[],
      attached: T[],
      detached: T[],
    ): Map<any, T | undefined> => {
      const matches = new Map<any, T | undefined>();
      for (const pass of [true, false]) {
        for (const entry of entries) {
          if (Boolean(entry.id) !== pass) continue;
          matches.set(
            entry,
            takeMatch(attached, entry) ?? takeMatch(detached, entry),
          );
        }
      }
      return matches;
    };

    await this.prisma.$transaction(
      async (tx) => {
        const now = new Date();
        const detachItems = async (itemIds: string[]) => {
          if (itemIds.length === 0) return;
          await tx.policyItem.updateMany({
            where: { id: { in: itemIds } },
            data: { detachedAt: now },
          });
        };

        const unmatchedPolicies = existing.filter((row) => !row.detachedAt);
        const policyMatches = matchAll(
          incoming,
          unmatchedPolicies,
          existing.filter((row) => row.detachedAt),
        );
        for (const policy of incoming) {
          const items: any[] = policy.items ?? [];
          const itemData = (item: any, index: number) => ({
            title: item.title,
            description: item.description ?? '',
            link: item.link,
            isRequired: item.isRequired ?? true,
            order: item.order ?? index,
          });

          const match = policyMatches.get(policy);
          if (!match) {
            await tx.policy.create({
              data: {
                courseId,
                title: policy.title,
                description: policy.description,
                order: policy.order ?? 0,
                items: { create: items.map(itemData) },
              },
            });
            summary.added.push(policy.title);
            continue;
          }

          const attachedItems = match.items.filter((row) => !row.detachedAt);
          if (match.detachedAt) {
            summary.reattached.push(policy.title);
          } else if (
            coursePoliciesSignature([policy]) !==
            coursePoliciesSignature([{ ...match, items: attachedItems }])
          ) {
            summary.updated.push(policy.title);
          }
          await tx.policy.update({
            where: { id: match.id },
            data: {
              title: policy.title,
              description: policy.description,
              order: policy.order ?? 0,
              ...(match.detachedAt ? reattachData(match, now) : {}),
            },
          });
          const unmatchedItems = [...attachedItems];
          const itemMatches = matchAll(
            items,
            unmatchedItems,
            match.items.filter((row) => row.detachedAt),
          );
          for (const [index, item] of items.entries()) {
            const itemMatch = itemMatches.get(item);
            if (itemMatch) {
              const data = itemData(item, index);
              await tx.policyItem.update({
                where: { id: itemMatch.id },
                data: {
                  ...data,
                  // Switched from optional to required: applies to enrolments
                  // from now on, like an item added today.
                  ...(!itemMatch.isRequired && data.isRequired
                    ? { requiredSince: new Date() }
                    : {}),
                  ...(itemMatch.detachedAt ? reattachData(itemMatch, now) : {}),
                },
              });
              if (itemMatch.detachedAt) summary.itemsReattached += 1;
            } else {
              await tx.policyItem.create({
                data: { ...itemData(item, index), policyId: match.id },
              });
              summary.itemsAdded += 1;
            }
          }
          await detachItems(unmatchedItems.map((item) => item.id));
          summary.itemsRemoved += unmatchedItems.length;
        }

        if (unmatchedPolicies.length > 0) {
          // Their items stay as they are; a detached policy hides them.
          await tx.policy.updateMany({
            where: { id: { in: unmatchedPolicies.map((policy) => policy.id) } },
            data: { detachedAt: now },
          });
          summary.removed = unmatchedPolicies.map((policy) => policy.title);
        }
      },
      { timeout: 15000, maxWait: 5000 },
    );
    return summary;
  }

  async updateCourse(
    id: string,
    body: UpdateCourseDto,
    adminId?: string,
  ): Promise<ResponseDto> {
    try {
      const course = await this.prisma.course.findUnique({ where: { id } });

      if (!course) {
        throw new Error('Course does not exist');
      }

      if (Object.entries(body).length === 0) {
        throw new Error('No update data provided');
      }

      const { courseForms, policies, feedbackForm, ...courseData } = body;
      if (courseData.categoryId) {
        await this.assertCourseCategoryExists(courseData.categoryId);
      }

      // 1. Update basic course information
      const updatedCourse = await this.prisma.course.update({
        where: { id },
        data: courseData,
      });

      // 2. Update course forms if provided
      // Forms are diffed by formId, never wiped. A form the admin removed is
      // detached rather than deleted: deleting a course_forms row cascades
      // every learner's submission for it. Re-adding it restores the same row
      // and its submissions, and exempts whoever enrolled while it was gone.
      const formChanges = {
        attached: [] as string[],
        reattached: [] as string[],
        detached: [] as string[],
      };
      if (courseForms) {
        const incoming = new Map(courseForms.map((form) => [form.value, form]));
        const existingForms = await this.prisma.courseForm.findMany({
          where: { courseId: id },
          select: {
            formId: true,
            isRequired: true,
            detachedAt: true,
            detachedWindows: true,
          },
        });
        const existingByFormId = new Map(
          existingForms.map((form) => [form.formId, form]),
        );

        formChanges.detached = existingForms
          .filter((form) => !form.detachedAt && !incoming.has(form.formId))
          .map((form) => form.formId);
        if (formChanges.detached.length > 0) {
          await this.prisma.courseForm.updateMany({
            where: { courseId: id, formId: { in: formChanges.detached } },
            data: { detachedAt: new Date() },
          });
        }

        for (const form of incoming.values()) {
          const current = existingByFormId.get(form.value);
          const isRequired = form.isRequired ?? true;
          const now = new Date();
          await this.prisma.courseForm.upsert({
            where: { courseId_formId: { courseId: id, formId: form.value } },
            create: {
              courseId: id,
              formId: form.value,
              formName: form.label,
              isRequired,
            },
            update: {
              formName: form.label,
              isRequired,
              // Switched from optional to required: it applies to enrolments
              // from now on, never to learners already on the course.
              ...(current && !current.isRequired && isRequired
                ? { requiredSince: now }
                : {}),
              // Re-added: learners who enrolled while it was removed never had
              // it, so this removal is recorded alongside any earlier ones.
              ...(current?.detachedAt
                ? {
                    detachedAt: null,
                    detachedWindows: [
                      ...(Array.isArray(current.detachedWindows)
                        ? current.detachedWindows
                        : []),
                      {
                        from: current.detachedAt.toISOString(),
                        until: now.toISOString(),
                      },
                    ],
                  }
                : {}),
            },
          });
          if (!current) {
            formChanges.attached.push(form.value);
          } else if (current.detachedAt) {
            formChanges.reattached.push(form.value);
          }
        }
      }

      // 3. Update the feedback form in place. Submissions belong to learners
      // and are never touched here: recreating the form used to delete every
      // learner's feedback on each save and re-arm the reminder cron. The
      // editor omits formStructure, so only overwrite it when one is sent.
      let feedbackChange: {
        from: { isRequired: boolean } | null;
        to: { isRequired: boolean };
      } | null = null;
      if (feedbackForm) {
        const formName = feedbackForm.formName || 'Course Completion Feedback';
        const existingFeedback =
          await this.prisma.courseFeedbackForm.findUnique({
            where: { courseId: id },
            select: { id: true, isRequired: true },
          });
        if (!existingFeedback) {
          // A new form counts from now (requiredSince defaults to now()), so
          // learners who already completed are never asked for it.
          const created = await this.prisma.courseFeedbackForm.create({
            data: {
              courseId: id,
              formName,
              formStructure: feedbackForm.formStructure || {},
              isRequired: feedbackForm.isRequired,
            },
            select: { isRequired: true },
          });
          feedbackChange = {
            from: null,
            to: { isRequired: created.isRequired },
          };
        } else {
          const isRequired =
            feedbackForm.isRequired ?? existingFeedback.isRequired;
          await this.prisma.courseFeedbackForm.update({
            where: { id: existingFeedback.id },
            data: {
              formName,
              isRequired,
              ...(feedbackForm.formStructure !== undefined
                ? { formStructure: feedbackForm.formStructure }
                : {}),
              // Feedback made required again is only owed by learners who
              // complete from now on, never by earlier completers.
              ...(isRequired && !existingFeedback.isRequired
                ? { requiredSince: new Date() }
                : {}),
            },
          });
          if (isRequired !== existingFeedback.isRequired) {
            feedbackChange = {
              from: { isRequired: existingFeedback.isRequired },
              to: { isRequired },
            };
          }
        }
      }

      // 4. Update policies in place. Recreating them deleted every learner's
      // acknowledgements and reset createdAt, which decides which enrolments
      // a policy applies to. A re-save with nothing changed writes nothing.
      let policyChanges: Awaited<
        ReturnType<CourseService['syncCoursePolicies']>
      > | null = null;
      if (policies) {
        // Removed policies and items too, so adding one back re-attaches it.
        const storedPolicies = await this.prisma.policy.findMany({
          where: { courseId: id },
          include: { items: true },
        });
        const currentPolicies = storedPolicies
          .filter((policy) => !policy.detachedAt)
          .map((policy) => ({
            ...policy,
            items: policy.items.filter((item) => !item.detachedAt),
          }));
        if (
          coursePoliciesSignature(policies) !==
          coursePoliciesSignature(currentPolicies)
        ) {
          policyChanges = await this.syncCoursePolicies(
            id,
            policies,
            storedPolicies,
          );
        }
      }

      // 5. Record who changed what. Requirement edits change the rules for
      // learners already on the course, so they must be attributable.
      const fieldChanges = CourseService.courseFieldChanges(
        course,
        updatedCourse,
        Object.keys(courseData),
      );
      const formsChanged =
        formChanges.attached.length +
          formChanges.reattached.length +
          formChanges.detached.length >
        0;
      if (
        adminId &&
        (Object.keys(fieldChanges).length > 0 ||
          formsChanged ||
          feedbackChange ||
          policyChanges)
      ) {
        await this.courseVersionService.writeAudit({
          adminId,
          action: 'UPDATE_COURSE',
          targetType: 'Course',
          targetId: id,
          courseId: id,
          metadata: {
            fields: fieldChanges,
            forms: formsChanged ? formChanges : null,
            feedbackForm: feedbackChange,
            policies: policyChanges,
          },
        });
      }

      return {
        message: 'Successfully updated course record with forms and policies',
        statusCode: 200,
        data: updatedCourse,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error:
            error?.message || 'Something went wrong while updating the course',
        },
        HttpStatus.FORBIDDEN,
        { cause: error },
      );
    }
  }

  async updateModule(id: string, body: UpdateCourseDto): Promise<ResponseDto> {
    try {
      await assertImportedCourseTreeLocked(this.prisma, { moduleId: id });
      const isModuleExist: Module = await this.prisma.module.findUnique({
        where: { id: id },
      });
      if (!isModuleExist) {
        throw new Error('Module already exist with specified title');
      }
      if (Object.entries(body).length === 0) {
        throw new Error('wrong keys');
      }
      const updateModule = {};

      for (const [key, value] of Object.entries(body)) {
        updateModule[key] = value;
      }

      // Save the updated user
      const updatedModule = await this.prisma.module.update({
        where: { id }, // Specify the unique identifier for the user you want to update
        data: updateModule, // Pass the modified user object
      });

      return {
        message: 'Successfully updated module record',
        statusCode: 200,
        data: updatedModule,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  async updateChapter(id: string, body: UpdateCourseDto): Promise<ResponseDto> {
    try {
      await assertImportedCourseTreeLocked(this.prisma, { chapterId: id });
      const isChapterExist: Chapter = await this.prisma.chapter.findUnique({
        where: { id: id },
      });
      if (!isChapterExist) {
        throw new Error('Chapter already exist with specified title');
      }
      if (Object.entries(body).length === 0) {
        throw new Error('wrong keys');
      }
      const updateChapter = {};

      for (const [key, value] of Object.entries(body)) {
        updateChapter[key] = value;
      }

      // Save the updated user
      const updatedChapter = await this.prisma.chapter.update({
        where: { id }, // Specify the unique identifier for the user you want to update
        data: updateChapter, // Pass the modified user object
      });

      return {
        message: 'Successfully updated chapter record',
        statusCode: 200,
        data: updatedChapter,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }
  async updateSection(
    id: string,
    body:
      | UpdateSectionDto
      | UpdateMatchAndLearnSectionDto
      | UpdateVisualActivitySectionDto
      | UpdateOrderingSectionDto
      | UpdateMatchingSectionDto
      | UpdateFlashcardsSectionDto
      | any,
  ): Promise<ResponseDto> {
    try {
      await assertImportedCourseTreeLocked(this.prisma, { sectionId: id });
      const isSectionExist: Section = await this.prisma.section.findUnique({
        where: { id: id },
      });
      if (!isSectionExist) {
        throw new Error('Section does not exist');
      }
      if (Object.entries(body).length === 0) {
        throw new Error('wrong keys');
      }

      const updateData: any = {};

      // Handle common section fields
      if (body.title !== undefined) updateData.title = body.title;
      if (body.description !== undefined) {
        assertNoInlineBase64(body.description);
        updateData.description = body.description;
      }
      if (body.shortDescription !== undefined) {
        assertNoInlineBase64(body.shortDescription, 'shortDescription');
        updateData.shortDescription = body.shortDescription;
      }
      if (body.chapterId !== undefined) updateData.chapterId = body.chapterId;
      if (body.moduleId !== undefined) updateData.moduleId = body.moduleId;
      if ((body as any).orderIndex !== undefined)
        updateData.orderIndex = (body as any).orderIndex;
      if (body.type !== undefined) updateData.type = body.type as any;

      // Handle Match and Learn specific fields if section type is MATCH_AND_LEARN
      const sectionType = (isSectionExist as any).type;
      if (
        sectionType === SectionType.MATCH_AND_LEARN ||
        body.type === SectionType.MATCH_AND_LEARN
      ) {
        const matchData = body as UpdateMatchAndLearnSectionDto;

        if (matchData.itemLabel !== undefined)
          updateData.itemLabel = matchData.itemLabel;
        if (matchData.categoryLabel !== undefined)
          updateData.categoryLabel = matchData.categoryLabel;
        if (matchData.maxPerCategory !== undefined)
          updateData.maxPerCategory = matchData.maxPerCategory;
        if (matchData.isActive !== undefined)
          updateData.isActive = matchData.isActive;

        // Handle items update
        if (matchData.items !== undefined) {
          updateData.items = matchData.items;
          // Recalculate categories from items if not explicitly provided
          if (matchData.categories === undefined) {
            updateData.categories = [
              ...new Set(
                matchData.items.map((item: any) => item.correctCategory),
              ),
            ];
          } else {
            updateData.categories = matchData.categories;
          }
        } else if (matchData.categories !== undefined) {
          updateData.categories = matchData.categories;
        }
      }

      // Handle Visual Activity specific fields if section type is VISUAL_ACTIVITY
      if (
        sectionType === SectionType.VISUAL_ACTIVITY ||
        body.type === SectionType.VISUAL_ACTIVITY
      ) {
        const visualData = body as UpdateVisualActivitySectionDto;

        if (visualData.questionText !== undefined)
          updateData.questionText = visualData.questionText;
        if (visualData.imageUrl !== undefined)
          updateData.imageUrl = visualData.imageUrl;
        if (visualData.allowMultipleSelection !== undefined)
          updateData.allowMultipleSelection = visualData.allowMultipleSelection;

        // Handle options update
        if (visualData.options !== undefined) {
          // Validate that at least one option is correct
          const hasCorrectOption = visualData.options.some(
            (option: any) => option.isCorrect === true,
          );
          if (!hasCorrectOption) {
            throw new Error(
              'At least one option must be marked as correct for Visual Activity sections',
            );
          }
          updateData.options = visualData.options;
        }
      }

      if (
        sectionType === SectionType.ORDERING ||
        body.type === SectionType.ORDERING
      ) {
        const ord = body as UpdateOrderingSectionDto;
        if (ord.questionText !== undefined)
          updateData.questionText = ord.questionText;
        if (ord.items !== undefined)
          updateData.items = ord.items as unknown as Prisma.InputJsonValue;
        if (ord.items !== undefined || ord.correctOrder !== undefined) {
          const items =
            ord.items ??
            (Array.isArray(isSectionExist.items)
              ? (isSectionExist.items as { id: string }[])
              : null);
          const existingCfg = isSectionExist.config as {
            correctOrder?: string[];
          } | null;
          const correctOrder =
            ord.correctOrder ?? existingCfg?.correctOrder ?? null;
          if (!items?.length || !correctOrder?.length) {
            throw new Error(
              'ORDERING section update requires existing items and correctOrder, or provide both in the request',
            );
          }
          this.assertValidOrderingItems(items, correctOrder);
          updateData.config = {
            correctOrder,
          } as unknown as Prisma.InputJsonValue;
        }
      }

      if (
        sectionType === SectionType.MATCHING ||
        body.type === SectionType.MATCHING
      ) {
        const mat = body as UpdateMatchingSectionDto;
        if (mat.questionText !== undefined)
          updateData.questionText = mat.questionText;
        if (mat.pairs !== undefined) {
          const ids = new Set(mat.pairs.map((p) => p.id));
          if (ids.size !== mat.pairs.length) {
            throw new Error('Matching pairs must have unique ids');
          }
          updateData.config = {
            pairs: mat.pairs,
          } as unknown as Prisma.InputJsonValue;
        }
      }

      if (
        sectionType === SectionType.FLASHCARDS ||
        body.type === SectionType.FLASHCARDS
      ) {
        const fc = body as UpdateFlashcardsSectionDto;
        if (fc.cards !== undefined || fc.layout !== undefined) {
          const existingCfg = isSectionExist.config as FlashcardsConfig | null;
          const cards = fc.cards ?? existingCfg?.cards;
          const layout = fc.layout ?? existingCfg?.layout ?? 'grid';
          updateData.config = buildFlashcardsConfig(
            cards,
            layout,
          ) as unknown as Prisma.InputJsonValue;
        }
      }

      // Feedback is keyed by the activity's ids: check it against the shape
      // after this update, and prune stored feedback when the shape changes.
      const merged = {
        type: updateData.type ?? sectionType,
        options: updateData.options ?? isSectionExist.options,
        items: updateData.items ?? isSectionExist.items,
        config: updateData.config ?? isSectionExist.config,
      };
      if (body.feedback !== undefined) {
        updateData.feedback = await this.prepareSectionFeedback(
          body.feedback,
          merged,
          updateData.chapterId ?? isSectionExist.chapterId,
          id,
        );
      } else if (
        isSectionExist.feedback !== null &&
        updateData.chapterId !== undefined &&
        updateData.chapterId !== isSectionExist.chapterId
      ) {
        // Moved: re-check the stored links against the new course.
        updateData.feedback = await this.prepareSectionFeedback(
          readSectionFeedback(isSectionExist.feedback),
          merged,
          updateData.chapterId,
          id,
        );
      } else if (
        isSectionExist.feedback !== null &&
        (updateData.type !== undefined ||
          updateData.options !== undefined ||
          updateData.items !== undefined ||
          updateData.config !== undefined)
      ) {
        updateData.feedback = FEEDBACK_SECTION_TYPES.has(String(merged.type))
          ? normalizeSectionFeedback(
              readSectionFeedback(isSectionExist.feedback),
              sectionFeedbackKeys(merged),
            )
          : Prisma.DbNull;
      }

      // If updateData is empty, use the original approach for backward compatibility
      if (Object.keys(updateData).length === 0) {
        for (const [key, value] of Object.entries(body)) {
          updateData[key] = value;
        }
      }

      const updatedSection = await this.prisma.section.update({
        where: { id },
        data: updateData,
      });

      return {
        message: 'Successfully update section record',
        statusCode: 200,
        data: updatedSection,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  async updateSectionOrder(body: UpdateSectionOrderDto): Promise<ResponseDto> {
    try {
      await assertImportedCourseTreeLocked(this.prisma, {
        chapterId: body.chapterId,
      });
      // Verify all sections belong to the provided chapterId
      const sectionIds = body.sections.map((s) => s.id);
      const sections = await this.prisma.section.findMany({
        where: {
          id: { in: sectionIds },
          chapterId: body.chapterId,
        },
      });

      if (sections.length !== sectionIds.length) {
        throw new Error(
          'Some sections not found or do not belong to the specified chapter',
        );
      }

      // Update each section's orderIndex in a transaction
      const updatePromises = body.sections.map((sectionOrder) =>
        this.prisma.section.update({
          where: { id: sectionOrder.id },
          data: { orderIndex: sectionOrder.orderIndex } as any,
        }),
      );

      await this.prisma.$transaction(updatePromises);

      return {
        message: 'Successfully updated section order',
        statusCode: 200,
        data: { chapterId: body.chapterId, updatedCount: body.sections.length },
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.BAD_REQUEST,
          error: error?.message || 'Failed to update section order',
        },
        HttpStatus.BAD_REQUEST,
        {
          cause: error,
        },
      );
    }
  }

  /**
   * Blast radius of permanently deleting a course: every table that would be
   * destroyed with it, split into
   *
   *   - learnerState: rows a learner produced (enrollments, SCORM Cloud
   *     registrations, progress, time tracking, completions, certificates,
   *     submissions, in-course posts/comments by role 'user').
   *     Non-zero ⇒ a plain delete is refused; the admin must confirm with
   *     `force` (same contract as unAssignCourse and purgeUser).
   *   - content: admin-authored structure that always goes with the course
   *     (packages, versions, curriculum tree, policies, forms, assessments,
   *     admin-authored posts).
   *   - sharedQuestionUses: this course's questions sitting in OTHER courses'
   *     assessments. The teardown must unlink them (Question is RESTRICT on
   *     AssessmentQuestion), which silently changes those courses' quizzes —
   *     so it also requires `force`, and the affected assessments are listed.
   *
   * `packages` / `chapterIds` / `assessmentIds` are returned so the destroy
   * path can reuse them for the Cloud teardown and the chapter/assessment
   * scoped deletes without re-querying.
   */
  private async gatherCourseDeletionImpact(courseId: string) {
    const [packages, chapters, assessments, policies] = await Promise.all([
      this.prisma.scormPackage.findMany({
        where: { courseId },
        select: {
          id: true,
          versionNumber: true,
          status: true,
          scormCloudCourseId: true,
          createdAt: true,
        },
      }),
      this.prisma.chapter.findMany({
        where: { module: { courseId } },
        select: { id: true },
      }),
      this.prisma.assessment.findMany({
        where: { courseId },
        select: { id: true },
      }),
      this.prisma.policy.findMany({
        where: { courseId },
        select: { id: true },
      }),
    ]);
    const chapterIds = chapters.map((c) => c.id);
    const assessmentIds = assessments.map((a) => a.id);

    const [
      enrollments,
      scormRegistrations,
      courseCompletions,
      certificatesIssued,
      progressRows,
      chapterCompletions,
      moduleCompletions,
      timeSpentRows,
      timeSpentDailyRows,
      lastSeenRows,
      quizProgressRows,
      quizAnswerRows,
      formCompletionRows,
      policyCompletionRows,
      policyItemCompletionRows,
      feedbackSubmissionRows,
      assessmentAttemptRows,
      assignmentSubmissionRows,
      learnerPostRows,
      learnerPostCommentRows,
      sharedQuestionUses,
      sharedQuestionAssessmentRows,
      versions,
      modules,
      sections,
      quizzes,
      courseForms,
      assignments,
      questions,
      posts,
      forumThreads,
    ] = await Promise.all([
      this.prisma.userCourse.count({ where: { courseId } }),
      this.prisma.scormRegistration.count({ where: { courseId } }),
      this.prisma.courseCompletion.count({ where: { courseId } }),
      this.prisma.courseCompletion.count({
        where: { courseId, certificateIssuedAt: { not: null } },
      }),
      this.prisma.userCourseProgress.count({ where: { courseId } }),
      this.prisma.userChapterCompletion.count({ where: { courseId } }),
      this.prisma.userModuleCompletion.count({ where: { courseId } }),
      this.prisma.sectionTimeSpent.count({ where: { courseId } }),
      this.prisma.sectionTimeSpentDaily.count({ where: { courseId } }),
      this.prisma.lastSeenSection.count({ where: { courseId } }),
      chapterIds.length > 0
        ? this.prisma.quizProgress.count({
            where: { chapterId: { in: chapterIds } },
          })
        : Promise.resolve(0),
      chapterIds.length > 0
        ? this.prisma.quizAnswer.count({
            where: { chapterId: { in: chapterIds } },
          })
        : Promise.resolve(0),
      this.prisma.userFormCompletion.count({ where: { courseId } }),
      this.prisma.userPolicyCompletion.count({ where: { courseId } }),
      this.prisma.userPolicyItemCompletion.count({
        where: { item: { policy: { courseId } } },
      }),
      this.prisma.courseFeedbackSubmission.count({ where: { courseId } }),
      assessmentIds.length > 0
        ? this.prisma.assessmentAttempt.count({
            where: { assessmentId: { in: assessmentIds } },
          })
        : Promise.resolve(0),
      this.prisma.assignmentSubmission.count({
        where: { assignment: { courseId } },
      }),
      // Role is the only authorship signal on Post/Comment: 'user' rows are a
      // learner's own writing, admin rows are course content.
      this.prisma.post.count({
        where: { courseId, user: { role: Role.user } },
      }),
      // Comments go with their post, so a learner's reply on an ADMIN post
      // is learner state too — key on the post's course, not its author.
      this.prisma.comment.count({
        where: { post: { courseId }, user: { role: Role.user } },
      }),
      this.prisma.assessmentQuestion.count({
        where: CourseService.sharedQuestionUseWhere(courseId),
      }),
      // Bounded: the 409 / preview names the affected assessments, it does not
      // need to enumerate a pathological question bank. groupBy, not
      // findMany+distinct — Prisma applies `distinct` in memory, so that
      // fetched every use row before taking 20. One past the cap tells the
      // message whether to add "…".
      this.prisma.assessmentQuestion.groupBy({
        by: ['assessmentId'],
        where: CourseService.sharedQuestionUseWhere(courseId),
        orderBy: { assessmentId: 'asc' },
        take: CourseService.SHARED_QUESTION_ASSESSMENTS_CAP + 1,
      }),
      this.prisma.courseVersion.count({ where: { courseId } }),
      this.prisma.module.count({ where: { courseId } }),
      chapterIds.length > 0
        ? this.prisma.section.count({
            where: { chapterId: { in: chapterIds } },
          })
        : Promise.resolve(0),
      chapterIds.length > 0
        ? this.prisma.quiz.count({ where: quizzesOnlyInChapters(chapterIds) })
        : Promise.resolve(0),
      this.prisma.courseForm.count({ where: { courseId } }),
      this.prisma.assignment.count({ where: { courseId } }),
      this.prisma.question.count({ where: { courseId } }),
      this.prisma.post.count({
        where: { courseId, user: { role: { not: Role.user } } },
      }),
      this.prisma.forumThread.count({ where: { courseId } }),
    ]);

    const learnerState = {
      enrollments,
      scormRegistrations,
      courseCompletions,
      certificatesIssued,
      progressRows,
      chapterCompletions,
      moduleCompletions,
      timeSpentRows,
      timeSpentDailyRows,
      lastSeenRows,
      quizProgressRows,
      quizAnswerRows,
      formCompletionRows,
      policyCompletionRows,
      policyItemCompletionRows,
      feedbackSubmissionRows,
      assessmentAttemptRows,
      assignmentSubmissionRows,
      learnerPostRows,
      learnerPostCommentRows,
    };
    // certificatesIssued is a subset of courseCompletions — it is reported for
    // the confirmation dialog but must not be double-counted in the total.
    const learnerStateTotal = Object.entries(learnerState)
      .filter(([key]) => key !== 'certificatesIssued')
      .reduce((sum, [, value]) => sum + value, 0);

    const content = {
      scormPackages: packages.length,
      scormCloudCourses: new Set(
        packages
          .filter((p) => p.status !== ScormPackageStatus.PRUNED)
          .map((p) => p.scormCloudCourseId),
      ).size,
      versions,
      modules,
      chapters: chapterIds.length,
      sections,
      quizzes,
      policies: policies.length,
      courseForms,
      assessments: assessmentIds.length,
      questions,
      assignments,
      posts,
      forumThreads,
    };

    const sharedAssessmentIds = (sharedQuestionAssessmentRows ?? []).map(
      (row) => row.assessmentId,
    );
    const sharedQuestionAssessmentsTruncated =
      sharedAssessmentIds.length >
      CourseService.SHARED_QUESTION_ASSESSMENTS_CAP;
    const sharedAssessmentRows =
      sharedAssessmentIds.length > 0
        ? await this.prisma.assessment.findMany({
            where: {
              id: {
                in: sharedAssessmentIds.slice(
                  0,
                  CourseService.SHARED_QUESTION_ASSESSMENTS_CAP,
                ),
              },
            },
            select: {
              id: true,
              title: true,
              courseId: true,
              course: { select: { title: true } },
            },
            orderBy: { id: 'asc' },
          })
        : [];
    const sharedQuestionAssessments = sharedAssessmentRows.map((a) => ({
      assessmentId: a.id,
      assessmentTitle: a.title,
      courseId: a.courseId,
      courseTitle: a.course?.title ?? null,
    }));

    return {
      packages,
      chapterIds,
      assessmentIds,
      learnerState,
      learnerStateTotal,
      hasLearnerState: learnerStateTotal > 0,
      content,
      sharedQuestionUses,
      sharedQuestionAssessments,
      sharedQuestionAssessmentsTruncated,
    };
  }

  private static readonly SHARED_QUESTION_ASSESSMENTS_CAP = 20;

  /**
   * AssessmentQuestion rows linking THIS course's questions into another
   * course's assessment. Assessment.courseId is non-null, so `not` is exact.
   */
  private static sharedQuestionUseWhere(
    courseId: string,
  ): Prisma.AssessmentQuestionWhereInput {
    return {
      question: { courseId },
      assessment: { courseId: { not: courseId } },
    };
  }

  /**
   * Read-only preview of what `DELETE /courses/:id` would destroy. The admin
   * dashboard shows this in the confirmation dialog so "delete course" is
   * never a blind action — for imported SCORM courses the destroy also reaches
   * into SCORM Cloud and cannot be undone.
   */
  async getCourseDeletionPreview(id: string): Promise<ResponseDto> {
    try {
      const course = await this.prisma.course.findUnique({
        where: { id },
        select: {
          id: true,
          title: true,
          isActive: true,
          deliveryMode: true,
        },
      });
      if (!course?.id) {
        throw new Error('Course not found');
      }

      const impact = await this.gatherCourseDeletionImpact(id);

      return {
        message: 'Successfully fetched course deletion preview',
        statusCode: 200,
        data: {
          course,
          learnerState: impact.learnerState,
          learnerStateTotal: impact.learnerStateTotal,
          content: impact.content,
          sharedQuestionUses: impact.sharedQuestionUses,
          sharedQuestionAssessments: impact.sharedQuestionAssessments,
          sharedQuestionAssessmentsTruncated:
            impact.sharedQuestionAssessmentsTruncated,
          // false ⇒ the admin must re-send the delete with force:true.
          canDeleteWithoutForce:
            !impact.hasLearnerState && impact.sharedQuestionUses === 0,
        },
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        { cause: error },
      );
    }
  }

  /**
   * A 404 from SCORM Cloud on a delete means the object is already gone —
   * that is the desired end state, not an orphan. It happens routinely here:
   * a FAILED package whose import job errored (e.g. the account's course
   * limit was hit) never created a Cloud course at all, so deleting it 404s.
   * Counting that as a failure would tell the admin to go clean up something
   * in the Cloud console that does not exist.
   */
  private static isAlreadyGoneOnCloud(err: unknown): boolean {
    return err instanceof ScormCloudHttpError && err.cloudStatus === 404;
  }

  /**
   * Timeouts, 5xx and network failures (no HTTP answer at all) say nothing
   * about whether the object is gone. During a
   * course destroy they make the purge stop and ask for a retry: reporting
   * them as orphans and tearing down locally would drop the only rows that
   * still name the Cloud ids.
   */
  private static isTransientCloudError(err: unknown): boolean {
    return (
      err instanceof ScormCloudTimeoutError ||
      err instanceof ScormCloudNetworkError ||
      (err instanceof ScormCloudHttpError && err.cloudStatus >= 500)
    );
  }

  /**
   * SCORM Cloud teardown for ONE learner's enrollment being removed.
   *
   * Runs AFTER the local wipe — the opposite order to
   * `purgeScormCloudForCourse`, and deliberately so. Deleting on Cloud first
   * opens a window where the local ScormRegistration row still points at an id
   * Cloud no longer has: `ensureCloudRegistration` returns that row on the next
   * launch and `buildRegistrationLaunchLink` 404s, stranding a learner who is
   * still enrolled with no way to start. Local-first cannot produce that state
   * — once the UserCourse row is gone the launch path 403s in
   * `assertEnrollmentUsable` long before it reaches Cloud.
   *
   * The course-scoped sibling can afford Cloud-first because it is destroying
   * the course outright: there is no learner left to strand.
   *
   * Best-effort, and safe to be so. Resurrection on re-assign needs the LOCAL
   * row (see `wipeUserCourseState`), which the transaction has already
   * removed; a Cloud registration left behind is an orphaned record in the
   * Cloud console — worth reporting so an admin can clear it, but it cannot
   * re-attach to a future enrollment. So failures are logged with their ids
   * and returned, never thrown.
   */
  private async purgeScormCloudForLearner(
    userId: string,
    courseId: string,
    scormCloudRegistrationIds: string[],
  ): Promise<{
    registrations: number;
    registrationsDeleted: number;
    failures: string[];
  }> {
    const failures: string[] = [];
    let registrationsDeleted = 0;

    for (const registrationId of scormCloudRegistrationIds) {
      try {
        await this.scormCloud.deleteRegistration(registrationId);
        registrationsDeleted += 1;
      } catch (err) {
        if (CourseService.isAlreadyGoneOnCloud(err)) {
          registrationsDeleted += 1;
          continue;
        }
        failures.push(`registration:${registrationId}`);
        CourseService.completionLogger.warn(
          `Failed SCORM Cloud DeleteRegistration ${registrationId} (unassign user ${userId} from course ${courseId}): ${errorMessage(
            err,
          )}`,
        );
      }
    }

    return {
      registrations: scormCloudRegistrationIds.length,
      registrationsDeleted,
      failures,
    };
  }

  /**
   * SCORM Cloud teardown for a course being destroyed. HTTP cannot live
   * inside a Prisma transaction, so this runs first. A definitive Cloud
   * refusal (4xx other than 404) is logged and reported back with the
   * offending ids (the admin can remove them from the Cloud console) but
   * never blocks the local delete — leaving the local rows behind would only
   * strand the course in a half-deleted state with no UI to finish the job.
   * A transient one (timeout / 5xx) is different: it may well succeed on a
   * retry, so it ends the purge as `incomplete` instead of orphaning it.
   *
   * Mirrors the ordering in `pruneSupersededPackagesCron`: registrations
   * first, then the Cloud course they belong to.
   *
   * Without `force` the caller's gather saw no registration, so finding one
   * here means a launch landed after it: refuse (409) before deleting
   * anything rather than irreversibly purge a learner the admin never saw.
   *
   * Resumable, because one DeleteRegistration is a round-trip of up to 10s
   * and the function has 60s: a big course cannot be purged in one request.
   *  - Each registration Cloud confirms gone (deleted or 404) has its LOCAL
   *    row deleted at once, so a retry re-lists only what is left instead of
   *    re-paying a round-trip per row. Safe outside the teardown transaction:
   *    the caller has already passed the force gate and deactivated the
   *    course, and a ScormRegistration whose Cloud side is gone is useless.
   *    The learner's other rows stay for the transaction.
   *  - Registration deletes run SCORM_PURGE_CONCURRENCY at a time, and no
   *    new Cloud delete (registration or course) starts after `deadline`.
   *    Out of time ⇒ `incomplete: true`; no Cloud course is deleted until
   *    every registration is (registrations must go first); the caller then
   *    skips the local teardown and asks for a retry.
   *  - The deadline is measured from request start and so includes the
   *    gather; the first Cloud delete of a request is started regardless, so
   *    a gather that alone eats the budget (cold DB, huge course) still
   *    advances the purge by one object per retry instead of never.
   *
   * `purgedCloudCourseIds`: Cloud courses confirmed gone (deleted or 404) —
   * the caller marks their packages PRUNED.
   */
  private async purgeScormCloudForCourse(
    courseId: string,
    packages: Array<{ scormCloudCourseId: string; status: ScormPackageStatus }>,
    deadline: number,
    force: boolean,
  ): Promise<{
    registrations: number;
    registrationsDeleted: number;
    registrationsRemaining: number;
    cloudCourses: number;
    cloudCoursesDeleted: number;
    purgedCloudCourseIds: string[];
    failures: string[];
    retryableFailures: string[];
    incomplete: boolean;
  }> {
    const failures: string[] = [];
    // Timeouts / 5xx: not counted as orphans, they make the request retryable.
    const retryableFailures: string[] = [];
    // Guarantees progress past the deadline — see the doc above.
    let cloudDeletesStarted = 0;
    const outOfTime = () => cloudDeletesStarted > 0 && Date.now() >= deadline;

    // Two passes, skipping ids already handled: the caller deactivates the
    // course first so no NEW launch can start, but a launch that was already
    // in flight can still land a registration after the first sweep. Same
    // belt-and-braces as UserService.purgeUser, minus its duplicate deletes.
    const seen = new Set<string>();
    let registrationsDeleted = 0;
    let registrationsRemaining = 0;
    let retryableRegistrations = 0;
    let incomplete = false;
    for (let pass = 0; pass < 2 && !incomplete; pass += 1) {
      let rows: Array<{ id: string; scormCloudRegistrationId: string }> = [];
      try {
        rows = await this.prisma.scormRegistration.findMany({
          where: { courseId },
          select: { id: true, scormCloudRegistrationId: true },
        });
      } catch (err) {
        CourseService.completionLogger.warn(
          `Failed to list ScormRegistration rows for course destroy ${courseId}: ${errorMessage(
            err,
          )}`,
        );
        // Unknown registrations must not be orphaned by the Cloud course
        // delete below — stop here and let a retry re-list.
        incomplete = true;
        break;
      }

      if (!force && rows.length > 0) {
        throw new HttpException(
          {
            status: HttpStatus.CONFLICT,
            error:
              `Refusing to delete: ${rows.length} SCORM Cloud registration(s) ` +
              'were created for this course while the delete was running. ' +
              'Nothing was removed from SCORM Cloud and no local record was ' +
              'deleted; the course was left deactivated. Review the deletion ' +
              'preview again, then re-send with { force: true } to proceed.',
            details: { learnerState: { scormRegistrations: rows.length } },
          },
          HttpStatus.CONFLICT,
        );
      }

      const queue = rows.filter((r) => !seen.has(r.scormCloudRegistrationId));
      const purgeOne = async (reg: (typeof rows)[number]) => {
        try {
          await this.scormCloud.deleteRegistration(
            reg.scormCloudRegistrationId,
          );
        } catch (err) {
          if (CourseService.isTransientCloudError(err)) {
            retryableFailures.push(
              `registration:${reg.scormCloudRegistrationId}`,
            );
            retryableRegistrations += 1;
            incomplete = true;
            CourseService.completionLogger.warn(
              `Transient SCORM Cloud DeleteRegistration failure ${
                reg.scormCloudRegistrationId
              } (course ${courseId}) — will retry: ${errorMessage(err)}`,
            );
            return;
          }
          if (!CourseService.isAlreadyGoneOnCloud(err)) {
            failures.push(`registration:${reg.scormCloudRegistrationId}`);
            CourseService.completionLogger.warn(
              `Failed SCORM Cloud DeleteRegistration ${
                reg.scormCloudRegistrationId
              } (course ${courseId}): ${errorMessage(err)}`,
            );
            return;
          }
        }
        registrationsDeleted += 1;
        // deleteMany: a concurrent purge may already have removed it.
        try {
          await this.prisma.scormRegistration.deleteMany({
            where: { id: reg.id },
          });
        } catch (err) {
          // Not fatal: the teardown deletes it, a retry only re-pays a 404.
          CourseService.completionLogger.warn(
            `Purged SCORM Cloud registration ${
              reg.scormCloudRegistrationId
            } but could not delete its local row (course ${courseId}): ${errorMessage(
              err,
            )}`,
          );
        }
      };
      const worker = async () => {
        while (queue.length > 0) {
          // A transient failure stops new starts too: Cloud is struggling,
          // and the request is going to be retried anyway.
          if (incomplete || outOfTime()) {
            incomplete = true;
            return;
          }
          const reg = queue.shift()!;
          if (seen.has(reg.scormCloudRegistrationId)) continue;
          seen.add(reg.scormCloudRegistrationId);
          // Counted before the await so the sibling workers see it.
          cloudDeletesStarted += 1;
          await purgeOne(reg);
        }
      };
      await Promise.all(
        Array.from(
          {
            length: Math.min(
              CourseService.SCORM_PURGE_CONCURRENCY,
              queue.length,
            ),
          },
          worker,
        ),
      );
      registrationsRemaining = queue.length + retryableRegistrations;
    }

    // PRUNED packages already had their Cloud course deleted by the prune
    // cron — re-issuing the DELETE would only log a 404.
    const cloudCourseIds = [
      ...new Set(
        packages
          .filter((p) => p.status !== ScormPackageStatus.PRUNED)
          .map((p) => p.scormCloudCourseId)
          .filter(Boolean),
      ),
    ];
    let cloudCoursesDeleted = 0;
    const purgedCloudCourseIds: string[] = [];
    if (!incomplete) {
      for (const cloudCourseId of cloudCourseIds) {
        // Checked per course, not once: each DeleteCourse can take the full
        // client timeout, and the local teardown still has to fit after it.
        if (outOfTime()) {
          incomplete = true;
          break;
        }
        cloudDeletesStarted += 1;
        try {
          await this.scormCloud.deleteCourse(cloudCourseId);
          cloudCoursesDeleted += 1;
          purgedCloudCourseIds.push(cloudCourseId);
        } catch (err) {
          if (CourseService.isAlreadyGoneOnCloud(err)) {
            cloudCoursesDeleted += 1;
            purgedCloudCourseIds.push(cloudCourseId);
            continue;
          }
          if (CourseService.isTransientCloudError(err)) {
            retryableFailures.push(`course:${cloudCourseId}`);
            incomplete = true;
            CourseService.completionLogger.warn(
              `Transient SCORM Cloud DeleteCourse failure ${cloudCourseId} (course ${courseId}) — will retry: ${errorMessage(
                err,
              )}`,
            );
            break;
          }
          failures.push(`course:${cloudCourseId}`);
          CourseService.completionLogger.warn(
            `Failed SCORM Cloud DeleteCourse ${cloudCourseId} (course ${courseId}): ${errorMessage(
              err,
            )}`,
          );
        }
      }
    }

    return {
      registrations: seen.size,
      registrationsDeleted,
      registrationsRemaining,
      cloudCourses: cloudCourseIds.length,
      cloudCoursesDeleted,
      purgedCloudCourseIds,
      failures,
      retryableFailures,
      incomplete,
    };
  }

  /** Parallel DeleteRegistration calls per course purge (see purge doc). */
  private static readonly SCORM_PURGE_CONCURRENCY = 8;
  /**
   * Stop starting Cloud deletes this long after the request began. Vercel
   * kills the function at 60s; the worst case after the budget is
   *   25s budget (includes the gather; one Cloud delete may still start
   *   past it — see purgeScormCloudForCourse)
   *   + 10s for a Cloud call started just before it (SCORM_CLOUD_TIMEOUT_MS)
   *   + 4s maxWait + 15s timeout for the teardown transaction
   *   = 54s, leaving ~6s for the post-commit audit.
   * Raising SCORM_CLOUD_TIMEOUT_MS above its 10s default eats that margin.
   */
  private static readonly SCORM_PURGE_BUDGET_MS = 25_000;
  /** Teardown transaction limits on the SCORM path — see the budget above. */
  private static readonly SCORM_TEARDOWN_TX = {
    timeout: 15_000,
    maxWait: 4_000,
  };

  /**
   * Refuses a course destroy that would take anything beyond this course's
   * own structure — learner rows, or this course's questions inside OTHER
   * courses' assessments — unless the caller opted in with `force`.
   * Structure-only courses (modules, assessments, no enrollments) are allowed
   * through; the teardown deletes those too.
   */
  private assertCourseDeleteForceIfLearnerState(
    impact: Awaited<ReturnType<CourseService['gatherCourseDeletionImpact']>>,
    options: { force?: boolean } | undefined,
    learnerStateError: string,
  ): void {
    if (options?.force) return;
    const reasons: string[] = [];
    if (impact.hasLearnerState) reasons.push(learnerStateError);
    if (impact.sharedQuestionUses > 0) {
      const courses = [
        ...new Set(
          impact.sharedQuestionAssessments.map(
            (a) => a.courseTitle ?? a.courseId,
          ),
        ),
      ];
      reasons.push(
        `Refusing to delete: ${impact.sharedQuestionUses} question use(s) from ` +
          "this course's question bank are in assessments of other courses " +
          `(${courses.join(', ')}${
            impact.sharedQuestionAssessmentsTruncated ? ', …' : ''
          }). Deleting the course removes those questions from those ` +
          'assessments, changing quizzes in courses you are not deleting. ' +
          'Remove them from those assessments first, or re-send with ' +
          '{ force: true } to proceed anyway.',
      );
    }
    if (reasons.length === 0) return;
    throw new HttpException(
      {
        status: HttpStatus.CONFLICT,
        error: reasons.join(' '),
        details: {
          learnerState: impact.learnerState,
          content: impact.content,
          sharedQuestionUses: impact.sharedQuestionUses,
          sharedQuestionAssessments: impact.sharedQuestionAssessments,
        },
      },
      HttpStatus.CONFLICT,
    );
  }

  /** Teardown counts that are learner rows (see teardownCourseLocalRows). */
  private static readonly LEARNER_DELETED_KEYS = [
    'enrollments',
    'scormRegistrations',
    'courseCompletions',
    'progressRows',
    'chapterCompletions',
    'moduleCompletions',
    'timeSpentRows',
    'timeSpentDailyRows',
    'lastSeenRows',
    'quizProgressRows',
    'quizAnswerRows',
    'formCompletions',
    'policyCompletions',
    'policyItemCompletions',
    'feedbackSubmissions',
    'assessmentAttempts',
    'assignmentSubmissions',
    'learnerPosts',
    'learnerPostComments',
  ] as const;

  /**
   * Learner rows the destroy actually removed. `purgedRegistrations` covers
   * the SCORM purge, which deletes ScormRegistration rows before the
   * transaction (so the teardown's own count can be 0 for them).
   */
  private static deletedLearnerRowCount(
    deleted: Record<string, number>,
    purgedRegistrations = 0,
  ): number {
    return (
      CourseService.LEARNER_DELETED_KEYS.reduce(
        (sum, key) => sum + (deleted[key] ?? 0),
        0,
      ) + purgedRegistrations
    );
  }

  /**
   * Anything a plain (non-force) delete would refuse — drives the audit
   * action. Reads the gather AND what was actually deleted: a forced delete
   * can remove rows written after the gather, and a forced retry of a
   * half-purged SCORM course can gather less than the first attempt saw.
   */
  private static isForcedCourseDelete(
    impact: Awaited<ReturnType<CourseService['gatherCourseDeletionImpact']>>,
    deleted: Record<string, number>,
    purgedRegistrations = 0,
  ): boolean {
    return (
      impact.hasLearnerState ||
      impact.sharedQuestionUses > 0 ||
      (deleted.sharedQuestionUses ?? 0) > 0 ||
      CourseService.deletedLearnerRowCount(deleted, purgedRegistrations) > 0
    );
  }

  /** Readable FK name for a P2003, which otherwise surfaces as a generic 403. */
  private static foreignKeyViolationTarget(
    err: Prisma.PrismaClientKnownRequestError,
  ): string | null {
    const meta = (err.meta ?? {}) as Record<string, unknown>;
    const target = meta.field_name ?? meta.constraint ?? meta.modelName;
    return typeof target === 'string' && target ? target : null;
  }

  /**
   * Close the door before the SCORM Cloud purge so no new launch can create a
   * Cloud registration mid-purge. Committed outside any transaction on
   * purpose — see destroyImportedScormCourse. The native path deactivates
   * inside the teardown transaction instead.
   */
  private async deactivateCourseBeforeDestroy(course: Course): Promise<void> {
    if (course.isActive) {
      await this.prisma.course.update({
        where: { id: course.id },
        data: { isActive: false },
      });
    }
  }

  /**
   * In-transaction re-count of the learner tables a no-force destroy must not
   * touch. Keyed like the gather (learner posts/comments by role), but limited
   * to the tables a learner writes to directly — derived rows (time-spent,
   * chapter completions…) cannot appear without one of these.
   */
  private async countLearnerRowsForDestroy(
    tx: Prisma.TransactionClient,
    courseId: string,
  ): Promise<Record<string, number>> {
    const [
      enrollments,
      scormRegistrations,
      courseCompletions,
      progressRows,
      learnerPostRows,
      learnerPostCommentRows,
      assessmentAttemptRows,
      assignmentSubmissionRows,
      formCompletionRows,
      policyCompletionRows,
    ] = await Promise.all([
      tx.userCourse.count({ where: { courseId } }),
      tx.scormRegistration.count({ where: { courseId } }),
      tx.courseCompletion.count({ where: { courseId } }),
      tx.userCourseProgress.count({ where: { courseId } }),
      tx.post.count({ where: { courseId, user: { role: Role.user } } }),
      tx.comment.count({
        where: { post: { courseId }, user: { role: Role.user } },
      }),
      tx.assessmentAttempt.count({ where: { assessment: { courseId } } }),
      tx.assignmentSubmission.count({ where: { assignment: { courseId } } }),
      tx.userFormCompletion.count({ where: { courseId } }),
      tx.userPolicyCompletion.count({ where: { courseId } }),
    ]);
    return {
      enrollments,
      scormRegistrations,
      courseCompletions,
      progressRows,
      learnerPostRows,
      learnerPostCommentRows,
      assessmentAttemptRows,
      assignmentSubmissionRows,
      formCompletionRows,
      policyCompletionRows,
    };
  }

  /**
   * Ordered local delete for every row scoped to a course, children →
   * parents. Shared by native and imported SCORM destroys — most course FKs
   * have no `onDelete: Cascade`, so a bare course.delete() P2003s.
   *
   * Chapter/assessment ids are re-read inside the transaction rather than
   * taken from the preview gather: a chapter or assessment added in between
   * would otherwise be missed by the scoped deletes and P2003 the Course row.
   *
   * Timeout: this runs ~35 sequential statements, and Prisma's 5s default
   * would surface a partial-looking "Transaction already closed" on a Neon
   * cold start. The native path gets 30s; the SCORM path passes the tighter
   * SCORM_TEARDOWN_TX because the Cloud purge already spent part of the 60s.
   *
   * P2025 on the Course row means a concurrent delete of the same course
   * committed first — reported as "already deleted", not a teardown failure.
   *
   * `deactivate` (native path) makes the isActive flip the transaction's first
   * statement: a rollback — or the function being killed — restores it with
   * everything else, and nothing in JS has to guess the prior state.
   * `afterCloudPurge` (SCORM path) only changes how refusals are worded: by
   * then the Cloud side is already gone. Its registration count says whether
   * learner registrations went too — a no-force purge never deletes any.
   */
  private async teardownCourseLocalRows(
    courseId: string,
    options: {
      force?: boolean;
      deactivate?: boolean;
      afterCloudPurge?: { registrationsDeleted: number };
      tx?: { timeout: number; maxWait: number };
    },
  ): Promise<Record<string, number>> {
    const purged = options.afterCloudPurge;
    const refusalSuffix = purged
      ? (purged.registrationsDeleted > 0
          ? ' SCORM Cloud content and learner registrations were already removed'
          : ' SCORM Cloud content was already removed (this request deleted no ' +
            'learner registrations)') +
        ' and the course stays deactivated; no other local record was ' +
        'deleted. Review the deletion preview again, then re-send with ' +
        '{ force: true } to finish the delete.'
      : ' Nothing was deleted. Review the deletion preview again, then ' +
        're-send with { force: true } to proceed.';
    const teardown = this.prisma.$transaction(
      async (tx) => {
        if (options.deactivate) {
          await tx.course.update({
            where: { id: courseId },
            data: { isActive: false },
          });
        }

        // Without force the pre-flight saw no learner rows, but it ran before
        // this transaction — re-count so a learner who enrolled, launched or
        // submitted in between is refused, not silently wiped (throwing rolls
        // everything back).
        if (!options.force) {
          const recount = await this.countLearnerRowsForDestroy(tx, courseId);
          const total = Object.values(recount).reduce((a, b) => a + b, 0);
          if (total > 0) {
            throw new HttpException(
              {
                status: HttpStatus.CONFLICT,
                error:
                  `Refusing to delete: ${total} learner record(s) were written ` +
                  'to this course while the delete was running.' +
                  refusalSuffix,
                details: { learnerState: recount },
              },
              HttpStatus.CONFLICT,
            );
          }
        }

        const [chapters, assessments] = await Promise.all([
          tx.chapter.findMany({
            where: { module: { courseId } },
            select: { id: true },
          }),
          tx.assessment.findMany({
            where: { courseId },
            select: { id: true },
          }),
        ]);
        const chapterIds = chapters.map((c) => c.id);
        const assessmentIds = assessments.map((a) => a.id);
        const counts: Record<string, number> = {};

        // Bell rows have a polymorphic `referenceId` with no FK, so nothing
        // cascades them: drop the ones naming this course or one of its
        // attempts / assignments / submissions (see the notify call sites),
        // which would otherwise link to a 404. Must run before those rows go.
        // Ids are UUIDs, so matching across entity types cannot collide.
        // Forum notifications key on the thread, which survives (detached).
        // Ids are resolved first so the delete is one `= ANY` probe of
        // notifications_referenceId_idx — an OR of subplans seq-scans it.
        const [attemptRefs, assignmentRefs, submissionRefs] = await Promise.all(
          [
            assessmentIds.length > 0
              ? tx.assessmentAttempt.findMany({
                  where: { assessmentId: { in: assessmentIds } },
                  select: { id: true },
                })
              : Promise.resolve([] as Array<{ id: string }>),
            tx.assignment.findMany({
              where: { courseId },
              select: { id: true },
            }),
            tx.assignmentSubmission.findMany({
              where: { assignment: { courseId } },
              select: { id: true },
            }),
          ],
        );
        const notificationRefIds = [
          courseId,
          ...[...attemptRefs, ...assignmentRefs, ...submissionRefs].map(
            (r) => r.id,
          ),
        ];
        counts.notifications = await tx.$executeRaw`
          DELETE FROM "notifications"
          WHERE "referenceId" = ANY(${notificationRefIds})`;

        // Forum threads outlive the course they were asked in — detach rather
        // than delete so the community history (and its comments/votes)
        // survives. ForumViewEvent.courseId is already ON DELETE SET NULL.
        //
        // They are also moved to 'inActive': getAllForumThreads shows every
        // `courseId: null` thread to EVERY learner, so a bare detach would
        // take discussions private to this course's cohort and publish them
        // platform-wide. 'inActive' is the existing moderation state (see
        // resolveNewThreadStatus) — hidden from learners, visible to admins,
        // and restorable one field at a time.
        counts.forumThreadsDetached = (
          await tx.forumThread.updateMany({
            where: { courseId },
            data: { courseId: null, status: 'inActive' },
          })
        ).count;

        // In-course discussion posts + their comments. Learner-authored ones
        // are counted as learnerState by the gather, so reaching here with
        // any means the caller forced. Counted separately so the audit can
        // tell learner writing from admin content (same rule as the gather).
        [counts.learnerPosts, counts.learnerPostComments] = await Promise.all([
          tx.post.count({ where: { courseId, user: { role: Role.user } } }),
          tx.comment.count({
            where: { post: { courseId }, user: { role: Role.user } },
          }),
        ]);
        const posts = await tx.post.findMany({
          where: { courseId },
          select: { id: true },
        });
        counts.postComments =
          posts.length > 0
            ? (
                await tx.comment.deleteMany({
                  where: { postId: { in: posts.map((p) => p.id) } },
                })
              ).count
            : 0;
        counts.posts = (
          await tx.post.deleteMany({ where: { courseId } })
        ).count;

        // Assessment stack. CourseCompletion.bestAttemptId points at an
        // attempt, so completions must go before attempts.
        counts.courseCompletions = (
          await tx.courseCompletion.deleteMany({ where: { courseId } })
        ).count;
        if (assessmentIds.length > 0) {
          // AttemptQuestionSnapshot cascades from the attempt.
          counts.assessmentAttempts = (
            await tx.assessmentAttempt.deleteMany({
              where: { assessmentId: { in: assessmentIds } },
            })
          ).count;
        }
        // Junction rows reference Question with a RESTRICT FK — clear them
        // before the question bank below.
        //
        // Cross-course arm first: a question from THIS course pulled into
        // another course's assessment would otherwise P2003 the question
        // delete and roll the whole teardown back. Unlinking it changes that
        // other course's quiz, so the pre-flight refuses it without `force`;
        // re-checking the count here closes the gap where a link was added
        // after the gather (throwing rolls the transaction back).
        counts.sharedQuestionUses = (
          await tx.assessmentQuestion.deleteMany({
            where: CourseService.sharedQuestionUseWhere(courseId),
          })
        ).count;
        // The pre-flight assert already refused known uses before anything
        // (including the SCORM Cloud purge) ran; this only catches a race.
        if (counts.sharedQuestionUses > 0 && !options.force) {
          throw new HttpException(
            {
              status: HttpStatus.CONFLICT,
              error:
                "Refusing to delete: this course's questions were added to " +
                "another course's assessment while the delete was running." +
                refusalSuffix,
            },
            HttpStatus.CONFLICT,
          );
        }
        counts.assessmentQuestions =
          assessmentIds.length > 0
            ? (
                await tx.assessmentQuestion.deleteMany({
                  where: { assessmentId: { in: assessmentIds } },
                })
              ).count
            : 0;
        counts.assessments = (
          await tx.assessment.deleteMany({ where: { courseId } })
        ).count;
        counts.questions = (
          await tx.question.deleteMany({ where: { courseId } })
        ).count;
        counts.questionCategories = (
          await tx.questionCategory.deleteMany({ where: { courseId } })
        ).count;

        // Assignments + student submissions (attachments cascade from both).
        counts.assignmentSubmissions = (
          await tx.assignmentSubmission.deleteMany({
            where: { assignment: { courseId } },
          })
        ).count;
        counts.assignments = (
          await tx.assignment.deleteMany({ where: { courseId } })
        ).count;

        // Feedback, registration forms, policies.
        counts.feedbackSubmissions = (
          await tx.courseFeedbackSubmission.deleteMany({ where: { courseId } })
        ).count;
        counts.feedbackForms = (
          await tx.courseFeedbackForm.deleteMany({ where: { courseId } })
        ).count;
        counts.formCompletions = (
          await tx.userFormCompletion.deleteMany({ where: { courseId } })
        ).count;
        counts.courseForms = (
          await tx.courseForm.deleteMany({ where: { courseId } })
        ).count;
        counts.policyItemCompletions = (
          await tx.userPolicyItemCompletion.deleteMany({
            where: { item: { policy: { courseId } } },
          })
        ).count;
        counts.policyCompletions = (
          await tx.userPolicyCompletion.deleteMany({ where: { courseId } })
        ).count;
        counts.policyItems = (
          await tx.policyItem.deleteMany({
            where: { policy: { courseId } },
          })
        ).count;
        counts.policies = (
          await tx.policy.deleteMany({ where: { courseId } })
        ).count;

        // Learner progress / time tracking.
        counts.progressRows = (
          await tx.userCourseProgress.deleteMany({ where: { courseId } })
        ).count;
        counts.lastSeenRows = (
          await tx.lastSeenSection.deleteMany({ where: { courseId } })
        ).count;
        counts.chapterCompletions = (
          await tx.userChapterCompletion.deleteMany({ where: { courseId } })
        ).count;
        counts.moduleCompletions = (
          await tx.userModuleCompletion.deleteMany({ where: { courseId } })
        ).count;
        counts.timeSpentRows = (
          await tx.sectionTimeSpent.deleteMany({ where: { courseId } })
        ).count;
        counts.timeSpentDailyRows = (
          await tx.sectionTimeSpentDaily.deleteMany({ where: { courseId } })
        ).count;
        if (chapterIds.length > 0) {
          counts.quizProgressRows = (
            await tx.quizProgress.deleteMany({
              where: { chapterId: { in: chapterIds } },
            })
          ).count;
          counts.quizAnswerRows = (
            await tx.quizAnswer.deleteMany({
              where: { chapterId: { in: chapterIds } },
            })
          ).count;
        }

        // SCORM rows. These would cascade with the Course, but deleting them
        // explicitly keeps the reported counts honest and the order auditable.
        // Native courses normally have none; the deletes are then no-ops.
        counts.scormRegistrations = (
          await tx.scormRegistration.deleteMany({ where: { courseId } })
        ).count;
        counts.scormPackages = (
          await tx.scormPackage.deleteMany({ where: { courseId } })
        ).count;

        // Enrollments before versions: UserCourse.enrolledVersionId is a
        // RESTRICT FK onto CourseVersion.
        counts.enrollments = (
          await tx.userCourse.deleteMany({ where: { courseId } })
        ).count;
        counts.versions = (
          await tx.courseVersion.deleteMany({ where: { courseId } })
        ).count;

        // Curriculum tree, leaf → root.
        if (chapterIds.length > 0) {
          // Only quizzes used by this course alone. Shared ones stay in the
          // bank for the other course; their placements here cascade with
          // the chapters below.
          counts.quizzes = (
            await tx.quiz.deleteMany({
              where: quizzesOnlyInChapters(chapterIds),
            })
          ).count;
          counts.sections = (
            await tx.section.deleteMany({
              where: { chapterId: { in: chapterIds } },
            })
          ).count;
          counts.chapters = (
            await tx.chapter.deleteMany({ where: { id: { in: chapterIds } } })
          ).count;
        }
        counts.modules = (
          await tx.module.deleteMany({ where: { courseId } })
        ).count;

        await tx.course.delete({ where: { id: courseId } });

        return counts;
      },
      options.tx ?? { timeout: 30000, maxWait: 8000 },
    );
    return teardown.catch((err: unknown) => {
      throw CourseService.isCourseRowMissing(err)
        ? CourseService.courseAlreadyDeletedError(err)
        : err;
    });
  }

  /**
   * A concurrent delete of the same course won the race. Same 403 + "Course
   * not found" every other lookup in this service answers for a missing
   * course (see deleteCourse), with a `code` so a client can treat it as done.
   */
  private static courseAlreadyDeletedError(
    cause: unknown,
    error = 'Course not found — it was deleted by another request while ' +
      'this one was running.',
  ): HttpException {
    return new HttpException(
      {
        status: HttpStatus.FORBIDDEN,
        code: 'COURSE_ALREADY_DELETED',
        error,
      },
      HttpStatus.FORBIDDEN,
      { cause },
    );
  }

  /** Best-effort: a failed lookup falls back to the plain "not found". */
  private async hasCompletedCourseDelete(courseId: string): Promise<boolean> {
    try {
      const row = await this.prisma.adminAuditLog.findFirst({
        where: {
          courseId,
          action: { in: CourseService.COMPLETED_DELETE_ACTIONS },
        },
        select: { id: true },
      });
      return Boolean(row);
    } catch {
      return false;
    }
  }

  /** P2025: the only required-record ops in the teardown are on the Course. */
  private static isCourseRowMissing(err: unknown): boolean {
    return (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2025'
    );
  }

  private static isCourseAlreadyDeletedError(err: unknown): boolean {
    return (
      err instanceof HttpException &&
      (err.getResponse() as Record<string, unknown>)?.code ===
        'COURSE_ALREADY_DELETED'
    );
  }

  /**
   * Permanently destroys a native (non-SCORM) course and every local row scoped
   * to it. Same safety contract as imported SCORM, minus SCORM Cloud teardown.
   *
   * Unlike the SCORM path nothing irreversible happens outside the
   * transaction, so the deactivation lives inside it too: a refused or failed
   * delete (or a killed function) rolls back to whatever isActive was —
   * including another admin's deactivation, which a JS-side "restore" would
   * have overwritten.
   */
  private async destroyNativeCourse(
    course: Course,
    options?: { force?: boolean; adminId?: string },
  ): Promise<ResponseDto> {
    const courseId = course.id;
    const impact = await this.gatherCourseDeletionImpact(courseId);

    this.assertCourseDeleteForceIfLearnerState(
      impact,
      options,
      'Refusing to delete: this course has learner data. ' +
        'Deleting it permanently removes every enrollment, progress record, ' +
        'completion, certificate and learner post/comment for this course. ' +
        'This cannot be undone. Re-send with { force: true } to destroy it ' +
        'anyway, or deactivate the course instead to hide it while keeping ' +
        'learner records.',
    );

    const deleted = await this.teardownCourseLocalRows(courseId, {
      force: options?.force,
      deactivate: course.isActive,
    });
    const learnerRowsDeleted = CourseService.deletedLearnerRowCount(deleted);

    if (options?.adminId) {
      await this.courseVersionService.writeAudit({
        adminId: options.adminId,
        action: CourseService.isForcedCourseDelete(impact, deleted)
          ? 'DELETE_COURSE_FORCE'
          : 'DELETE_COURSE',
        targetType: 'Course',
        targetId: courseId,
        courseId,
        metadata: {
          title: course.title,
          deliveryMode: course.deliveryMode,
          learnerState: impact.learnerState,
          content: impact.content,
          sharedQuestionUses: impact.sharedQuestionUses,
          sharedQuestionAssessments: impact.sharedQuestionAssessments,
          deleted,
        },
      });
    }

    return {
      message:
        impact.hasLearnerState || learnerRowsDeleted > 0
          ? 'Successfully deleted course and all learner records'
          : 'Successfully deleted course',
      statusCode: 200,
      data: { course, deleted },
    };
  }

  private static readonly PARTIAL_SCORM_DELETE_ACTION =
    'DELETE_SCORM_COURSE_PARTIAL';

  /** Audit actions of a destroy that committed (native or SCORM). */
  private static readonly COMPLETED_DELETE_ACTIONS = [
    'DELETE_COURSE',
    'DELETE_COURSE_FORCE',
    'DELETE_SCORM_COURSE',
    'DELETE_SCORM_COURSE_FORCE',
  ];

  private static latestPackageCreatedAt(
    packages: Array<{ createdAt?: Date | null }>,
  ): Date | undefined {
    let latest: Date | undefined;
    for (const p of packages) {
      if (p.createdAt && (!latest || p.createdAt > latest)) latest = p.createdAt;
    }
    return latest;
  }

  /**
   * Earlier SCORM_PURGE_INCOMPLETE attempts at destroying this course (see
   * destroyImportedScormCourse). `forced`: that attempt ran with force, or
   * purged registrations (which only a forced attempt can). Best-effort like
   * the audit itself — a failed lookup must not fail a committed destroy.
   * `since` (newest READY or PRUNED package): a re-import starts a new course life,
   * so partial attempts from before it are not part of this destroy.
   */
  private async findPriorPartialScormDeletes(
    courseId: string,
    since?: Date,
  ): Promise<Array<{ id: string; forced: boolean }>> {
    try {
      const rows = await this.prisma.adminAuditLog.findMany({
        where: {
          courseId,
          action: CourseService.PARTIAL_SCORM_DELETE_ACTION,
          ...(since ? { createdAt: { gt: since } } : {}),
        },
        select: { id: true, metadata: true },
        orderBy: { createdAt: 'asc' },
      });
      return rows.map((r) => {
        const meta = (r.metadata ?? {}) as Record<string, any>;
        return {
          id: r.id,
          forced:
            meta.force === true || (meta.cloud?.registrationsDeleted ?? 0) > 0,
        };
      });
    } catch (err) {
      CourseService.completionLogger.warn(
        `Could not read prior partial-delete audits for course ${courseId}: ${errorMessage(
          err,
        )}`,
      );
      return [];
    }
  }

  /**
   * Permanently destroys an imported SCORM course: SCORM Cloud assets first,
   * then every local row, then the Course itself.
   *
   * Why this can't be `prisma.course.delete()`:
   *  - Most course-scoped tables (UserCourse, progress, Module/Chapter/Section,
   *    policies, forms, assessments…) have NO `onDelete: Cascade` on Course, so
   *    a bare delete returns P2003 → the generic "associated with other
   *    records" 403 as soon as the import created its module tree.
   *  - ScormPackage/ScormRegistration DO cascade locally, which is exactly the
   *    danger: the rows holding the Cloud ids vanish and the Cloud course and
   *    every learner registration are orphaned with no way to find them again.
   *    So Cloud teardown must happen BEFORE the local delete.
   *
   * Safe by default: with any learner state (or cross-course question use)
   * present the delete is refused with a 409 listing what would be destroyed.
   * `force: true` performs the full destroy — same contract as unAssignCourse.
   * Both refusals happen here, before the Cloud purge; the teardown's own
   * re-checks only catch rows that appear mid-delete.
   *
   * A course with many registrations may not purge within one request, and a
   * Cloud timeout / 5xx stops the purge too (see purgeScormCloudForCourse).
   * Then this answers 409 with `code: 'SCORM_PURGE_INCOMPLETE'` and
   * `retryable: true`, having deleted only the purged registrations and
   * nothing else locally, and audits DELETE_SCORM_COURSE_PARTIAL; re-sending
   * the same request continues where it stopped. 409 rather than 202 so a
   * client that only checks for success can never mistake it for a finished
   * delete.
   *
   * Two concurrent deletes of the same course: the loser's teardown hits
   * P2025 and answers COURSE_ALREADY_DELETED (403 "Course not found", the
   * service's not-found convention) instead of "local teardown failed".
   */
  private async destroyImportedScormCourse(
    course: Course,
    options: { force?: boolean; adminId?: string } | undefined,
    startedAt: number,
  ): Promise<ResponseDto> {
    const courseId = course.id;
    const impact = await this.gatherCourseDeletionImpact(courseId);

    this.assertCourseDeleteForceIfLearnerState(
      impact,
      options,
      'Refusing to delete: this SCORM course has learner data. ' +
        'Deleting it permanently removes every enrollment, progress ' +
        'record, completion, certificate and learner post/comment for this ' +
        'course, and deletes the package and all learner registrations from ' +
        'SCORM Cloud. This cannot be undone. Re-send with { force: true } to ' +
        'destroy it anyway, or deactivate the course instead to hide it ' +
        'while keeping learner records.',
    );

    // ── 1. Close the door ─────────────────────────────────────────────────
    // An inactive course refuses learner launches (ScormRuntimeService: "This
    // course is not published yet"), so no new SCORM Cloud registration can be
    // created in the window between the Cloud purge and the local delete —
    // such a registration would survive on Cloud with no local row naming it.
    // If anything below fails the course is deliberately LEFT deactivated:
    // its Cloud assets may already be gone, so re-publishing would hand
    // learners launch links that 404.
    await this.deactivateCourseBeforeDestroy(course);

    // ── 2. SCORM Cloud (outside the transaction — it's HTTP) ───────────────
    const { purgedCloudCourseIds, ...cloud } =
      await this.purgeScormCloudForCourse(
        courseId,
        impact.packages,
        startedAt + CourseService.SCORM_PURGE_BUDGET_MS,
        Boolean(options?.force),
      );

    // Same meaning as the prune cron's PRUNED: Cloud course gone, row kept.
    // Committed now so a teardown that fails below cannot leave a READY
    // package the publish gate would accept (its launches would 404), and so
    // a retry skips these Cloud deletes. Best-effort: the partial audit
    // written on failure is the second line for the gate.
    if (purgedCloudCourseIds.length > 0) {
      try {
        await this.prisma.scormPackage.updateMany({
          where: {
            courseId,
            scormCloudCourseId: { in: purgedCloudCourseIds },
            status: { not: ScormPackageStatus.PRUNED },
          },
          data: { status: ScormPackageStatus.PRUNED },
        });
      } catch (err) {
        CourseService.completionLogger.warn(
          `SCORM course delete ${courseId}: could not mark purged packages PRUNED: ${errorMessage(
            err,
          )}`,
        );
      }
    }

    if (cloud.incomplete) {
      const why = cloud.retryableFailures.length
        ? `SCORM Cloud failed transiently (timeout or 5xx) on ${cloud.retryableFailures.length} object(s)`
        : 'the SCORM Cloud purge did not fit in one request';
      CourseService.completionLogger.warn(
        `SCORM course delete ${courseId}: ${why} — ${cloud.registrationsDeleted} registration(s) purged this request, ${cloud.registrationsRemaining} still pending; local teardown skipped until a retry`,
      );
      // Registrations purged here are gone for good, but the request "failed",
      // so without this row the only trace of the destruction would be a log
      // line. The finishing retry reads it back (findPriorPartialScormDeletes).
      if (options?.adminId) {
        await this.courseVersionService.writeAudit({
          adminId: options.adminId,
          action: CourseService.PARTIAL_SCORM_DELETE_ACTION,
          targetType: 'Course',
          targetId: courseId,
          courseId,
          metadata: {
            title: course.title,
            force: Boolean(options.force),
            learnerState: impact.learnerState,
            cloud,
          },
        });
      }
      throw new HttpException(
        {
          status: HttpStatus.CONFLICT,
          code: 'SCORM_PURGE_INCOMPLETE',
          retryable: true,
          error:
            `Partially purged: ${why} (${cloud.registrationsDeleted} ` +
            `registration(s) removed now, ${cloud.registrationsRemaining} ` +
            'still pending). The course is deactivated and nothing else was ' +
            'deleted. Retry the same delete to continue — each retry only ' +
            'handles what is left.',
          details: { cloud },
        },
        HttpStatus.CONFLICT,
      );
    }

    // ── 3. Local teardown, children → parents ─────────────────────────────
    let deleted: Record<string, number>;
    try {
      deleted = await this.teardownCourseLocalRows(courseId, {
        force: options?.force,
        afterCloudPurge: { registrationsDeleted: cloud.registrationsDeleted },
        tx: CourseService.SCORM_TEARDOWN_TX,
      });
    } catch (err) {
      // The other request finished the job; nothing here "failed".
      if (CourseService.isCourseAlreadyDeletedError(err)) throw err;
      CourseService.completionLogger.warn(
        `SCORM course delete ${courseId}: local teardown failed after the SCORM Cloud purge — course left deactivated: ${errorMessage(
          err,
        )}`,
      );
      // Cloud is purged but the course survives: like the incomplete path,
      // record it so the destruction is traceable, the publish gate refuses
      // the course, and the finishing retry's audit links back to it.
      if (options?.adminId) {
        await this.courseVersionService.writeAudit({
          adminId: options.adminId,
          action: CourseService.PARTIAL_SCORM_DELETE_ACTION,
          targetType: 'Course',
          targetId: courseId,
          courseId,
          metadata: {
            title: course.title,
            force: Boolean(options.force),
            learnerState: impact.learnerState,
            cloud,
            teardownError: errorMessage(err),
          },
        });
      }
      // The teardown's 409s are already worded for this case — pass them
      // through with the Cloud report rather than re-wrapping the message.
      if (
        err instanceof HttpException &&
        err.getStatus() === HttpStatus.CONFLICT
      ) {
        const body = err.getResponse() as Record<string, any>;
        throw new HttpException(
          { ...body, details: { ...(body?.details ?? {}), cloud } },
          HttpStatus.CONFLICT,
          { cause: err },
        );
      }
      const fkTarget =
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2003'
          ? CourseService.foreignKeyViolationTarget(err)
          : undefined;
      const cause =
        err instanceof HttpException
          ? (err.getResponse() as any)?.error ?? err.message
          : fkTarget !== undefined
            ? `a row still references this course${
                fkTarget ? ` (${fkTarget})` : ''
              }`
            : errorMessage(err);
      throw new HttpException(
        {
          status:
            err instanceof HttpException
              ? err.getStatus()
              : HttpStatus.FORBIDDEN,
          error:
            'SCORM Cloud assets were removed, but deleting the local course ' +
            `records failed (${cause}). The course has been left deactivated ` +
            'so learners cannot launch missing content — retry the delete.',
          details: { cloud, ...(fkTarget ? { constraint: fkTarget } : {}) },
        },
        err instanceof HttpException ? err.getStatus() : HttpStatus.FORBIDDEN,
        { cause: err },
      );
    }

    // Audit after commit — a failed audit write must not roll the destroy back
    // (see CourseVersionService.writeAudit's note on passing `tx`).
    if (options?.adminId) {
      // A forced earlier attempt may already have purged every registration,
      // so this (possibly no-force) finishing request can gather and delete
      // no learner rows at all — the destroy as a whole was still forced.
      // Newest READY or PRUNED package, as the publish gate measures it: a
      // FAILED/PROCESSING re-import attempt never started a new course life,
      // so it must not hide the partial attempts before it.
      const priorPartials = await this.findPriorPartialScormDeletes(
        courseId,
        CourseService.latestPackageCreatedAt(
          impact.packages.filter(
            (p) =>
              p.status === ScormPackageStatus.READY ||
              p.status === ScormPackageStatus.PRUNED,
          ),
        ),
      );
      const forcedEarlier = priorPartials.some((p) => p.forced);
      await this.courseVersionService.writeAudit({
        adminId: options.adminId,
        action:
          forcedEarlier ||
          CourseService.isForcedCourseDelete(
            impact,
            deleted,
            cloud.registrationsDeleted,
          )
            ? 'DELETE_SCORM_COURSE_FORCE'
            : 'DELETE_SCORM_COURSE',
        targetType: 'Course',
        targetId: courseId,
        courseId,
        metadata: {
          title: course.title,
          learnerState: impact.learnerState,
          content: impact.content,
          sharedQuestionUses: impact.sharedQuestionUses,
          sharedQuestionAssessments: impact.sharedQuestionAssessments,
          deleted,
          cloud,
          ...(priorPartials.length
            ? { priorPartialAuditIds: priorPartials.map((p) => p.id) }
            : {}),
        },
      });
    }

    return {
      message: cloud.failures.length
        ? 'Deleted the SCORM course, but some SCORM Cloud objects could not be removed — delete them from the Cloud console'
        : 'Successfully deleted SCORM course, its packages and all SCORM Cloud assets',
      statusCode: 200,
      data: { course, deleted, cloud },
    };
  }

  async deleteCourse(
    id: string,
    options?: { force?: boolean; adminId?: string },
  ): Promise<ResponseDto> {
    // The SCORM purge's time budget counts from here (≈ request start).
    const startedAt = Date.now();
    try {
      const course = await this.prisma.course.findUnique({
        where: { id },
      });
      if (!course) {
        // A double-click's second request (or a client retrying a delete
        // whose response it lost) lands after the first committed — give it
        // the same "treat as done" code as the in-flight race.
        if (await this.hasCompletedCourseDelete(id)) {
          throw CourseService.courseAlreadyDeletedError(
            null,
            'Course not found — it has already been deleted.',
          );
        }
        throw new Error('Course not found');
      }
      if (course.deliveryMode === CourseDeliveryMode.IMPORTED_SCORM) {
        return await this.destroyImportedScormCourse(
          course,
          options,
          startedAt,
        );
      }

      return await this.destroyNativeCourse(course, options);
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      // E.g. the SCORM pre-purge deactivation, after a concurrent delete of
      // the same course committed.
      if (CourseService.isCourseRowMissing(error)) {
        throw CourseService.courseAlreadyDeletedError(error);
      }
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2003'
      ) {
        // Foreign key constraint violation — name it: the teardown is meant
        // to clear every FK, so one surviving is a bug worth pinpointing.
        const constraint = CourseService.foreignKeyViolationTarget(error);
        throw new HttpException(
          {
            status: HttpStatus.FORBIDDEN,
            error: `Cannot delete it because it is associated with other records${
              constraint ? ` (${constraint})` : ''
            }.`,
            details: { constraint },
          },
          HttpStatus.FORBIDDEN,
          { cause: error },
        );
      } else {
        // Other errors
        throw new HttpException(
          {
            status: HttpStatus.FORBIDDEN,
            error: error?.message || 'Something went wrong',
          },
          HttpStatus.FORBIDDEN,
          {
            cause: error,
          },
        );
      }
    }
  }

  /**
   * Hard-deleting curriculum that no version references still cascades the
   * progress and completions learners recorded on it (live, unpinned
   * enrolments). Count them first and attribute the delete like any other
   * removal of learner records.
   */
  private async countLearnerRecordsOn(
    entity: 'Module' | 'Chapter' | 'Section',
    id: string,
  ): Promise<Record<string, number>> {
    if (entity === 'Section') {
      const [sectionProgress, lastSeen] = await Promise.all([
        this.prisma.userCourseProgress.count({ where: { sectionId: id } }),
        this.prisma.lastSeenSection.count({ where: { sectionId: id } }),
      ]);
      return { sectionProgress, lastSeen };
    }
    const where = entity === 'Chapter' ? { chapterId: id } : { moduleId: id };
    const [sectionProgress, chapterCompletions, moduleCompletions] =
      await Promise.all([
        this.prisma.userCourseProgress.count({ where }),
        this.prisma.userChapterCompletion.count({ where }),
        entity === 'Module'
          ? this.prisma.userModuleCompletion.count({ where: { moduleId: id } })
          : 0,
      ]);
    return { sectionProgress, chapterCompletions, moduleCompletions };
  }

  private async auditCurriculumDelete(args: {
    adminId?: string;
    entity: 'Module' | 'Chapter' | 'Section';
    targetId: string;
    courseId: string;
    title: string;
    learnerRecordsRemoved: Record<string, number>;
  }): Promise<void> {
    if (!args.adminId) return;
    await this.courseVersionService.writeAudit({
      adminId: args.adminId,
      action: `DELETE_${args.entity.toUpperCase()}`,
      targetType: args.entity,
      targetId: args.targetId,
      courseId: args.courseId,
      metadata: {
        title: args.title,
        learnerRecordsRemoved: args.learnerRecordsRemoved,
      },
    });
  }

  async deleteModule(id: string, adminId?: string): Promise<ResponseDto> {
    try {
      const mod = await this.prisma.module.findUnique({
        where: { id },
        include: { course: { select: { deliveryMode: true } } },
      });
      if (!mod) {
        throw new Error('Module not found');
      }
      await assertImportedCourseTreeLocked(
        this.prisma,
        { courseId: mod.courseId },
        { deliveryMode: mod.course?.deliveryMode },
      );

      const references =
        await this.courseVersionService.getReferencingVersionsWithEnrollments(
          'module',
          id,
          mod.courseId,
        );
      const referenced = references.versions.length > 0;
      if (referenced) {
        const archived = await this.prisma.module.update({
          where: { id },
          // archivedAt: authoritative timestamp for the inventory endpoint's
          // sort. Set explicitly (not derived from updatedAt) so it survives
          // subsequent edits to the row while archived.
          data: { isArchived: true, archivedAt: new Date() },
        });
        const publishedVersion = await this.autoPublishAfterStructureChange(
          mod.courseId,
          adminId,
          `Archived module "${mod.title}"`,
        );
        await this.writeArchiveAudit({
          adminId,
          entity: 'Module',
          targetId: id,
          courseId: mod.courseId,
          title: mod.title,
          stillServedTo: references.stillServedTo,
          versions: references.versions,
        });
        return {
          message: this.buildArchiveMessage(
            'Module',
            references.stillServedTo,
            references.versions,
          ),
          statusCode: 200,
          data: archived,
          outcome: 'archived',
          stillServedTo: references.stillServedTo,
          versionsReferencing: references.versions,
          publishedVersion: publishedVersion ?? undefined,
        };
      }

      const moduleRecords = await this.countLearnerRecordsOn('Module', id);
      await this.prisma.module.delete({
        where: { id },
      });
      await this.auditCurriculumDelete({
        adminId,
        entity: 'Module',
        targetId: id,
        courseId: mod.courseId,
        title: mod.title,
        learnerRecordsRemoved: moduleRecords,
      });

      const publishedVersion = await this.autoPublishAfterStructureChange(
        mod.courseId,
        adminId,
        `Removed module "${mod.title}"`,
      );

      return {
        message: publishedVersion
          ? `Successfully deleted module (published v${publishedVersion.versionNumber})`
          : 'Successfully deleted module record',
        statusCode: 200,
        data: mod,
        outcome: 'deleted',
        stillServedTo: 0,
        publishedVersion: publishedVersion ?? undefined,
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2003'
      ) {
        // Foreign key constraint violation
        throw new HttpException(
          {
            status: HttpStatus.FORBIDDEN,
            error:
              'Cannot delete it because it is associated with other records.',
          },
          HttpStatus.FORBIDDEN,
        );
      } else {
        // Other errors
        throw new HttpException(
          {
            status: HttpStatus.FORBIDDEN,
            error: error?.message || 'Something went wrong',
          },
          HttpStatus.FORBIDDEN,
          {
            cause: error,
          },
        );
      }
    }
  }

  async deleteChapter(id: string, adminId?: string): Promise<ResponseDto> {
    try {
      const chapter = await this.prisma.chapter.findUnique({
        where: { id },
        include: {
          module: {
            select: {
              courseId: true,
              course: { select: { deliveryMode: true } },
            },
          },
        },
      });
      if (!chapter) {
        throw new Error('Chapter not found');
      }

      const courseId = chapter.module.courseId;
      await assertImportedCourseTreeLocked(
        this.prisma,
        { courseId },
        { deliveryMode: chapter.module.course?.deliveryMode },
      );

      const references =
        await this.courseVersionService.getReferencingVersionsWithEnrollments(
          'chapter',
          id,
          courseId,
        );
      const referenced = references.versions.length > 0;
      if (referenced) {
        const archived = await this.prisma.chapter.update({
          where: { id },
          data: { isArchived: true, archivedAt: new Date() },
        });
        const publishedVersion = await this.autoPublishAfterStructureChange(
          courseId,
          adminId,
          `Archived chapter "${chapter.title}"`,
        );
        await this.writeArchiveAudit({
          adminId,
          entity: 'Chapter',
          targetId: id,
          courseId,
          title: chapter.title,
          stillServedTo: references.stillServedTo,
          versions: references.versions,
        });
        return {
          message: this.buildArchiveMessage(
            'Chapter',
            references.stillServedTo,
            references.versions,
          ),
          statusCode: 200,
          data: archived,
          outcome: 'archived',
          stillServedTo: references.stillServedTo,
          versionsReferencing: references.versions,
          publishedVersion: publishedVersion ?? undefined,
        };
      }

      const chapterRecords = await this.countLearnerRecordsOn('Chapter', id);
      await this.prisma.chapter.delete({
        where: { id },
      });
      await this.auditCurriculumDelete({
        adminId,
        entity: 'Chapter',
        targetId: id,
        courseId,
        title: chapter.title,
        learnerRecordsRemoved: chapterRecords,
      });

      const publishedVersion = await this.autoPublishAfterStructureChange(
        courseId,
        adminId,
        `Removed chapter "${chapter.title}"`,
      );

      return {
        message: publishedVersion
          ? `Successfully deleted chapter (published v${publishedVersion.versionNumber})`
          : 'Successfully deleted chapter record',
        statusCode: 200,
        data: chapter,
        outcome: 'deleted',
        stillServedTo: 0,
        publishedVersion: publishedVersion ?? undefined,
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2003'
      ) {
        // Foreign key constraint violation
        throw new HttpException(
          {
            status: HttpStatus.FORBIDDEN,
            error:
              'Cannot delete it because it is associated with other records.',
          },
          HttpStatus.FORBIDDEN,
        );
      } else {
        // Other errors
        throw new HttpException(
          {
            status: HttpStatus.FORBIDDEN,
            error: error?.message || 'Something went wrong',
          },
          HttpStatus.FORBIDDEN,
          {
            cause: error,
          },
        );
      }
    }
  }

  async deleteSection(id: string, adminId?: string): Promise<ResponseDto> {
    // try {
    //   const user = await this.prisma.section.findUnique({
    //     where: { id },
    //   });
    //   if (!user) {
    //     throw new Error('Section not found');
    //   }

    //   await this.prisma.section.delete({
    //     where: { id },
    //   });

    //   return {
    //     message: 'Successfully deleted section record',
    //     statusCode: 200,
    //     data: user,
    //   };
    // } catch (error) {
    //   throw new HttpException(
    //     {
    //       status: HttpStatus.FORBIDDEN,
    //       error: error?.message || 'Something went wrong',
    //     },
    //     HttpStatus.FORBIDDEN,
    //     {
    //       cause: error,
    //     },
    //   );
    // }

    try {
      const section = await this.prisma.section.findUnique({
        where: { id },
        include: {
          chapter: {
            select: {
              module: {
                select: {
                  courseId: true,
                  course: { select: { deliveryMode: true } },
                },
              },
            },
          },
        },
      });
      if (!section) {
        throw new Error('Section not found');
      }

      const courseId = section.chapter.module.courseId;
      await assertImportedCourseTreeLocked(
        this.prisma,
        { courseId },
        { deliveryMode: section.chapter.module.course?.deliveryMode },
      );

      // Already archived: hard-delete only when no version manifest still references it.
      if (section.isArchived) {
        const stillReferenced =
          await this.courseVersionService.isReferencedByAnyVersion(
            'section',
            id,
            courseId,
          );
        if (stillReferenced) {
          return {
            message:
              'Archived section is still referenced by a published version and cannot be removed',
            statusCode: 200,
            data: section,
          };
        }
        const archivedRecords = await this.countLearnerRecordsOn('Section', id);
        await this.prisma.section.delete({ where: { id } });
        await this.auditCurriculumDelete({
          adminId,
          entity: 'Section',
          targetId: id,
          courseId,
          title: section.title,
          learnerRecordsRemoved: archivedRecords,
        });
        return {
          message: 'Archived section permanently removed',
          statusCode: 200,
          data: section,
        };
      }

      const references =
        await this.courseVersionService.getReferencingVersionsWithEnrollments(
          'section',
          id,
          courseId,
        );
      const referenced = references.versions.length > 0;
      if (referenced) {
        const archived = await this.prisma.section.update({
          where: { id },
          data: { isArchived: true, archivedAt: new Date() },
        });
        const publishedVersion = await this.autoPublishAfterStructureChange(
          courseId,
          adminId,
          `Archived section "${section.title}"`,
        );
        await this.writeArchiveAudit({
          adminId,
          entity: 'Section',
          targetId: id,
          courseId,
          title: section.title,
          stillServedTo: references.stillServedTo,
          versions: references.versions,
        });
        return {
          message: this.buildArchiveMessage(
            'Section',
            references.stillServedTo,
            references.versions,
          ),
          statusCode: 200,
          data: archived,
          outcome: 'archived',
          stillServedTo: references.stillServedTo,
          versionsReferencing: references.versions,
          publishedVersion: publishedVersion ?? undefined,
        };
      }

      const sectionRecords = await this.countLearnerRecordsOn('Section', id);
      await this.prisma.section.delete({
        where: { id },
      });
      await this.auditCurriculumDelete({
        adminId,
        entity: 'Section',
        targetId: id,
        courseId,
        title: section.title,
        learnerRecordsRemoved: sectionRecords,
      });

      const publishedVersion = await this.autoPublishAfterStructureChange(
        courseId,
        adminId,
        `Removed section "${section.title}"`,
      );

      return {
        message: publishedVersion
          ? `Successfully deleted section (published v${publishedVersion.versionNumber})`
          : 'Successfully deleted section record',
        statusCode: 200,
        data: section,
        outcome: 'deleted',
        stillServedTo: 0,
        publishedVersion: publishedVersion ?? undefined,
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2003'
      ) {
        // Foreign key constraint violation
        throw new HttpException(
          {
            status: HttpStatus.FORBIDDEN,
            error:
              'Cannot delete it because it is associated with other records.',
          },
          HttpStatus.FORBIDDEN,
        );
      } else {
        // Other errors
        throw new HttpException(
          {
            status: HttpStatus.FORBIDDEN,
            error: error?.message || 'Something went wrong',
          },
          HttpStatus.FORBIDDEN,
          {
            cause: error,
          },
        );
      }
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  // Restore endpoints (PR 1)
  //
  // For every delete/unassign path that archives (instead of hard-deletes)
  // because a published version still references the row, we now expose an
  // explicit "un-archive" endpoint. Previously the only way back was the
  // accidental blind-key-copy path in updateChapter/updateModule, which was
  // both undocumented and easy to fire by mistake.
  //
  // Cascade semantics (verified 2026-08-08 against the delete methods above):
  // archiving a parent does NOT flip children's `isArchived` — the four
  // delete methods only touch their own row. Therefore the parent-chain
  // guard on restore must reject if the *immediate* parent is archived, and
  // for Section (two levels deep) also reject if the grandparent module is
  // archived. Restoring a child under an archived ancestor would leave the
  // tree inconsistent (a live section under an archived chapter), which no
  // downstream code is defensive against.
  //
  // Restoring a parent does NOT auto-restore its archived children — that's
  // deliberate (cascade-on-restore is too much magic on a high-consequence
  // path). The admin walks top-down: restore module first, then chapter,
  // then section/quiz, seeing the count of remaining archived descendants
  // in the FE toast.
  // ───────────────────────────────────────────────────────────────────────

  async restoreModule(id: string, adminId?: string): Promise<ResponseDto> {
    const mod = await this.prisma.module.findUnique({
      where: { id },
      select: {
        id: true,
        courseId: true,
        isArchived: true,
        title: true,
        course: { select: { deliveryMode: true } },
      },
    });
    if (!mod) {
      throw new HttpException(
        { status: HttpStatus.NOT_FOUND, error: 'Module not found' },
        HttpStatus.NOT_FOUND,
      );
    }
    await assertImportedCourseTreeLocked(
      this.prisma,
      { courseId: mod.courseId },
      { deliveryMode: mod.course?.deliveryMode },
    );
    if (!mod.isArchived) {
      throw new HttpException(
        {
          status: HttpStatus.CONFLICT,
          error: 'Cannot restore: Module is already live (not archived)',
          details: { id: mod.id, isArchived: false },
        },
        HttpStatus.CONFLICT,
      );
    }

    // Restore. archivedAt cleared so the row disappears from inventory and
    // sorting-by-archived-time never surfaces a live row.
    const restored = await this.prisma.module.update({
      where: { id },
      data: { isArchived: false, archivedAt: null },
    });

    // Look up the latest published version and check whether it references
    // this module. If it does, the row is already reachable by new
    // enrollments and the FE can suppress the "publish to make visible" note.
    const latest = await this.courseVersionService.getLatestPublishedVersion(
      mod.courseId,
    );
    const publishedInLatest = this._isRowInVersion(latest, 'module', id);

    // Best-effort audit — writeAudit swallows failures internally.
    if (adminId) {
      await this.courseVersionService.writeAudit({
        adminId,
        action: 'RESTORE_ENTITY',
        targetType: 'Module',
        targetId: id,
        courseId: mod.courseId,
        metadata: {
          entityType: 'module',
          priorIsArchived: true,
          parentWasArchived: false, // module has no parent
          publishedInLatest,
          title: mod.title,
        },
      });
    }

    return {
      message: 'Restored',
      statusCode: 200,
      data: {
        ...restored,
        entityType: 'module',
        latestPublishedVersionId: latest?.id ?? null,
        latestPublishedVersionNumber: latest?.versionNumber ?? null,
        publishedInLatest,
        note: publishedInLatest
          ? undefined
          : this.courseVersionService.buildRestoreNote(latest?.versionNumber),
      },
    };
  }

  async restoreChapter(id: string, adminId?: string): Promise<ResponseDto> {
    const chapter = await this.prisma.chapter.findUnique({
      where: { id },
      select: {
        id: true,
        moduleId: true,
        isArchived: true,
        title: true,
        module: {
          select: {
            id: true,
            isArchived: true,
            title: true,
            courseId: true,
            course: { select: { deliveryMode: true } },
          },
        },
      },
    });
    if (!chapter) {
      throw new HttpException(
        { status: HttpStatus.NOT_FOUND, error: 'Chapter not found' },
        HttpStatus.NOT_FOUND,
      );
    }
    await assertImportedCourseTreeLocked(
      this.prisma,
      { courseId: chapter.module.courseId },
      { deliveryMode: chapter.module.course?.deliveryMode },
    );
    if (!chapter.isArchived) {
      throw new HttpException(
        {
          status: HttpStatus.CONFLICT,
          error: 'Cannot restore: Chapter is already live (not archived)',
          details: { id: chapter.id, isArchived: false },
        },
        HttpStatus.CONFLICT,
      );
    }

    // Parent guard: reject if the module is archived. The admin must
    // restore the module first — a live chapter under an archived module
    // creates a tree inconsistency the rest of the system does not
    // defensively handle.
    if (chapter.module?.isArchived) {
      throw new HttpException(
        {
          status: HttpStatus.CONFLICT,
          error: `Cannot restore: parent Module "${chapter.module.title}" is archived; restore the module first`,
          details: {
            parentEntityType: 'module',
            parentId: chapter.module.id,
            parentTitle: chapter.module.title,
            chain: [
              {
                entityType: 'module',
                id: chapter.module.id,
                title: chapter.module.title,
              },
            ],
          },
        },
        HttpStatus.CONFLICT,
      );
    }

    const restored = await this.prisma.chapter.update({
      where: { id },
      data: { isArchived: false, archivedAt: null },
    });

    const courseId = chapter.module?.courseId ?? '';
    const latest = courseId
      ? await this.courseVersionService.getLatestPublishedVersion(courseId)
      : null;
    const publishedInLatest = this._isRowInVersion(latest, 'chapter', id);

    if (adminId) {
      await this.courseVersionService.writeAudit({
        adminId,
        action: 'RESTORE_ENTITY',
        targetType: 'Chapter',
        targetId: id,
        courseId,
        metadata: {
          entityType: 'chapter',
          priorIsArchived: true,
          parentWasArchived: false,
          publishedInLatest,
          title: chapter.title,
        },
      });
    }

    return {
      message: 'Restored',
      statusCode: 200,
      data: {
        ...restored,
        entityType: 'chapter',
        latestPublishedVersionId: latest?.id ?? null,
        latestPublishedVersionNumber: latest?.versionNumber ?? null,
        publishedInLatest,
        note: publishedInLatest
          ? undefined
          : this.courseVersionService.buildRestoreNote(latest?.versionNumber),
      },
    };
  }

  async restoreSection(id: string, adminId?: string): Promise<ResponseDto> {
    const section = await this.prisma.section.findUnique({
      where: { id },
      select: {
        id: true,
        chapterId: true,
        isArchived: true,
        title: true,
        chapter: {
          select: {
            id: true,
            isArchived: true,
            title: true,
            module: {
              select: {
                id: true,
                isArchived: true,
                title: true,
                courseId: true,
                course: { select: { deliveryMode: true } },
              },
            },
          },
        },
      },
    });
    if (!section) {
      throw new HttpException(
        { status: HttpStatus.NOT_FOUND, error: 'Section not found' },
        HttpStatus.NOT_FOUND,
      );
    }
    await assertImportedCourseTreeLocked(
      this.prisma,
      { courseId: section.chapter.module.courseId },
      { deliveryMode: section.chapter.module.course?.deliveryMode },
    );
    if (!section.isArchived) {
      throw new HttpException(
        {
          status: HttpStatus.CONFLICT,
          error: 'Cannot restore: Section is already live (not archived)',
          details: { id: section.id, isArchived: false },
        },
        HttpStatus.CONFLICT,
      );
    }

    // Parent-chain guard: walk chapter → module. Because archives don't
    // cascade, a section can legitimately sit under an archived chapter or
    // an archived module, and either state blocks restore.
    const chain: Array<{ entityType: string; id: string; title: string }> = [];
    if (section.chapter?.module?.isArchived) {
      chain.push({
        entityType: 'module',
        id: section.chapter.module.id,
        title: section.chapter.module.title,
      });
    }
    if (section.chapter?.isArchived) {
      chain.push({
        entityType: 'chapter',
        id: section.chapter.id,
        title: section.chapter.title,
      });
    }
    if (chain.length > 0) {
      // Report the highest archived ancestor first so the FE can direct the
      // admin at the top of the chain — restoring a mid-level ancestor
      // would still leave the section un-restorable.
      const highest = chain[0];
      throw new HttpException(
        {
          status: HttpStatus.CONFLICT,
          error: `Cannot restore: parent ${
            highest.entityType === 'module' ? 'Module' : 'Chapter'
          } "${highest.title}" is archived; restore the ${
            highest.entityType
          } first`,
          details: {
            parentEntityType: highest.entityType,
            parentId: highest.id,
            parentTitle: highest.title,
            chain,
          },
        },
        HttpStatus.CONFLICT,
      );
    }

    const restored = await this.prisma.section.update({
      where: { id },
      data: { isArchived: false, archivedAt: null },
    });

    const courseId = section.chapter?.module?.courseId ?? '';
    const latest = courseId
      ? await this.courseVersionService.getLatestPublishedVersion(courseId)
      : null;
    const publishedInLatest = this._isRowInVersion(latest, 'section', id);

    if (adminId) {
      await this.courseVersionService.writeAudit({
        adminId,
        action: 'RESTORE_ENTITY',
        targetType: 'Section',
        targetId: id,
        courseId,
        metadata: {
          entityType: 'section',
          priorIsArchived: true,
          parentWasArchived: false,
          publishedInLatest,
          title: section.title,
        },
      });
    }

    return {
      message: 'Restored',
      statusCode: 200,
      data: {
        ...restored,
        entityType: 'section',
        latestPublishedVersionId: latest?.id ?? null,
        latestPublishedVersionNumber: latest?.versionNumber ?? null,
        publishedInLatest,
        note: publishedInLatest
          ? undefined
          : this.courseVersionService.buildRestoreNote(latest?.versionNumber),
      },
    };
  }

  /**
   * Cheap membership probe for the restore response's `publishedInLatest`
   * field. Delegates to the manifest helper (already used by
   * `getReferencingVersionsWithEnrollments`) so a change in what "referenced"
   * means only has to move in one place.
   */
  private _isRowInVersion(
    version: { manifest: Prisma.JsonValue } | null | undefined,
    table: 'module' | 'chapter' | 'section' | 'quiz',
    sourceId: string,
  ): boolean {
    if (!version) return false;
    const parsed = parseManifest(version.manifest);
    return parsed ? isIdReferencedInManifest(parsed, table, sourceId) : false;
  }

  /**
   * Archive inventory for a course: every archived Module/Chapter/Section/
   * Quiz that still exists in the DB, annotated with "still served to" and
   * "which versions still reference this row".
   *
   * Pagination is in-memory because the archived-row count per course is
   * bounded by admin behaviour (typically dozens, worst case hundreds).
   * Cursor pagination against a UNION view is the escape hatch if a course
   * ever accumulates thousands of archived rows.
   *
   * The batched `getReferencingVersionsWithEnrollmentsBatch` helper turns
   * what would otherwise be O(N archived rows × M versions) manifest scans
   * into O(M) per entity type — the reason CC2 was folded into this PR.
   */
  async getArchivedInventory(
    courseId: string,
    opts: {
      page?: number;
      pageSize?: number;
      entityType?: 'module' | 'chapter' | 'section' | 'quiz';
      search?: string;
      sort?: string;
    },
  ): Promise<ResponseDto> {
    const page = Math.max(1, opts.page ?? 1);
    const pageSize = Math.min(100, Math.max(1, opts.pageSize ?? 20));
    const search = opts.search?.trim() || undefined;
    const sort = opts.sort || 'archivedAt:desc';

    const searchWhere = search
      ? { title: { contains: search, mode: 'insensitive' as const } }
      : {};

    const wantModule = !opts.entityType || opts.entityType === 'module';
    const wantChapter = !opts.entityType || opts.entityType === 'chapter';
    const wantSection = !opts.entityType || opts.entityType === 'section';
    const wantQuiz = !opts.entityType || opts.entityType === 'quiz';

    const [modules, chapters, sections, quizzes] = await Promise.all([
      wantModule
        ? this.prisma.module.findMany({
            where: { courseId, isArchived: true, ...searchWhere },
            select: {
              id: true,
              title: true,
              archivedAt: true,
              updatedAt: true,
            },
          })
        : Promise.resolve([]),
      wantChapter
        ? this.prisma.chapter.findMany({
            where: {
              module: { courseId },
              isArchived: true,
              ...searchWhere,
            },
            select: {
              id: true,
              title: true,
              archivedAt: true,
              updatedAt: true,
              module: {
                select: { id: true, title: true, isArchived: true },
              },
            },
          })
        : Promise.resolve([]),
      wantSection
        ? this.prisma.section.findMany({
            where: {
              chapter: { module: { courseId } },
              isArchived: true,
              ...searchWhere,
            },
            select: {
              id: true,
              title: true,
              archivedAt: true,
              updatedAt: true,
              chapter: {
                select: {
                  id: true,
                  title: true,
                  isArchived: true,
                  module: {
                    select: { id: true, title: true, isArchived: true },
                  },
                },
              },
            },
          })
        : Promise.resolve([]),
      wantQuiz
        ? this.prisma.quiz
            .findMany({
              where: {
                // Quizzes deleted from the bank while still placed in a
                // chapter of this course (the placement stays live; the
                // quiz-level archive hides it). Quizzes removed from a chapter
                // have a removed placement and go back to the bank on restore,
                // so — as before placements — they are not listed here.
                placements: { some: quizPlacementInCourse(courseId) },
                isArchived: true,
                ...(search
                  ? { question: { contains: search, mode: 'insensitive' } }
                  : {}),
              },
              select: {
                id: true,
                question: true,
                archivedAt: true,
                updatedAt: true,
                placements: {
                  where: quizPlacementInCourse(courseId),
                  orderBy: PLACEMENT_ORDER,
                  take: 1,
                  select: {
                    chapter: {
                      select: {
                        id: true,
                        title: true,
                        isArchived: true,
                        module: {
                          select: { id: true, title: true, isArchived: true },
                        },
                      },
                    },
                  },
                },
              },
            })
            .then((rows) =>
              rows.map(({ placements, ...q }) => ({
                ...q,
                chapter: placements[0]?.chapter ?? null,
              })),
            )
        : Promise.resolve([]),
    ]);

    type Row = {
      id: string;
      entityType: 'module' | 'chapter' | 'section' | 'quiz';
      title: string;
      parentPath: string | null;
      parentIsArchived: boolean;
      parentId: string | null;
      parentEntityType: 'module' | 'chapter' | null;
      archivedAt: Date | null;
      stillServedTo: number;
      versionsReferencing: Array<{
        versionId: string;
        versionNumber: number;
        status: string;
        enrollmentCount: number;
      }>;
    };

    // effectiveArchivedAt: falls back to updatedAt when the row was archived
    // before the archivedAt column existed and the backfill migration copied
    // updatedAt into archivedAt. We keep both in mind here because a row can
    // still legitimately have archivedAt = null in edge scenarios (e.g. an
    // older archive that predates both the backfill and PR 1 was subsequently
    // re-archived by hand in the DB) — this fallback keeps the sort stable.
    const effArchivedAt = (r: { archivedAt: Date | null; updatedAt: Date }) =>
      r.archivedAt ?? r.updatedAt;

    const flat: Row[] = [
      ...modules.map<Row>((m) => ({
        id: m.id,
        entityType: 'module',
        title: m.title,
        parentPath: null,
        parentIsArchived: false,
        parentId: null,
        parentEntityType: null,
        archivedAt: effArchivedAt(m),
        stillServedTo: 0,
        versionsReferencing: [],
      })),
      ...chapters.map<Row>((c) => ({
        id: c.id,
        entityType: 'chapter',
        title: c.title,
        parentPath: c.module.title,
        parentIsArchived: c.module.isArchived,
        parentId: c.module.isArchived ? c.module.id : null,
        parentEntityType: c.module.isArchived ? 'module' : null,
        archivedAt: effArchivedAt(c),
        stillServedTo: 0,
        versionsReferencing: [],
      })),
      ...sections.map<Row>((s) => ({
        id: s.id,
        entityType: 'section',
        title: s.title,
        parentPath: `${s.chapter.module.title} › ${s.chapter.title}`,
        // Highest-severity archived ancestor determines parentIsArchived.
        // If the module is archived we point the FE at the module first
        // because restoring the section requires the module to be restored
        // first anyway.
        parentIsArchived: s.chapter.module.isArchived || s.chapter.isArchived,
        parentId: s.chapter.module.isArchived
          ? s.chapter.module.id
          : s.chapter.isArchived
            ? s.chapter.id
            : null,
        parentEntityType: s.chapter.module.isArchived
          ? 'module'
          : s.chapter.isArchived
            ? 'chapter'
            : null,
        archivedAt: effArchivedAt(s),
        stillServedTo: 0,
        versionsReferencing: [],
      })),
      ...quizzes.map<Row>((q) => ({
        id: q.id,
        entityType: 'quiz',
        // Quizzes don't have a `title` column — surface the question text
        // (truncated) so inventory search-by-title still works usefully.
        title:
          q.question.length > 100 ? q.question.slice(0, 100) + '…' : q.question,
        parentPath: q.chapter
          ? `${q.chapter.module.title} › ${q.chapter.title}`
          : null,
        parentIsArchived: q.chapter
          ? q.chapter.module.isArchived || q.chapter.isArchived
          : false,
        parentId: q.chapter
          ? q.chapter.module.isArchived
            ? q.chapter.module.id
            : q.chapter.isArchived
              ? q.chapter.id
              : null
          : null,
        parentEntityType: q.chapter
          ? q.chapter.module.isArchived
            ? 'module'
            : q.chapter.isArchived
              ? 'chapter'
              : null
          : null,
        archivedAt: effArchivedAt(q),
        stillServedTo: 0,
        versionsReferencing: [],
      })),
    ];

    // Batch-resolve stillServedTo/versionsReferencing per entity type. This
    // is O(#entity_types × #versions) manifest scans total, regardless of
    // how many archived rows fit in the inventory. Without CC2 this would be
    // O(#rows × #versions) — 20× worse on a fully-populated page.
    const idsByType = new Map<
      'module' | 'chapter' | 'section' | 'quiz',
      string[]
    >();
    for (const row of flat) {
      const bucket = idsByType.get(row.entityType) ?? [];
      bucket.push(row.id);
      idsByType.set(row.entityType, bucket);
    }
    const referencesByType = new Map<
      string,
      Awaited<
        ReturnType<
          typeof this.courseVersionService.getReferencingVersionsWithEnrollmentsBatch
        >
      >
    >();
    for (const [type, ids] of idsByType) {
      if (ids.length === 0) continue;
      const map =
        await this.courseVersionService.getReferencingVersionsWithEnrollmentsBatch(
          type,
          ids,
          courseId,
        );
      referencesByType.set(type, map);
    }
    for (const row of flat) {
      const map = referencesByType.get(row.entityType);
      const ref = map?.get(row.id);
      if (ref) {
        row.stillServedTo = ref.stillServedTo;
        row.versionsReferencing = ref.versions;
      }
    }

    // Sort. `stillServedTo:desc` sorts to help the admin triage
    // highest-consequence archives first (many pinned learners still
    // seeing content that admin thinks is deleted).
    const [sortKey, sortDirRaw] = sort.split(':');
    const sortDir = sortDirRaw === 'asc' ? 1 : -1;
    flat.sort((a, b) => {
      if (sortKey === 'title') {
        return a.title.localeCompare(b.title) * sortDir;
      }
      if (sortKey === 'stillServedTo') {
        return (a.stillServedTo - b.stillServedTo) * sortDir;
      }
      // Default: archivedAt. Null archivedAt sorts last regardless of dir
      // (both edges of the sort are more interesting than unknown times).
      const aTime = a.archivedAt?.getTime() ?? -Infinity;
      const bTime = b.archivedAt?.getTime() ?? -Infinity;
      return (aTime - bTime) * sortDir;
    });

    const total = flat.length;
    const paged = flat.slice((page - 1) * pageSize, page * pageSize);

    return {
      message: 'OK',
      statusCode: 200,
      data: {
        rows: paged,
        total,
        page,
        pageSize,
      },
    };
  }

  // async assignCourse(userId: string, courseId: string): Promise<ResponseDto> {
  //   try {
  //     const course = await this.prisma.course.findUnique({
  //       where: { id: courseId },
  //     });
  //     if (!course) {
  //       throw new Error('course not found');
  //     }
  //     const user = await this.prisma.user.findUnique({
  //       where: { id: userId },
  //     });
  //     if (!user) {
  //       throw new Error('user not found');
  //     }

  //     // Assign the course to the user
  //     await this.prisma.user.update({
  //       where: { id: userId },
  //       data: {
  //         courses: {
  //           connect: { id: courseId },
  //         },
  //       },
  //     });

  //     return {
  //       message: 'Successfully assigned course to user',
  //       statusCode: 200,
  //       data: {},
  //     };
  //   } catch (error) {
  //     throw new HttpException(
  //       {
  //         status: HttpStatus.FORBIDDEN,
  //         error: error?.message || 'Something went wrong',
  //       },
  //       HttpStatus.FORBIDDEN,
  //       {
  //         cause: error,
  //       },
  //     );
  //   }
  // }

  async assignCourse(userId: string, courseId: string): Promise<ResponseDto> {
    try {
      // Check if the course exists
      const course = await this.prisma.course.findUnique({
        where: { id: courseId },
      });
      if (!course) {
        throw new HttpException(
          { status: HttpStatus.NOT_FOUND, error: 'Course not found.' },
          HttpStatus.NOT_FOUND,
        );
      }

      // Check if the user exists
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
      });
      if (!user) {
        throw new HttpException(
          { status: HttpStatus.NOT_FOUND, error: 'User not found.' },
          HttpStatus.NOT_FOUND,
        );
      }

      // Check if the course is already assigned to the user
      const existingAssignment = await this.prisma.userCourse.findUnique({
        where: {
          userId_courseId: {
            userId,
            courseId,
          },
        },
      });
      if (existingAssignment) {
        throw new HttpException(
          {
            status: HttpStatus.CONFLICT,
            error:
              'This course is already assigned to this user. No changes were made.',
          },
          HttpStatus.CONFLICT,
        );
      }

      // Assign the course to the user by creating a new entry in UserCourse table
      await this.prisma.userCourse.create({
        data: {
          userId,
          courseId,
          isActive: false, // Default status as inactive
          isPaid: false, // Default payment status as unpaid
        },
      });

      return {
        message: 'Successfully assigned course to user',
        statusCode: 200,
        data: {},
      };
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new HttpException(
          {
            status: HttpStatus.CONFLICT,
            error:
              'This course is already assigned to this user. No changes were made.',
          },
          HttpStatus.CONFLICT,
        );
      }
      throw new HttpException(
        {
          status: HttpStatus.BAD_REQUEST,
          error:
            error instanceof Error ? error.message : 'Something went wrong',
        },
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  async assignCoursePublic(
    userId: string,
    courseId: string,
  ): Promise<ResponseDto> {
    try {
      const course = await this.prisma.course.findUnique({
        where: { id: courseId },
      });
      if (!course) {
        throw new HttpException(
          { status: HttpStatus.NOT_FOUND, error: 'Course not found.' },
          HttpStatus.NOT_FOUND,
        );
      }
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
      });
      if (!user) {
        throw new HttpException(
          { status: HttpStatus.NOT_FOUND, error: 'User not found.' },
          HttpStatus.NOT_FOUND,
        );
      }

      const existingAssignment = await this.prisma.userCourse.findUnique({
        where: {
          userId_courseId: {
            userId,
            courseId,
          },
        },
      });
      if (existingAssignment) {
        throw new HttpException(
          {
            status: HttpStatus.CONFLICT,
            error:
              'This course is already assigned to this user. No changes were made.',
          },
          HttpStatus.CONFLICT,
        );
      }

      await this.prisma.userCourse.create({
        data: {
          userId,
          courseId,
          isActive: false, // Default status as inactive
          isPaid: false, // Default payment status as unpaid
        },
      });

      return {
        message: 'Successfully assigned course to user',
        statusCode: 200,
        data: {},
      };
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new HttpException(
          {
            status: HttpStatus.CONFLICT,
            error:
              'This course is already assigned to this user. No changes were made.',
          },
          HttpStatus.CONFLICT,
        );
      }
      throw new HttpException(
        {
          status: HttpStatus.BAD_REQUEST,
          error:
            error instanceof Error ? error.message : 'Something went wrong',
        },
        HttpStatus.BAD_REQUEST,
      );
    }
  }
  async unAssignCourse(
    userId: string,
    courseId: string,
    options?: { force?: boolean; adminId?: string },
  ): Promise<ResponseDto> {
    try {
      // Check if the user exists
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
      });
      if (!user) {
        throw new Error('User not found');
      }

      // Check if the course exists
      const course = await this.prisma.course.findUnique({
        where: { id: courseId },
      });
      if (!course) {
        throw new Error('Course not found');
      }
      // IMPORTED_SCORM was refused outright in v1: unassigning deleted the
      // UserCourse row but nothing removed the learner's ScormRegistration, so
      // the next launch after a re-assign resumed their old Cloud progress —
      // exactly the loophole the residual guard below exists to close. It is
      // supported now because the wipe deletes that row inside the transaction
      // and tears the Cloud registration down after it.
      //
      // No deliveryMode branch is needed to do it: the wipe deletes by
      // (userId, courseId) and a native course simply has no rows, so the
      // teardown keys off what actually came back rather than off a flag that
      // could disagree with the data. See purgeScormCloudForLearner.

      // Check if the user-course relation exists
      const userCourse = await this.prisma.userCourse.findFirst({
        where: { userId, courseId },
      });
      if (!userCourse) {
        throw new Error('User is not assigned to this course');
      }

      // ── Unassign/Reassign loophole guard ──────────────────────────────────
      // Multiple learner-state tables are keyed by (userId, courseId, …) or
      // (userId, chapterId, …) or (userId, assessmentId, …) with NO FK to
      // UserCourse. Prior to this guard, deleting the UserCourse row left all
      // that state orphaned; a follow-up assignCourse then created a fresh
      // UserCourse (null pin) and, on activation, pinned the learner to the
      // current LATEST version — silently re-attaching the old progress,
      // completion, quiz-answer, and assessment-attempt rows to a potentially
      // larger denominator. The learner's % could drop (100% → 92%) and a
      // certified completer could quietly move off their frozen pin.
      //
      // The detection MUST enumerate the same 13 tables that
      // resetUserCourseProgress deletes — otherwise a learner who did chapter
      // quizzes / signed a policy / sat the assessment but has zero section
      // progress passes as "clean" and the loophole survives narrower.
      const residual = await this.probeUserCourseResidualState(
        userId,
        courseId,
      );

      if (residual.hasAny && !options?.force) {
        throw new HttpException(
          {
            status: HttpStatus.CONFLICT,
            error:
              'Refusing to unassign: learner has progress or completion data. ' +
              'Deleting the enrollment now would leave orphaned state that ' +
              'silently re-attaches on re-assignment (progress % may drop, ' +
              'completion may be re-pinned to a newer version). ' +
              'Re-send with { force: true } to wipe all learner state for ' +
              'this course, or use POST /courses/enrollments/migrate-version ' +
              'to move the learner between versions without touching progress.',
            details: residual.counts,
          },
          HttpStatus.CONFLICT,
        );
      }

      // Force path (or clean unassign): delete UserCourse and ALL residual
      // learner state atomically so the next assignCourse cannot resurrect it.
      // Uses the same enumeration as resetUserCourseProgress via the shared
      // wipeUserCourseState helper so the two paths can't drift.
      //
      // Timeout matters here: the wipe does ~13 sequential deleteMany calls
      // plus the UserCourse delete. Prisma's default interactive-transaction
      // budget is 5s; on Neon with cold starts and connection_limit=1 that
      // is tight and would surface as "Transaction already closed" rolling
      // the whole wipe back — the same failure mode publishNewVersion
      // already documents.
      const wiped = await this.prisma.$transaction(
        async (tx) => {
          const counts = await this.wipeUserCourseState(tx, userId, courseId, {
            // Unassign removes the enrollment entirely, so time-spent should
            // go too — resetUserCourseProgress preserves totalSeconds
            // intentionally (it's a "reset progress" not "erase enrollment").
            deleteSectionTimeSpent: true,
            // Same reasoning for SCORM: the enrollment is going, so the
            // learner's registration goes with it. No-op on a native course
            // (no rows match); the Cloud teardown below is skipped too.
            deleteScormRegistrations: true,
            // Forward the ids we already resolved in the probe so we don't
            // re-run the same two findMany inside the interactive tx.
            chapterIds: residual.chapterIds,
            assessmentIds: residual.assessmentIds,
          });
          await tx.userCourse.delete({ where: { id: userCourse.id } });
          return counts;
        },
        { timeout: 15000, maxWait: 5000 },
      );

      // SCORM Cloud teardown, once the local state is committed. HTTP cannot
      // run inside the transaction, and this order is the safe one — see
      // purgeScormCloudForLearner for why it inverts the course-destroy path.
      const scormCloud = wiped.scormCloudRegistrationIds.length
        ? await this.purgeScormCloudForLearner(
            userId,
            courseId,
            wiped.scormCloudRegistrationIds,
          )
        : null;

      // Audit trail — write for every force-wipe (not just "hadResidualState")
      // so a clean unassign of a learner who just happened to have completed
      // one attempt still leaves a row. Use the shared writeAudit helper so
      // the actor's email is denormalised and the write is best-effort.
      if (options?.adminId && (residual.hasAny || options.force)) {
        await this.courseVersionService.writeAudit({
          adminId: options.adminId,
          action: residual.hasAny ? 'UNASSIGN_COURSE_FORCE' : 'UNASSIGN_COURSE',
          targetType: 'UserCourse',
          targetId: userCourse.id,
          courseId,
          userId,
          metadata: {
            ...residual.counts,
            wiped,
            scormCloud: scormCloud ?? undefined,
            priorEnrolledVersionId: userCourse.enrolledVersionId,
          },
        });
      }

      // A Cloud failure does not fail the request: the enrollment and every
      // local row are already gone, so the learner IS unassigned. Say so, and
      // name the leftovers rather than reporting an unqualified success —
      // those ids are what an admin needs to clear them from the Cloud console.
      const cloudFailed = scormCloud?.failures.length
        ? ` ${scormCloud.failures.length} SCORM Cloud registration(s) could ` +
          `not be removed — delete them from the Cloud console: ` +
          scormCloud.failures.join(', ')
        : '';

      return {
        message:
          (residual.hasAny
            ? 'Successfully unassigned course and wiped all learner state (force)'
            : 'Successfully unassigned course from user') + cloudFailed,
        statusCode: 200,
        data: {
          wiped: residual.hasAny ? wiped : undefined,
          scormCloud: scormCloud ?? undefined,
        },
      };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Failed to unassign course from user',
        },
        HttpStatus.FORBIDDEN,
      );
    }
  }

  async toggleCourseStatus(
    userId: string,
    courseId: string,
    isActive: boolean,
  ): Promise<ResponseDto> {
    try {
      // Check if the user exists
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
      });
      if (!user) {
        throw new Error('User not found');
      }

      // Check if the course exists
      const course = await this.prisma.course.findUnique({
        where: { id: courseId },
      });
      if (!course) {
        throw new Error('Course not found');
      }

      // Check if the user-course relation exists
      const userCourse = await this.prisma.userCourse.findFirst({
        where: { userId, courseId },
      });
      if (!userCourse) {
        throw new Error('User is not assigned to this course');
      }

      // Update the isActive status for the user-course relation. On the first
      // false→true activation, stamp activatedAt — this is the engagement
      // "start line" for NEVER_STARTED reminders. Only set it once (don't reset
      // on a later deactivate/reactivate would be a product call; keeping the
      // first activation is the conservative choice).
      const isFirstActivation =
        isActive && !userCourse.isActive && !userCourse.activatedAt;

      await this.prisma.$transaction(async (tx) => {
        await tx.userCourse.update({
          where: { id: userCourse.id },
          data: {
            isActive,
            ...(isFirstActivation ? { activatedAt: new Date() } : {}),
          },
        });

        if (isFirstActivation && !userCourse.enrolledVersionId) {
          await this.courseVersionService.pinEnrollmentToLatest(
            userCourse.id,
            tx,
          );
        }
      });

      return {
        message: `Successfully ${
          isActive ? 'activated' : 'deactivated'
        } course status for user`,
        statusCode: 200,
        data: {
          userId,
          courseId,
          isActive,
        },
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error:
            error?.message ||
            `Failed to ${isActive ? 'activate' : 'deactivate'} course status`,
        },
        HttpStatus.FORBIDDEN,
      );
    }
  }

  async toggleCoursePaymentStatus(
    userId: string,
    courseId: string,
    isPaid: boolean,
  ): Promise<ResponseDto> {
    try {
      // Check if the user exists
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
      });
      if (!user) {
        throw new Error('User not found');
      }

      // Check if the course exists
      const course = await this.prisma.course.findUnique({
        where: { id: courseId },
      });
      if (!course) {
        throw new Error('Course not found');
      }

      // Check if the user-course relation exists
      const userCourse = await this.prisma.userCourse.findFirst({
        where: { userId, courseId },
      });
      if (!userCourse) {
        throw new Error('User is not assigned to this course');
      }

      // Update the isActive status for the user-course relation
      await this.prisma.userCourse.update({
        where: { id: userCourse.id },
        data: { isPaid },
      });

      return {
        message: `Successfully ${
          isPaid ? 'activated' : 'deactivated'
        } course payment status for user`,
        statusCode: 200,
        data: {
          userId,
          courseId,
          isPaid,
        },
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error:
            error?.message ||
            `Failed to ${
              isPaid ? 'activate' : 'deactivate'
            } course payment status`,
        },
        HttpStatus.FORBIDDEN,
      );
    }
  }

  async getAllAssignedCourses(userId: string, role: string): Promise<any> {
    try {
      const whereCondition =
        role === 'user' ? { userId, isActive: true } : { userId };

      const assignedCourses = await this.prisma.userCourse.findMany({
        where: whereCondition,
        include: {
          course: {
            include: {
              category: { select: courseCategorySelect },
              courseForms: {
                where: { detachedAt: null },
                include: {
                  userFormCompletions: {
                    where: { userId },
                    select: { isComplete: true, metadata: true },
                  },
                },
              },
              // Current policies and items only; removed ones are kept as
              // evidence but no longer apply.
              Policy: {
                where: { detachedAt: null },
                include: {
                  completions: {
                    where: { userId },
                    select: { isComplete: true },
                  },
                  items: {
                    where: { isRequired: true, detachedAt: null },
                    include: {
                      completions: {
                        where: { userId },
                        select: { isComplete: true },
                      },
                    },
                  },
                },
              },
              // Live denominator source for UNPINNED learners (the pinned
              // path uses versionSectionCounts from CourseVersion.sectionCount
              // and skips this entirely). It must match countCompletionDenominator's
              // live path — isArchived:false + isActive:true at every level —
              // otherwise the list card can show 87% while the completion
              // gate treats the learner as done. Now that "delete" archives
              // instead of hard-deleting when a version references the row,
              // archived sections routinely exist in the tree and this
              // divergence would fire on almost every course that has ever
              // been edited.
              modules: {
                where: { isArchived: false },
                select: {
                  chapters: {
                    where: { isArchived: false },
                    select: {
                      _count: {
                        select: {
                          sections: {
                            where: { isArchived: false, isActive: true },
                          },
                        },
                      },
                    },
                  },
                },
              },
              // Filter the numerator to match the denominator above
              // (modules → chapters → sections filter isArchived:false,
              // isActive:true). Prior to this filter, an unpinned learner
              // with progress on a now-archived section would push
              // percentage past 100 (userCourseProgressCount / sectionsCount
              // with mismatched filters). The FE's calculateProgress helper
              // does not clamp — see docs/frontend-progress-display-guide.md
              // §4.2 line 106 — so the ratio must be pre-clamped here.
              // UserCourseProgress cascades on section hard-delete but
              // survives archive; this filter is the reason.
              _count: {
                select: {
                  UserCourseProgress: {
                    where: {
                      userId,
                      Section: { isArchived: false, isActive: true },
                    },
                  },
                },
              },
              feedbackForm: {
                select: {
                  isRequired: true,
                  isActive: true,
                  requiredSince: true,
                },
              },
              LastSeenSection: {
                where: { userId },
                take: 1,
                orderBy: { updatedAt: 'desc' },
                include: {
                  section: { select: { title: true } },
                },
              },
            },
          },
        },
      });

      if (!assignedCourses.length) {
        return {
          message: 'Successfully retrieved assigned courses',
          statusCode: 200,
          data: [],
        };
      }

      const courseIds = assignedCourses.map((uc) => uc.courseId);
      const [feedbackSubmissions, completions] = await Promise.all([
        this.prisma.courseFeedbackSubmission.findMany({
          where: { userId, courseId: { in: courseIds } },
          select: { courseId: true },
        }),
        // Completion timestamps drive the post-completion access window so the
        // list can flag expired courses without a per-course gate fetch.
        this.prisma.courseCompletion.findMany({
          where: { userId, courseId: { in: courseIds } },
          select: {
            courseId: true,
            courseCompletedAt: true,
            validityDaysAtCompletion: true,
            certificateId: true,
            certificateUrl: true,
            certificateIssuedAt: true,
            certificateSource: true,
          },
        }),
      ]);
      const feedbackSubmittedIds = new Set(
        feedbackSubmissions.map((s) => s.courseId),
      );
      const completedAtByCourse = new Map(
        completions
          .filter((c) => c.courseCompletedAt)
          .map((c) => [c.courseId, c.courseCompletedAt as Date]),
      );
      const certificateByCourse = new Map(
        completions.map((c) => [c.courseId, c]),
      );

      // Percentages via the shared engine. Batched across every assigned
      // course in one call — a 10-course dashboard costs a fixed number of
      // round trips, not one per card. Pins are already on the rows, so the
      // engine skips its own enrollment lookup.
      //
      // Previously the denominator came from the stored
      // CourseVersion.sectionCount while the numerator came from a `_count`
      // sub-select filtered to LIVE sections. Those describe different trees:
      // a learner who finished their pinned version read <100 once one of its
      // sections was archived, disagreeing with the completion gate (which
      // derives both halves from the manifest). The engine derives both from
      // one view, so that cannot happen here.
      const learnerPercentages = await computeLearnerPercentages(
        this.prisma,
        assignedCourses.map((uc) => ({
          userId,
          courseId: uc.courseId,
          enrolledVersionId: uc.enrolledVersionId ?? null,
        })),
      );

      const coursesWithDetails = assignedCourses.map((userCourse) => {
        // enrolledVersionId is no longer read here — the percentage engine
        // resolves the learner's curriculum from the pin passed in above.
        const { course, isActive, isPaid } = userCourse as any;

        // Forms that were part of the course for this enrolment: what the
        // learner sees, and what advisor review covers. Of those, only the
        // ones required of them gate content — the same set
        // canAccessCourseContent counts.
        const attachedForms = (course.courseForms || []).filter((form) =>
          courseFormAttachedForEnrollment(form, userCourse.createdAt),
        );
        const isFormRequired = (form: (typeof attachedForms)[number]) =>
          form.isRequired &&
          courseFormAppliesToEnrollment(form, userCourse.createdAt);
        // The learner's own forms, whoever is asking (see listedPolicies).
        const listedForms = attachedForms;

        const formStatus = {
          totalForms: listedForms.length,
          completedForms: listedForms.filter((form) =>
            form.userFormCompletions?.some((uc) => uc.isComplete),
          ).length,
          forms:
            listedForms.map((form) => ({
              courseFormId: form.id,
              formId: form.formId,
              formName: form.formName,
              isRequired: isFormRequired(form),
              isComplete:
                form.userFormCompletions?.some((uc) => uc.isComplete) || false,
              metadata: form.userFormCompletions?.[0]?.metadata ?? null,
            })) || [],
        };

        // Policy completion status - only required policies matter for access
        const requiredPolicies = (course.Policy || []).filter((policy) =>
          policyAppliesToEnrollment(policy, userCourse.createdAt),
        );

        // Item-level completion (all required items across all policies must be
        // completed). An item added after this learner enrolled is not
        // required of them.
        const itemApplies = (item: {
          isRequired: boolean;
          requiredSince: Date;
          detachedWindows: unknown;
        }) =>
          item.isRequired &&
          policyItemAppliesToEnrollment(item, userCourse.createdAt);
        const allRequiredItems = requiredPolicies.flatMap(
          (policy) => policy.items?.filter(itemApplies) || [],
        );

        const allRequiredItemsCompleted = allRequiredItems.every(
          (item) => item.completions?.some((uc) => uc.isComplete),
        );

        // Shared rule: isPolicyComplete. Items here are the required ones.
        const policyComplete = (policy: (typeof requiredPolicies)[number]) =>
          isPolicyComplete(
            Boolean(policy.completions?.some((uc) => uc.isComplete)),
            (policy.items ?? []).map((item) => ({
              applies: itemApplies(item),
              isComplete: Boolean(
                item.completions?.some((uc) => uc.isComplete),
              ),
            })),
          );

        // The learner's own requirements, whoever is asking: an admin viewing
        // a learner's report sees what that learner has to do, not every
        // policy on the course.
        const listedPolicies = requiredPolicies;
        const policyStatus = {
          totalPolicies: listedPolicies.length,
          completedPolicies: listedPolicies.filter(policyComplete).length,
          policies:
            listedPolicies.map((policy) => ({
              policyId: policy.id,
              title: policy.title,
              description: policy.description,
              isComplete: policyComplete(policy),
              items:
                policy.items?.map((item) => ({
                  itemId: item.id,
                  title: item.title,
                  description: item.description,
                  link: item.link,
                  isRequired: itemApplies(item),
                  isComplete:
                    item.completions?.some((uc) => uc.isComplete) || false,
                })) || [],
            })) || [],
        };

        const learnerProgress = learnerPercentages.get(
          percentageKey(userId, course.id),
        );
        // Fall back to the live tree only if the engine somehow has no entry
        // for this pair (it pre-seeds every pair, so this is belt-and-braces).
        const sectionsCount =
          learnerProgress?.denominator ??
          (course.modules
            ?.flatMap((module) => module.chapters)
            ?.reduce((acc, chapter) => acc + chapter._count.sections, 0) ||
            0);

        const userCourseProgressCount =
          learnerProgress?.numerator ?? course._count?.UserCourseProgress ?? 0;

        const latestLastSeenSection = course.LastSeenSection?.[0];

        const formsCompleted = attachedForms
          .filter(isFormRequired)
          .every((form) =>
            form.userFormCompletions?.some((uc) => uc.isComplete),
          );

        // Updated access control logic
        const canAccessPolicies = formsCompleted;
        const registrationGate = evaluateRegistrationAccess(
          attachedForms.map((form) => ({
            formId: form.formId,
            metadata: form.userFormCompletions?.[0]?.metadata ?? null,
          })),
        );
        const canAccessContent =
          formsCompleted &&
          allRequiredItemsCompleted &&
          !registrationGate.blocked;

        // Post-completion access window: once completed, access lasts
        // validityDays (default 365) from courseCompletedAt. Computed live;
        // mirrors the canAccessCourseContent gate so list CTAs can show an
        // "expired" state without a per-course gate fetch. Learners only.
        const completedAt = completedAtByCourse.get(course.id);
        const issuedCertificate = certificateByCourse.get(course.id);
        const isFrozen = !!completedAt;

        // Invariant, not a fix: with numerator and denominator drawn from one
        // curriculum view a certified learner cannot compute below 100. If
        // this fires, scoping has drifted somewhere and the freeze is masking
        // it — which is exactly what the old `isFrozen ? 100` clamp did
        // silently. Warn rather than clamp-and-forget.
        if (
          completedAt &&
          learnerProgress &&
          learnerProgress.percentage < 100 &&
          learnerProgress.denominator > 0
        ) {
          CourseService.completionLogger.warn(
            `Percentage invariant: certified learner ${userId} on course ${course.id} computed ` +
              `${learnerProgress.numerator}/${learnerProgress.denominator} ` +
              `(source=${learnerProgress.denominatorSource}); frozen to 100 for display.`,
          );
        }
        let expired = false;
        let expiresAt: Date | null = null;
        if (completedAt) {
          expiresAt = courseAccessExpiresAt(
            completedAt,
            issuedCertificate?.validityDaysAtCompletion,
            course.validityDays,
          );
          expired = role === 'user' && new Date() > expiresAt;
        }

        return {
          ...course,
          isActive,
          isPaid,
          expired,
          expiresAt,
          isCompleted: isFrozen,
          completedAt: completedAt ?? null,
          certificateId: issuedCertificate?.certificateId ?? null,
          certificateUrl: issuedCertificate?.certificateUrl ?? null,
          certificateIssuedAt: issuedCertificate?.certificateIssuedAt ?? null,
          certificateSource: issuedCertificate?.certificateSource ?? null,
          // Required only of learners who completed after feedback became
          // required (or have not completed yet).
          feedbackForm: course.feedbackForm
            ? {
                isRequired:
                  course.feedbackForm.isRequired &&
                  feedbackAppliesToCompletion(
                    course.feedbackForm.requiredSince,
                    completedAt,
                  ),
                isCompleted: feedbackSubmittedIds.has(course.id),
              }
            : null,
          percentage: learnerProgress
            ? learnerProgress.percentage
            : isFrozen
              ? 100
              : sectionsCount > 0
                ? (userCourseProgressCount * 100) / sectionsCount
                : 0,
          // Raw counts stay truthful for a frozen completer EXCEPT that the
          // numerator is clamped to the denominator: the FE divides these two
          // itself (CourseContent.tsx) and its `done >= sections` gate is
          // unclamped, so letting them disagree would unlock content early.
          _count: {
            totalSections: sectionsCount,
            userCourseProgress: isFrozen
              ? sectionsCount
              : Math.min(userCourseProgressCount, sectionsCount),
          },
          formStatus,
          policyStatus,
          policyItemStatus: {
            totalItems: allRequiredItems.length,
            completedItems: allRequiredItems.filter(
              (item) => item.completions?.some((uc) => uc.isComplete),
            ).length,
          },
          canAccessPolicies,
          canAccessContent,
          ...(registrationGate.blocked &&
          formsCompleted &&
          allRequiredItemsCompleted
            ? {
                reason: registrationGate.reason,
                registrationStatus: registrationGate.registrationStatus,
                registrationComments: registrationGate.comments,
                message: registrationGate.message,
              }
            : registrationGate.registrationStatus
              ? {
                  registrationStatus: registrationGate.registrationStatus,
                  registrationComments: registrationGate.comments,
                }
              : {}),
          ...(registrationGate.changesRequestedAt
            ? {
                registrationChangesRequestedAt:
                  registrationGate.changesRequestedAt,
              }
            : {}),
          latestLastSeenSection: latestLastSeenSection
            ? {
                id: latestLastSeenSection.id,
                userId: latestLastSeenSection.userId,
                chapterId: latestLastSeenSection.chapterId,
                moduleId: latestLastSeenSection.moduleId,
                sectionId: latestLastSeenSection.sectionId,
                createdAt: latestLastSeenSection.createdAt,
                updatedAt: latestLastSeenSection.updatedAt,
                title: latestLastSeenSection.section.title,
              }
            : null,
        };
      });

      return {
        message: 'Successfully retrieved assigned courses with status',
        statusCode: 200,
        data: coursesWithDetails,
      };
    } catch (error) {
      console.error(error);
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
      );
    }
  }

  async getAllAssignedCoursesPublic(userId: string): Promise<any> {
    try {
      // Fetch assigned courses from UserCourse table
      const assignedCourses = await this.prisma.userCourse.findMany({
        where: { userId },
        include: {
          course: {
            select: {
              id: true,
              title: true,
              price: true,
              category: { select: courseCategorySelect },
            },
          },
        },
        // select: {
        //   course: {
        //     select: {
        //       id: true,
        //       title: true,
        //       price: true,
        //       // isActive: true,
        //     },
        //   },
        // },
      });
      // Check if no courses are assigned
      // if (!assignedCourses.length) {
      //   throw new HttpException(
      //     {
      //       status: HttpStatus.NOT_FOUND,
      //       error: 'No courses assigned to this user',
      //     },
      //     HttpStatus.NOT_FOUND,
      //   );
      // }

      // Map courses to extract only public fields
      // const courses = assignedCourses.map((userCourse) => userCourse.course);

      return {
        message: 'Successfully retrieved assigned courses',
        statusCode: 200,
        data: assignedCourses,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
      );
    }
  }

  async updateUserChapterProgress(
    userId: string,
    body: any,
    userEmail?: string | null,
  ): Promise<ResponseDto> {
    try {
      const progressKey = {
        userId,
        courseId: body.courseId,
        chapterId: body.chapterId,
        sectionId: body.sectionId,
      };

      // Idempotent re-hit: the learner already has this section. Skip the
      // progression gate, SCORM checks, and completion re-evaluation — they
      // all ran when the row was created. This is the common case when the FE
      // re-posts on navigation / resume.
      const existing = await this.prisma.userCourseProgress.findUnique({
        where: { userId_courseId_chapterId_sectionId: progressKey },
      });
      if (existing) {
        return {
          message: 'User course progress updated successfully',
          statusCode: 200,
          data: { userCourseProgress: existing },
        };
      }

      const [chapter, course, section] = await Promise.all([
        this.prisma.chapter.findUnique({
          where: { id: body.chapterId },
          select: {
            moduleId: true,
            module: { select: { courseId: true } },
          },
        }),
        this.prisma.course.findUnique({
          where: { id: body.courseId },
          select: { id: true, deliveryMode: true },
        }),
        body.sectionId
          ? this.prisma.section.findUnique({
              where: { id: body.sectionId },
              select: { type: true },
            })
          : Promise.resolve(null),
      ]);

      if (!course) {
        throw new Error('Course not found');
      }
      if (course.deliveryMode === CourseDeliveryMode.IMPORTED_SCORM) {
        throw new ForbiddenException(
          'Imported SCORM courses cannot be completed via native section progress. Finish the package in the SCORM player.',
        );
      }
      if (!chapter) {
        throw new ForbiddenException('Chapter not found');
      }
      if (chapter.module.courseId !== body.courseId) {
        throw new Error('Chapter does not belong to the specified course');
      }
      if (section?.type === PrismaSectionType.SCORM) {
        throw new ForbiddenException(
          'SCORM sections cannot be marked complete via native section progress.',
        );
      }

      await assertChapterAccessible(
        this.prisma,
        this.config,
        userId,
        body.chapterId,
        userEmail,
        { courseId: body.courseId },
      );

      let userCourseProgress;
      try {
        userCourseProgress = await this.prisma.userCourseProgress.create({
          data: {
            userId,
            courseId: body.courseId,
            chapterId: body.chapterId,
            sectionId: body.sectionId,
            moduleId: body.moduleId ?? chapter.moduleId,
          },
        });
      } catch (error) {
        // Two overlapping first-completes: the unique constraint is the
        // source of truth. Return the winner's row and skip side effects —
        // the winner already queued them.
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          userCourseProgress =
            await this.prisma.userCourseProgress.findUnique({
              where: { userId_courseId_chapterId_sectionId: progressKey },
            });
          return {
            message: 'User course progress updated successfully',
            statusCode: 200,
            data: { userCourseProgress },
          };
        }
        throw error;
      }

      // Completion bookkeeping is independent of chapter/module stamps.
      await Promise.all([
        this.courseCompletion.checkContentCompletion(userId, body.courseId),
        recordChapterAndModuleCompletionIfNeeded(
          this.prisma,
          userId,
          body.chapterId,
          { courseId: body.courseId },
        ),
      ]);

      return {
        message: 'User course progress updated successfully',
        statusCode: 200,
        data: {
          userCourseProgress,
        },
      };
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  async getUserChapterProgress(
    userId: string,
    courseId: string,
    chapterId: string,
  ): Promise<ResponseDto> {
    try {
      const [userCourseProgress, completion, curriculum] = await Promise.all([
        this.prisma.userCourseProgress.findMany({
          where: {
            userId,
            courseId,
            chapterId,
          },
        }),
        this.prisma.courseCompletion.findUnique({
          where: { userId_courseId: { userId, courseId } },
          select: { courseCompletedAt: true },
        }),
        this.courseVersionService.resolveCurriculumTree(userId, courseId),
      ]);

      const newSinceCompletion =
        await this.courseVersionService.summarizeNewSincePinnedVersion(
          userId,
          courseId,
        );

      if (curriculum.mode === 'versioned') {
        const found = this.courseVersionService.findVersionChapterBySourceId(
          curriculum.tree,
          chapterId,
        );
        if (!found) {
          throw new HttpException(
            { status: HttpStatus.NOT_FOUND, error: 'Chapter not found' },
            HttpStatus.NOT_FOUND,
          );
        }

        const versionSectionIds = found.chapter.sections.map((s) => s.id);
        const totalSections = versionSectionIds.length;
        const progressSectionIds = new Set(
          userCourseProgress.map((p) => p.sectionId),
        );
        const completedSections = Math.min(
          versionSectionIds.filter((id) => progressSectionIds.has(id)).length,
          totalSections,
        );

        const isFrozen = !!completion?.courseCompletedAt;
        let percentage = 0;
        if (isFrozen) {
          percentage = 100;
        } else if (totalSections > 0) {
          percentage = (completedSections * 100) / totalSections;
        }

        return {
          message: 'User course progress updated successfully',
          statusCode: 200,
          data: {
            userCourseProgress: percentage,
            courseProgressData: userCourseProgress,
            totalSections,
            completedSections: isFrozen ? totalSections : completedSections,
            isCompleted: isFrozen,
            completedAt: completion?.courseCompletedAt ?? null,
            enrolledVersionNumber: curriculum.versionNumber,
            ...(newSinceCompletion ? { newSinceCompletion } : {}),
          },
        };
      }

      const chapter = await this.prisma.chapter.findUnique({
        where: { id: chapterId },
        include: {
          // isActive:true belongs here alongside isArchived:false — every
          // other live path (countCompletionDenominator, getAllUserModules,
          // the percentage engine) treats an inactive section as outside the
          // curriculum, and omitting it made this endpoint's denominator
          // larger than the completion gate's for the same chapter.
          sections: {
            where: { isArchived: false, isActive: true },
            select: { id: true },
          },
          module: { select: { courseId: true } },
        },
      });

      if (!chapter) {
        throw new HttpException(
          { status: HttpStatus.NOT_FOUND, error: 'Chapter not found' },
          HttpStatus.NOT_FOUND,
        );
      }
      if (chapter.module?.courseId !== courseId) {
        throw new HttpException(
          {
            status: HttpStatus.BAD_REQUEST,
            error: 'Chapter does not belong to the specified course',
          },
          HttpStatus.BAD_REQUEST,
        );
      }

      const isFrozen = !!completion?.courseCompletedAt;
      const liveSectionIds = chapter.sections.map((s) => s.id);
      const totalSections = liveSectionIds.length;
      // Intersect rather than count-and-clamp. UserCourseProgress rows outlive
      // the sections they reference (they only cascade on hard delete), so a
      // raw count includes progress on sections that are no longer part of the
      // chapter. Clamping hid that as "exactly 100%"; intersecting reports the
      // learner's true position against the live chapter, matching the
      // versioned branch above and countCompletionDenominator.
      const progressedSectionIds = new Set(
        userCourseProgress.map((p) => p.sectionId),
      );
      const completedSections = liveSectionIds.filter((sid) =>
        progressedSectionIds.has(sid),
      ).length;

      let percentage = 0;
      if (isFrozen) {
        percentage = 100;
      } else if (totalSections > 0) {
        percentage = (completedSections * 100) / totalSections;
      }

      return {
        message: 'User course progress updated successfully',
        statusCode: 200,
        data: {
          userCourseProgress: percentage,
          courseProgressData: userCourseProgress,
          totalSections,
          completedSections: isFrozen ? totalSections : completedSections,
          isCompleted: isFrozen,
          completedAt: completion?.courseCompletedAt ?? null,
          ...(newSinceCompletion ? { newSinceCompletion } : {}),
        },
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  async getLastSeenSection(
    userId: string,
    chapterId: string,
  ): Promise<ResponseDto> {
    try {
      const getLastSeenSection = await this.prisma.lastSeenSection.findUnique({
        where: {
          userId_chapterId: { userId, chapterId },
        },
      });

      return {
        message: 'success',
        statusCode: 200,
        data: getLastSeenSection,
      };
    } catch (error) {
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  async updateLastSeenSection(
    userId: string,
    chapterId: string,
    sectionId: string,
    moduleId: string,
    courseId: string,
    userEmail?: string | null,
  ): Promise<ResponseDto> {
    try {
      await assertChapterAccessible(
        this.prisma,
        this.config,
        userId,
        chapterId,
        userEmail,
      );

      await this.prisma.lastSeenSection.upsert({
        where: {
          userId_chapterId: { userId, chapterId },
        },
        update: {
          sectionId,
        },
        create: {
          userId,
          chapterId,
          sectionId,
          moduleId,
          courseId,
        },
      });

      return {
        message: 'success',
        statusCode: 200,
        data: {},
      };
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Something went wrong',
        },
        HttpStatus.FORBIDDEN,
        {
          cause: error,
        },
      );
    }
  }

  // Student: submit course completion feedback (delegates to FeedbackService)
  async submitCourseFeedback(
    studentId: string,
    courseId: string,
    body: { formVersion?: string; formData: unknown },
  ): Promise<ResponseDto> {
    return this.feedbackService.submitCourseFeedback(studentId, courseId, body);
  }

  async getCourseFeedbackStatus(
    studentId: string,
    courseId: string,
  ): Promise<ResponseDto> {
    return this.feedbackService.getCourseFeedbackStatus(studentId, courseId);
  }

  async getCourseFeedbackSubmissions(
    courseId: string,
    adminId: string,
  ): Promise<ResponseDto> {
    return this.feedbackService.getCourseFeedbackSubmissions(courseId, adminId);
  }

  /**
   * Testing/admin: clear all learner progress for a course (sections, quizzes,
   * forms, policies, feedback, assessments). Does not unassign the course.
   */
  async resetUserCourseProgress(
    adminId: string,
    userId: string,
    courseId: string,
  ): Promise<ResponseDto> {
    try {
      const admin = await this.prisma.user.findUnique({
        where: { id: adminId },
        select: { role: true },
      });
      if (!admin || admin.role !== 'admin') {
        throw new ForbiddenException('Only admins can reset course progress');
      }

      const [user, course] = await Promise.all([
        this.prisma.user.findUnique({
          where: { id: userId },
          select: { id: true, deletedAt: true },
        }),
        this.prisma.course.findUnique({
          where: { id: courseId },
          select: { id: true, deliveryMode: true },
        }),
      ]);
      if (!user || user.deletedAt) {
        throw new BadRequestException('User not found');
      }
      if (!course) {
        throw new BadRequestException('Course not found');
      }
      if (course.deliveryMode === CourseDeliveryMode.IMPORTED_SCORM) {
        throw new HttpException(
          {
            status: HttpStatus.CONFLICT,
            error:
              'Cannot reset progress on an imported SCORM course in v1. Cloud registrations are only removed by GDPR purge.',
          },
          HttpStatus.CONFLICT,
        );
      }

      // Uses the shared wipeUserCourseState helper so this admin reset and the
      // unassign force-wipe path can't drift. Passes deleteSectionTimeSpent
      // false to preserve totalSeconds — resetting progress isn't the same as
      // erasing the enrollment.
      //
      // Timeout bump for the same reason unAssignCourse sets one: the wipe
      // does 2 findMany + 13 sequential mutations; 5s default is not enough
      // on Neon during cold starts.
      const wiped = await this.prisma.$transaction(
        (tx) =>
          this.wipeUserCourseState(tx, userId, courseId, {
            deleteSectionTimeSpent: false,
            // Reset still refuses IMPORTED_SCORM above, so there is never a
            // registration here to delete. Kept explicit rather than relying
            // on that: this path does no Cloud teardown, so wiping the rows
            // would strand the learner — their local row would be gone while
            // the Cloud registration lived on, and the next launch would mint
            // a second one against the same package.
            deleteScormRegistrations: false,
          }),
        { timeout: 15000, maxWait: 5000 },
      );

      // Preserve the historical response shape callers may depend on. The
      // 'sectionAttemptsReset' field mirrors the counter-reset semantics for
      // SectionTimeSpent that resetUserCourseProgress uses.
      const deleted = {
        sectionProgress: wiped.sectionProgress,
        lastSeen: wiped.lastSeen,
        quizProgress: wiped.quizProgress,
        quizAnswers: wiped.quizAnswers,
        formCompletions: wiped.formCompletions,
        policyCompletions: wiped.policyCompletions,
        policyItemCompletions: wiped.policyItemCompletions,
        feedbackSubmissions: wiped.feedbackSubmissions,
        courseCompletions: wiped.courseCompletions,
        chapterCompletions: wiped.chapterCompletions,
        moduleCompletions: wiped.moduleCompletions,
        sectionAttemptsReset: wiped.sectionTimeSpent,
        assessmentAttempts: wiped.assessmentAttempts,
      };

      // Deletes a learner's records, so it must be attributable.
      await this.courseVersionService.writeAudit({
        adminId,
        action: 'RESET_USER_COURSE_PROGRESS',
        targetType: 'UserCourse',
        targetId: `${userId}:${courseId}`,
        courseId,
        userId,
        metadata: { deleted },
      });

      return {
        message: 'User course progress reset successfully',
        statusCode: 200,
        data: { userId, courseId, deleted },
      };
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw new HttpException(
        {
          status: HttpStatus.FORBIDDEN,
          error: error?.message || 'Failed to reset course progress',
        },
        HttpStatus.FORBIDDEN,
      );
    }
  }
}
