"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
var CourseService_1;
Object.defineProperty(exports, "__esModule", { value: true });
exports.CourseService = void 0;
const common_1 = require("@nestjs/common");
const client_1 = require("@prisma/client");
const dto_1 = require("../dto");
const config_1 = require("@nestjs/config");
const prisma_service_1 = require("../prisma/prisma.service");
const course_category_service_1 = require("./course-category.service");
const chapter_progression_1 = require("../utils/chapter-progression");
const scorm_cloud_client_1 = require("../scorm-cloud/scorm-cloud.client");
const error_message_1 = require("../utils/error-message");
const scorm_publish_gate_1 = require("../utils/scorm-publish-gate");
const assert_enrollment_usable_1 = require("../utils/assert-enrollment-usable");
const policy_completion_1 = require("../utils/policy-completion");
const assert_imported_course_tree_locked_1 = require("../utils/assert-imported-course-tree-locked");
const course_report_1 = require("../utils/course-report");
const reject_inline_base64_1 = require("../utils/reject-inline-base64");
const flashcards_section_1 = require("../utils/flashcards-section");
const section_feedback_1 = require("./section-feedback");
const promote_form_photo_to_user_1 = require("../utils/promote-form-photo-to-user");
const promote_form_address_to_user_1 = require("../utils/promote-form-address-to-user");
const course_form_applicability_1 = require("../utils/course-form-applicability");
const course_access_expiry_1 = require("../utils/course-access-expiry");
const feedback_applicability_1 = require("../utils/feedback-applicability");
const course_policy_signature_1 = require("../utils/course-policy-signature");
const advisor_review_metadata_1 = require("../utils/advisor-review-metadata");
const mail_service_1 = require("../mail/mail.service");
const mail_layout_1 = require("../mail/templates/mail-layout");
const feedback_service_1 = require("../feedback/feedback.service");
const course_version_service_1 = require("../course-version/course-version.service");
const course_version_manifest_1 = require("../course-version/course-version.manifest");
const chapter_quiz_1 = require("../quiz/chapter-quiz");
const course_completion_service_1 = require("../course-completion/course-completion.service");
const notification_service_1 = require("../notifications/notification.service");
const learner_percentage_1 = require("../course-version/learner-percentage");
function registrationReviewResult(row) {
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
function assertSubmissionUnchanged(row, seen) {
    if (seen === undefined) {
        return;
    }
    const stored = row.completedAt?.getTime() ?? null;
    const looked = seen === null ? null : new Date(seen).getTime();
    if (stored !== looked) {
        throw new common_1.ConflictException({
            detail: 'The learner has changed this registration since you opened it. Reload the page to review the latest submission.',
        });
    }
}
function parseIsoDate(value) {
    if (!value) {
        return null;
    }
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}
let CourseService = CourseService_1 = class CourseService {
    constructor(prisma, config, mail, feedbackService, courseVersionService, courseCompletion, notifications, scormCloud) {
        this.prisma = prisma;
        this.config = config;
        this.mail = mail;
        this.feedbackService = feedbackService;
        this.courseVersionService = courseVersionService;
        this.courseCompletion = courseCompletion;
        this.notifications = notifications;
        this.scormCloud = scormCloud;
    }
    async isCourseFrozen(userId, courseId) {
        const completion = await this.prisma.courseCompletion.findUnique({
            where: { userId_courseId: { userId, courseId } },
            select: { courseCompletedAt: true },
        });
        return !!completion?.courseCompletedAt;
    }
    shuffleArray(arr) {
        const a = [...arr];
        for (let i = a.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [a[i], a[j]] = [a[j], a[i]];
        }
        return a;
    }
    async autoPublishAfterStructureChange(courseId, adminId, changeNotes) {
        try {
            const published = await this.courseVersionService.autoPublishAfterStructuralChange(courseId, adminId, changeNotes);
            if (published) {
                CourseService_1.completionLogger.log(`Auto-published v${published.versionNumber} for course ${courseId}`);
            }
            return published;
        }
        catch (error) {
            CourseService_1.completionLogger.error(`Auto-publish failed for course ${courseId}: ${error?.message ?? error}`);
            return null;
        }
    }
    async resolveCourseIdFromModuleId(moduleId) {
        const mod = await this.prisma.module.findUnique({
            where: { id: moduleId },
            select: { courseId: true },
        });
        if (!mod) {
            throw new Error('Module not found');
        }
        return mod.courseId;
    }
    async resolveCourseIdFromChapterId(chapterId) {
        const chapter = await this.prisma.chapter.findUnique({
            where: { id: chapterId },
            include: { module: { select: { courseId: true } } },
        });
        if (!chapter) {
            throw new Error('Chapter not found');
        }
        return chapter.module.courseId;
    }
    async probeUserCourseResidualState(userId, courseId) {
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
        const [progressRows, chapterCompletions, moduleCompletions, courseCompletion, timeSpentRows, lastSeenRows, quizProgressRows, quizAnswerRows, formCompletionRows, policyCompletionRows, policyItemCompletionRows, feedbackSubmissionRows, assessmentAttemptRows, scormRegistrationRows,] = await Promise.all([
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
        const hasAny = progressRows > 0 ||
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
    async wipeUserCourseState(tx, userId, courseId, options) {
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
        const quizProgress = chapterIds.length > 0
            ? await tx.quizProgress.deleteMany({
                where: { userId, chapterId: { in: chapterIds } },
            })
            : { count: 0 };
        const quizAnswers = chapterIds.length > 0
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
        }
        else {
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
        const assessmentAttempts = assessmentIds.length > 0
            ? await tx.assessmentAttempt.deleteMany({
                where: { userId, assessmentId: { in: assessmentIds } },
            })
            : { count: 0 };
        let scormCloudRegistrationIds = [];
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
    buildArchiveMessage(entity, stillServedTo, versions) {
        return this.courseVersionService.buildArchiveMessage(entity, stillServedTo, versions);
    }
    async writeArchiveAudit(params) {
        if (!params.adminId)
            return;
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
    assertValidOrderingItems(items, correctOrder) {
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
    async prepareSectionFeedback(raw, shape, chapterId, selfId) {
        if (raw === undefined)
            return undefined;
        if (raw !== null && !section_feedback_1.FEEDBACK_SECTION_TYPES.has(String(shape.type))) {
            return client_1.Prisma.DbNull;
        }
        const normalized = (0, section_feedback_1.normalizeSectionFeedback)(raw, (0, section_feedback_1.sectionFeedbackKeys)(shape));
        if (normalized === undefined || normalized === client_1.Prisma.DbNull) {
            return normalized;
        }
        const feedback = normalized;
        const ids = (0, section_feedback_1.sectionReviewIds)(feedback);
        if (selfId && ids.includes(selfId)) {
            throw new common_1.BadRequestException('An activity cannot send learners back to itself. Pick the lesson that teaches it.');
        }
        if (ids.length === 0)
            return feedback;
        const courseId = await this.resolveCourseIdFromChapterId(chapterId);
        const rows = await this.prisma.section.findMany({
            where: { id: { in: ids } },
            select: {
                id: true,
                chapter: { select: { module: { select: { courseId: true } } } },
            },
        });
        const found = new Set(rows
            .filter((row) => row.chapter?.module?.courseId === courseId)
            .map((row) => row.id));
        if (ids.every((id) => found.has(id))) {
            return feedback;
        }
        const kept = (0, section_feedback_1.filterSectionReviews)(feedback, (id) => found.has(id));
        return Object.keys(kept).length
            ? kept
            : client_1.Prisma.DbNull;
    }
    async attachSectionFeedbackForLearner(sections, courseId, pinnedTree) {
        const linksOf = new Map();
        for (const section of sections) {
            const feedback = section_feedback_1.FEEDBACK_SECTION_TYPES.has(String(section.type))
                ? (0, section_feedback_1.readSectionFeedback)(section.feedback)
                : {};
            const hasFeedback = Object.keys(feedback).length > 0;
            section.feedback = hasFeedback ? feedback : null;
            const links = [
                ...new Set([
                    ...(hasFeedback ? (0, section_feedback_1.sectionReviewIds)(feedback) : []),
                    ...(0, section_feedback_1.safeEmbeddedMcqReviewIds)(section.description),
                ]),
            ].filter((id) => id !== section.id);
            if (hasFeedback || links.length > 0)
                linksOf.set(section, links);
        }
        const ids = [...new Set([...linksOf.values()].flat())];
        const lessons = new Map();
        if (ids.length > 0 && pinnedTree) {
            const wanted = new Set(ids);
            for (const mod of pinnedTree.modules) {
                for (const ch of mod.chapters) {
                    for (const sec of ch.sections) {
                        if (!wanted.has(sec.id))
                            continue;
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
        }
        else if (ids.length > 0) {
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
            const map = {};
            for (const id of links) {
                const lesson = lessons.get(id);
                if (lesson)
                    map[id] = lesson;
            }
            section.reviewLessons = map;
        }
    }
    sanitizeLessonSectionForStudent(section) {
        if (section.type === dto_1.SectionType.ORDERING) {
            section.config = null;
        }
        else if (section.type === dto_1.SectionType.MATCHING) {
            const cfg = section.config;
            if (cfg?.pairs?.length) {
                const categories = this.shuffleArray(cfg.pairs.map((p) => ({ id: p.id, text: p.right })));
                section.config = {
                    pairs: cfg.pairs.map((p) => ({ id: p.id, left: p.left })),
                    categories,
                };
            }
        }
    }
    async markFormComplete(userId, userRole, courseId, formId, metadata, courseFormId, seenChangesRequestedAt) {
        const courseForm = (await this.prisma.courseForm.findUnique({
            where: { id: courseFormId },
        })) ??
            (await this.prisma.courseForm.findUnique({
                where: { courseId_formId: { courseId, formId } },
            }));
        if (!courseForm) {
            throw new common_1.BadRequestException({
                detail: 'Invalid courseFormId: that course form assignment was not found',
            });
        }
        if (courseForm.courseId !== courseId || courseForm.formId !== formId) {
            throw new common_1.BadRequestException({
                detail: 'courseFormId does not match the given courseId and formId',
            });
        }
        const enrollment = await (0, assert_enrollment_usable_1.assertEnrollmentUsable)(this.prisma, userId, courseId, userRole);
        if (userRole === client_1.Role.user &&
            (courseForm.detachedAt ||
                !(0, course_form_applicability_1.courseFormAttachedForEnrollment)(courseForm, enrollment.createdAt))) {
            throw new common_1.BadRequestException({
                detail: 'This form is not part of your enrolment on this course',
            });
        }
        const alreadyCompleted = (row) => ({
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
        if (formId === 'registration-form' && !(0, advisor_review_metadata_1.isV2BookingMetadata)(metadata)) {
            throw new common_1.BadRequestException({
                detail: 'This registration form is out of date. Reload the page and submit the current form.',
            });
        }
        const completedAt = new Date();
        let storedMetadata = metadata ?? {};
        const changesRequest = formId === 'registration-form' && existing
            ? (0, advisor_review_metadata_1.getChangesRequest)(existing.metadata)
            : null;
        if (changesRequest &&
            seenChangesRequestedAt !== undefined &&
            seenChangesRequestedAt !== changesRequest.requestedAt) {
            throw new common_1.ConflictException({
                detail: 'Your learning advisor updated their request while you were editing this form. Reload the page to see what they asked for now, then submit again.',
            });
        }
        if (formId === 'registration-form') {
            storedMetadata = (0, advisor_review_metadata_1.learnerPartOfMetadata)(metadata);
            if (existing) {
                const history = changesRequest
                    ? (0, advisor_review_metadata_1.appendReviewHistory)(existing.metadata, {
                        action: 'RESUBMITTED',
                        at: completedAt.toISOString(),
                        round: (0, advisor_review_metadata_1.getResubmissionRound)(existing.metadata) + 1,
                        replaced: {
                            completedAt: changesRequest.previousCompletedAt,
                            metadata: (0, advisor_review_metadata_1.learnerPartOfMetadata)(existing.metadata),
                        },
                    })
                    : (0, advisor_review_metadata_1.getReviewHistory)(existing.metadata);
                if (history.length > 0) {
                    storedMetadata.reviewHistory = history;
                }
            }
        }
        const data = {
            isComplete: true,
            completedAt,
            metadata: storedMetadata,
            courseFormId: courseForm.id,
        };
        let completion;
        if (existing) {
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
                    throw new common_1.ConflictException({
                        detail: 'Your learning advisor updated this registration while you were editing it. Reload the page to see their latest comments, then submit again.',
                    });
                }
                return alreadyCompleted(current ?? existing);
            }
            completion = current ?? existing;
        }
        else {
            try {
                completion = await this.prisma.userFormCompletion.create({
                    data: { userId, courseId, formId, ...data },
                });
            }
            catch (error) {
                if (!(error instanceof client_1.Prisma.PrismaClientKnownRequestError) ||
                    error.code !== 'P2002') {
                    throw error;
                }
                const winner = await this.prisma.userFormCompletion.findUnique({
                    where: {
                        userId_courseId_formId: { userId, courseId, formId },
                    },
                });
                if (!winner)
                    throw error;
                return alreadyCompleted(winner);
            }
        }
        try {
            await (0, promote_form_photo_to_user_1.promoteFormPhotoToUserIfMissing)(this.prisma, userId, metadata);
        }
        catch (photoErr) {
            const msg = photoErr instanceof Error ? photoErr.message : String(photoErr);
            CourseService_1.completionLogger.warn(`Form photo promotion failed for user ${userId}: ${msg}`);
        }
        if (changesRequest && existing) {
            try {
                await (0, promote_form_photo_to_user_1.replacePromotedFormPhoto)(this.prisma, userId, existing.metadata, storedMetadata);
            }
            catch (photoErr) {
                const msg = photoErr instanceof Error ? photoErr.message : String(photoErr);
                CourseService_1.completionLogger.warn(`Resubmitted form photo replacement failed for user ${userId}: ${msg}`);
            }
        }
        try {
            await (0, promote_form_address_to_user_1.promoteFormAddressToUserIfMissing)(this.prisma, userId, metadata);
        }
        catch (addressErr) {
            const msg = addressErr instanceof Error ? addressErr.message : String(addressErr);
            CourseService_1.completionLogger.warn(`Form address promotion failed for user ${userId}: ${msg}`);
        }
        try {
            await this.notifyRegistrationSubmittedIfV2({
                learnerUserId: userId,
                courseId,
                formId,
                courseFormId: courseForm.id,
                metadata,
                resubmissionRound: (0, advisor_review_metadata_1.getResubmissionRound)(storedMetadata),
            });
        }
        catch (notifyErr) {
            const msg = notifyErr instanceof Error ? notifyErr.message : String(notifyErr);
            CourseService_1.completionLogger.warn(`Registration submit notify failed for user ${userId}: ${msg}`);
        }
        return completion;
    }
    async updateFormMetadata(adminId, adminRole, learnerUserId, courseId, formId, courseFormId, metaData, submissionCompletedAt) {
        if (adminRole !== client_1.Role.admin) {
            throw new common_1.ForbiddenException({
                detail: 'Only admins can review registration forms',
            });
        }
        if (formId !== 'registration-form') {
            throw new common_1.BadRequestException({
                detail: 'Advisor review is only supported for registration-form',
            });
        }
        (0, advisor_review_metadata_1.assertValidAdvisorReviewMetadata)(metaData);
        const existing = await this.findRegistrationSubmission(learnerUserId, courseId, formId, courseFormId);
        if (!(0, advisor_review_metadata_1.isV2BookingMetadata)(existing.metadata)) {
            throw new common_1.BadRequestException({
                detail: 'Advisor review is only allowed for v2 registration forms (GWTC/IQA-R0014 · 15/08/2026)',
            });
        }
        assertSubmissionUnchanged(existing, submissionCompletedAt);
        const now = new Date();
        const changesRequest = (0, advisor_review_metadata_1.getChangesRequest)(existing.metadata);
        if (changesRequest &&
            (0, advisor_review_metadata_1.getAdvisorRegistrationStatus)(metaData) === 'Pending') {
            throw new common_1.BadRequestException({
                detail: 'This registration is with the learner to update. Approve or reject it, or update your request to the learner.',
            });
        }
        const history = changesRequest
            ? (0, advisor_review_metadata_1.appendReviewHistory)(existing.metadata, {
                action: 'REQUEST_WITHDRAWN',
                at: now.toISOString(),
                byId: adminId,
            })
            : (0, advisor_review_metadata_1.getReviewHistory)(existing.metadata);
        const metadata = {
            ...(0, advisor_review_metadata_1.learnerPartOfMetadata)(existing.metadata),
            advisor: metaData.advisor,
            advisorSignature: metaData.advisorSignature,
            advisorDate: metaData.advisorDate,
            ...(history.length > 0 ? { reviewHistory: history } : {}),
        };
        const updated = await this.writeAdvisorUpdate(existing, {
            metadata: metadata,
            ...(changesRequest
                ? {
                    isComplete: true,
                    completedAt: parseIsoDate(changesRequest.previousCompletedAt) ?? now,
                }
                : {}),
        });
        try {
            await this.notifyRegistrationReviewed({
                learnerUserId,
                courseId,
                metadata,
            });
        }
        catch (notifyErr) {
            const msg = notifyErr instanceof Error ? notifyErr.message : String(notifyErr);
            CourseService_1.completionLogger.warn(`Registration review notify failed for user ${learnerUserId}: ${msg}`);
        }
        return registrationReviewResult(updated);
    }
    async requestFormChanges(args) {
        if (args.adminRole !== client_1.Role.admin) {
            throw new common_1.ForbiddenException({
                detail: 'Only admins can send a registration back to the learner',
            });
        }
        if (args.formId !== 'registration-form') {
            throw new common_1.BadRequestException({
                detail: 'Only the registration form can be sent back to the learner',
            });
        }
        const comments = (args.comments ?? '').trim();
        if (!comments) {
            throw new common_1.BadRequestException({
                detail: 'Tell the learner what they need to change',
            });
        }
        if (comments.length > 2000) {
            throw new common_1.BadRequestException({
                detail: 'Comments must be 2000 characters or fewer',
            });
        }
        const existing = await this.findRegistrationSubmission(args.learnerUserId, args.courseId, args.formId, args.courseFormId);
        if (!(0, advisor_review_metadata_1.isV2BookingMetadata)(existing.metadata)) {
            throw new common_1.BadRequestException({
                detail: 'Only v2 registration forms (GWTC/IQA-R0014 · 15/08/2026) can be sent back to the learner',
            });
        }
        if (!existing.isComplete && !(0, advisor_review_metadata_1.getChangesRequest)(existing.metadata)) {
            throw new common_1.BadRequestException({
                detail: 'The learner has not submitted this registration form yet',
            });
        }
        assertSubmissionUnchanged(existing, args.submissionCompletedAt);
        const [courseForm, enrollment, admin] = await Promise.all([
            this.prisma.courseForm.findUnique({
                where: {
                    courseId_formId: { courseId: args.courseId, formId: args.formId },
                },
            }),
            (0, assert_enrollment_usable_1.assertEnrollmentUsable)(this.prisma, args.learnerUserId, args.courseId, client_1.Role.user).catch((error) => {
                if (error instanceof common_1.ForbiddenException) {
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
            throw new common_1.BadRequestException({
                detail: "This learner's enrolment on the course is inactive or their access has expired, so they could not resubmit. Reactivate it first.",
            });
        }
        if (!courseForm ||
            courseForm.detachedAt ||
            !(0, course_form_applicability_1.courseFormAttachedForEnrollment)(courseForm, enrollment.createdAt)) {
            throw new common_1.BadRequestException({
                detail: "The registration form is no longer part of this learner's course, so they could not resubmit it",
            });
        }
        const requestedAt = new Date();
        const metadata = (0, advisor_review_metadata_1.sendBackMetadata)(existing.metadata, {
            at: requestedAt,
            byId: args.adminId,
            byName: `${admin?.firstName ?? ''} ${admin?.lastName ?? ''}`.trim() || null,
            comments,
            submissionCompletedAt: existing.completedAt,
        });
        const updated = await this.writeAdvisorUpdate(existing, {
            isComplete: false,
            completedAt: null,
            metadata: metadata,
        });
        try {
            await this.notifyRegistrationChangesRequested({
                learnerUserId: args.learnerUserId,
                courseId: args.courseId,
                courseFormId: courseForm.id,
                comments,
                requestedAt: requestedAt.toISOString(),
            });
        }
        catch (notifyErr) {
            const msg = notifyErr instanceof Error ? notifyErr.message : String(notifyErr);
            CourseService_1.completionLogger.warn(`Registration changes-requested notify failed for user ${args.learnerUserId}: ${msg}`);
        }
        return registrationReviewResult(updated);
    }
    async findRegistrationSubmission(learnerUserId, courseId, formId, courseFormId) {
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
            throw new common_1.BadRequestException({
                detail: 'No registration form submission was found for this user',
            });
        }
        if (existing.courseFormId !== courseFormId) {
            CourseService_1.completionLogger.warn(`Advisor review for user ${learnerUserId}, course ${courseId} sent stale courseFormId ${courseFormId}; reviewing submission on ${existing.courseFormId}`);
        }
        return existing;
    }
    async writeAdvisorUpdate(existing, data) {
        const written = await this.prisma.userFormCompletion.updateMany({
            where: { id: existing.id, updatedAt: existing.updatedAt },
            data,
        });
        const updated = written.count > 0
            ? await this.prisma.userFormCompletion.findUnique({
                where: { id: existing.id },
            })
            : null;
        if (!updated) {
            throw new common_1.ConflictException({
                detail: 'This registration changed while you were reviewing it. Reload the page to see the latest version.',
            });
        }
        return updated;
    }
    async notifyRegistrationSubmittedIfV2(args) {
        if (args.formId !== 'registration-form' || !(0, advisor_review_metadata_1.isV2BookingMetadata)(args.metadata)) {
            return;
        }
        const resubmitted = args.resubmissionRound > 0;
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
                where: { role: client_1.Role.admin, deletedAt: null },
                select: { id: true },
            }),
        ]);
        if (!learner || !course) {
            return;
        }
        const studentName = `${learner.firstName ?? ''} ${learner.lastName ?? ''}`.trim() ||
            'A learner';
        const adminIds = admins.map((a) => a.id);
        if (adminIds.length > 0) {
            await this.notifications.createNotificationForMany({
                userIds: adminIds,
                emailCcAddresses: [mail_layout_1.ADMIN_EMAIL],
                type: client_1.NotificationType.REGISTRATION_SUBMITTED,
                message: `${studentName} ${resubmitted ? 'resubmitted' : 'submitted'} a registration form for ${course.title}`,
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
                dedupeKeyFor: (adminId) => `registration-submitted:${args.courseFormId}:${learner.id}:${adminId}${roundSuffix}`,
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
        }
        else {
            await this.mail.sendNotificationEmail({
                kind: 'REGISTRATION_SUBMITTED',
                to: mail_layout_1.ADMIN_EMAIL,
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
    async notifyRegistrationReviewed(args) {
        const status = (0, advisor_review_metadata_1.getAdvisorRegistrationStatus)(args.metadata);
        if (!status) {
            return;
        }
        const comments = (0, advisor_review_metadata_1.getAdvisorComments)(args.metadata);
        const history = (0, advisor_review_metadata_1.getReviewHistory)(args.metadata);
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
            type: client_1.NotificationType.REGISTRATION_REVIEWED,
            message: `Your registration for ${course.title} is ${status}`,
            payload: {
                courseId: args.courseId,
                courseTitle: course.title,
                registrationStatus: status,
                comments,
            },
            groupKey: `registration-reviewed:${args.courseId}`,
            dedupeKey: `registration-reviewed:${args.courseId}:${learner.id}:${status}:${comments ?? ''}${eventSuffix}`,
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
    async notifyRegistrationChangesRequested(args) {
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
            type: client_1.NotificationType.REGISTRATION_REVIEWED,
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
    async getStudentCourseFormsStatus(userId, userRole, courseId) {
        const enrollment = await (0, assert_enrollment_usable_1.assertEnrollmentUsable)(this.prisma, userId, courseId, userRole);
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
        const isLearner = userRole === client_1.Role.user;
        const visibleForms = isLearner
            ? forms.filter((f) => (0, course_form_applicability_1.courseFormAttachedForEnrollment)(f, enrollment.createdAt))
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
                            (0, course_form_applicability_1.courseFormAppliesToEnrollment)(f, enrollment.createdAt)
                        : f.isRequired,
                    isComplete: c?.isComplete ?? false,
                    completedAt: c?.completedAt ?? null,
                };
            }),
        };
    }
    async getCourseFormsWithMetadataForUser(userId, courseId) {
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
    async getCourseFeedbackForUserReport(userId, courseId) {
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
        if (!form)
            return null;
        return {
            formName: form.formName,
            isRequired: form.isRequired,
            isActive: form.isActive,
            isSubmitted: !!submission,
            submittedAt: submission?.submittedAt ?? null,
            formVersion: submission?.formVersion ?? null,
            meanRating: submission?.meanRating != null ? Number(submission.meanRating) : null,
            overallRating: submission?.overallRating ?? null,
            learnerEmail: submission?.learnerEmail ?? null,
            responses: submission?.responses ?? null,
        };
    }
    async fetchReportActivityData(userId, courseId, chapterIds) {
        const [progressRows, quizAnswerRows, lastSeenRows, quizProgressRows, timeSpentRows,] = await Promise.all([
            this.prisma.userCourseProgress.findMany({
                where: { userId, courseId },
                select: { sectionId: true, chapterId: true, createdAt: true },
            }),
            chapterIds.length === 0
                ? Promise.resolve([])
                : this.prisma.quizAnswer.findMany({
                    where: {
                        userId,
                        isAnswerCorrect: true,
                        chapterId: { in: chapterIds },
                    },
                    select: { chapterId: true },
                }),
            chapterIds.length === 0
                ? Promise.resolve([])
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
        return (0, course_report_1.buildChapterActivityMaps)({
            progressRows,
            quizAnswerRows,
            lastSeenRows,
            quizProgressRows,
            timeSpentRows,
        });
    }
    async markPolicyItemAsComplete({ userId, userRole = client_1.Role.user, courseId, policyId, policyItemId, }) {
        try {
            const [enrollment, item] = await Promise.all([
                (0, assert_enrollment_usable_1.assertEnrollmentUsable)(this.prisma, userId, courseId, userRole),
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
                .filter((item) => (0, course_form_applicability_1.policyItemAppliesToEnrollment)(item, enrollment?.createdAt))
                .map((item) => item.id);
            const requiredItemIds = applicableItemIds.length > 0
                ? applicableItemIds
                : requiredItems.map((item) => item.id);
            const [itemCompletion, completedItems] = await this.prisma.$transaction([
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
                this.prisma.userPolicyItemCompletion.findMany({
                    where: {
                        userId,
                        itemId: { in: requiredItemIds },
                        isComplete: true,
                    },
                    select: { itemId: true },
                }),
            ]);
            const allRequiredItemsCompleted = requiredItemIds.length === completedItems.length;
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
                message: 'Policy item marked as completed' +
                    (allRequiredItemsCompleted ? ', Policy completed as well' : ''),
                statusCode: common_1.HttpStatus.OK,
                data: {
                    itemCompletion,
                    policyCompletion,
                },
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.response?.detail ||
                    error?.message ||
                    'Failed to mark policy item as completed',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async getUserPolicyCompletions({ courseId, userId }) {
        try {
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
            const enrollment = await this.prisma.userCourse.findUnique({
                where: { userId_courseId: { userId, courseId } },
                select: { createdAt: true },
            });
            const transformedPolicies = policies.map((policy) => {
                const items = policy.items.map((item) => ({
                    policyItemId: item.id,
                    title: item.title,
                    description: item.description,
                    link: item.link,
                    isRequired: item.isRequired &&
                        (0, course_form_applicability_1.policyAppliesToEnrollment)(policy, enrollment?.createdAt) &&
                        (0, course_form_applicability_1.policyItemAppliesToEnrollment)(item, enrollment?.createdAt),
                    isComplete: item.completions[0]?.isComplete || false,
                    completedAt: item.completions[0]?.completedAt || null,
                }));
                const policyComplete = (0, policy_completion_1.isPolicyComplete)(Boolean(policy.completions[0]?.isComplete), items
                    .filter((_, index) => policy.items[index].isRequired)
                    .map((item) => ({
                    applies: item.isRequired,
                    isComplete: item.isComplete,
                })));
                return {
                    policyId: policy.id,
                    title: policy.title,
                    description: policy.description,
                    isComplete: policyComplete,
                    completedAt: policy.completions[0]?.completedAt || null,
                    items,
                };
            });
            const totalPolicies = policies.length;
            const completedPolicies = transformedPolicies.filter((p) => p.isComplete).length;
            const totalItems = transformedPolicies.reduce((sum, policy) => sum + policy.items.length, 0);
            const completedItems = transformedPolicies.reduce((sum, policy) => sum + policy.items.filter((item) => item.isComplete).length, 0);
            const allItems = transformedPolicies.flatMap((policy) => policy.items);
            const requiredItems = allItems.filter((item) => item.isRequired).length;
            const completedRequiredItems = allItems.filter((item) => item.isRequired && item.isComplete).length;
            return {
                totalPolicies,
                completedPolicies,
                totalItems,
                completedItems,
                requiredItems,
                completedRequiredItems,
                policies: transformedPolicies,
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.INTERNAL_SERVER_ERROR,
                error: 'Failed to fetch policy completions',
            }, common_1.HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }
    async getCourseReport(courseId, userId) {
        try {
            const [userDetails, completion, curriculum, courseForms, courseFeedback, chapterCompletions, moduleCompletions, newSinceCompletion, firstProgress, courseDeliveryInfo,] = await Promise.all([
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
                this.courseVersionService.resolveCurriculumTreeForReport(userId, courseId),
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
                this.courseVersionService.summarizeNewSincePinnedVersion(userId, courseId),
                this.prisma.userCourseProgress.findFirst({
                    where: { userId, courseId },
                    orderBy: { createdAt: 'asc' },
                    select: { createdAt: true },
                }),
                this.prisma.course.findUnique({
                    where: { id: courseId },
                    select: { deliveryMode: true },
                }),
            ]);
            const isFrozen = !!completion?.courseCompletedAt;
            const courseStartDate = firstProgress?.createdAt ?? null;
            const chapterCompletedAtById = new Map(chapterCompletions.map((row) => [row.chapterId, row.completedAt]));
            const moduleCompletedAtById = new Map(moduleCompletions.map((row) => [row.moduleId, row.completedAt]));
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
                const liveChapterIds = tree.modules.flatMap((m) => m.chapters.map((c) => c.sourceChapterId));
                const activity = await this.fetchReportActivityData(userId, courseId, liveChapterIds);
                const totalSectionsInCourse = tree.modules.reduce((sum, mod) => {
                    return (sum +
                        mod.chapters.reduce((chSum, chapter) => chSum + chapter.sections.length, 0));
                }, 0);
                const modules = tree.modules.map((mod) => {
                    const moduleId = mod.sourceModuleId;
                    const chapters = mod.chapters.map((chapter) => {
                        const sourceChapterId = chapter.sourceChapterId;
                        const sectionMetas = chapter.sections
                            .sort((a, b) => (a.orderIndex ?? Number.MAX_SAFE_INTEGER) -
                            (b.orderIndex ?? Number.MAX_SAFE_INTEGER))
                            .map((s) => ({
                            id: s.id,
                            title: s.title,
                            orderIndex: s.orderIndex,
                            type: s.type,
                        }));
                        return (0, course_report_1.buildChapterReportRow)({
                            id: sourceChapterId,
                            title: chapter.title,
                            sectionMetas,
                            quizzesTotal: chapter.quizzesTotal,
                            activity,
                            chapterCompletedAt: chapterCompletedAtById.get(sourceChapterId) ?? null,
                            isFrozen,
                        });
                    });
                    return (0, course_report_1.applyModuleRollup)({
                        id: moduleId,
                        title: mod.title,
                        completedAt: moduleCompletedAtById.get(moduleId) ?? null,
                        chapters,
                    }, totalSectionsInCourse, isFrozen);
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
                                            quizPlacements: { where: chapter_quiz_1.LIVE_PLACEMENT },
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
            const liveChapterIds = course.modules.flatMap((m) => m.chapters.map((c) => c.id));
            const activity = await this.fetchReportActivityData(userId, courseId, liveChapterIds);
            const totalSectionsInCourse = course.modules.reduce((sum, mod) => sum +
                mod.chapters.reduce((chSum, ch) => chSum + ch.sections.length, 0), 0);
            const modules = course.modules.map((mod) => {
                const chapters = mod.chapters.map((chapter) => {
                    const sectionMetas = chapter.sections.map((s) => ({
                        id: s.id,
                        title: s.title,
                        orderIndex: s.orderIndex,
                        type: s.type,
                    }));
                    return (0, course_report_1.buildChapterReportRow)({
                        id: chapter.id,
                        title: chapter.title,
                        sectionMetas,
                        quizzesTotal: chapter._count.quizPlacements,
                        activity,
                        chapterCompletedAt: chapterCompletedAtById.get(chapter.id) ?? null,
                        isFrozen,
                    });
                });
                return (0, course_report_1.applyModuleRollup)({
                    id: mod.id,
                    title: mod.title,
                    completedAt: moduleCompletedAtById.get(mod.id) ?? null,
                    chapters,
                }, totalSectionsInCourse, isFrozen);
            });
            return {
                ...reportMeta,
                data: modules,
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async getCourseDates(courseId, userId) {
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async deletePostComment(postId, commentId) {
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
        }
        catch (error) {
            if (error instanceof client_1.Prisma.PrismaClientKnownRequestError &&
                error.code === 'P2003') {
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.FORBIDDEN,
                    error: 'Cannot delete it because it is associated with other records.',
                }, common_1.HttpStatus.FORBIDDEN);
            }
            else {
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.FORBIDDEN,
                    error: error?.message || 'Something went wrong',
                }, common_1.HttpStatus.FORBIDDEN, {
                    cause: error,
                });
            }
        }
    }
    async getPostComments(postId) {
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async createPostComment(postId, userId, body) {
        try {
            const comment = await this.prisma.comment.create({
                data: {
                    content: body.content,
                    postId: postId,
                    userId,
                },
            });
            return {
                message: 'Successfully created post comment record',
                statusCode: 200,
                data: comment,
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async updatePostComment(postId, commentId, body) {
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
            const updatedPostComment = await this.prisma.comment.update({
                where: { id: commentId, postId },
                data: updatePost,
            });
            return {
                message: 'Successfully updated post record',
                statusCode: 200,
                data: updatedPostComment,
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async deletePost(id) {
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
        }
        catch (error) {
            if (error instanceof client_1.Prisma.PrismaClientKnownRequestError &&
                error.code === 'P2003') {
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.FORBIDDEN,
                    error: 'Cannot delete it because it is associated with other records.',
                }, common_1.HttpStatus.FORBIDDEN);
            }
            else {
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.FORBIDDEN,
                    error: error?.message || 'Something went wrong',
                }, common_1.HttpStatus.FORBIDDEN, {
                    cause: error,
                });
            }
        }
    }
    async getPost(postId) {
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async getAllPosts(courseId) {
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async createPost(courseId, userId, body) {
        try {
            const post = await this.prisma.post.create({
                data: {
                    title: body.title,
                    content: body.content,
                    courseId: courseId,
                    userId,
                },
            });
            return {
                message: 'Successfully create post record',
                statusCode: 200,
                data: post,
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async createPolicies(userId, body) {
        try {
            const isCourseExist = await this.prisma.policiesAndProcedures.findUnique({
                where: { policiesId: body.policiesId },
            });
            if (isCourseExist) {
                throw new Error('Course already exist with specified title');
            }
            const policiesAndProcedures = await this.prisma.policiesAndProcedures.create({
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async getUserPolicies(userId) {
        try {
            const policiesAndProcedures = await this.prisma.policiesAndProcedures.findMany({
                where: {
                    userId,
                },
            });
            return {
                message: 'Record fetched successfully',
                statusCode: 200,
                data: policiesAndProcedures,
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async deletePolicies(adminId) {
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async updatePost(id, body) {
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
            const updatedPost = await this.prisma.post.update({
                where: { id },
                data: updatePost,
            });
            return {
                message: 'Successfully updated post record',
                statusCode: 200,
                data: updatedPost,
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async createCourse(body, adminId) {
        try {
            const isCourseExist = await this.prisma.course.findUnique({
                where: { title: body.title },
            });
            if (isCourseExist) {
                throw new Error('Course already exist with specified title');
            }
            if (body.categoryId) {
                await this.assertCourseCategoryExists(body.categoryId);
            }
            const result = await this.prisma.$transaction(async (prisma) => {
                const course = await prisma.course.create({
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
                        ...(body.validityDays != null
                            ? { validityDays: body.validityDays }
                            : {}),
                        ...(body.certificateIssueMode != null
                            ? { certificateIssueMode: body.certificateIssueMode }
                            : {}),
                        ...(body.categoryId ? { categoryId: body.categoryId } : {}),
                    },
                });
                if (body.courseForms && body.courseForms.length > 0) {
                    await prisma.courseForm.createMany({
                        data: body.courseForms.map((form) => ({
                            courseId: course.id,
                            formId: form.value,
                            formName: form.label,
                            isRequired: form.isRequired ?? true,
                        })),
                    });
                }
                if (body.feedbackForm) {
                    await prisma.courseFeedbackForm.create({
                        data: {
                            courseId: course.id,
                            formName: body.feedbackForm.formName || 'Course Completion Feedback',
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async createModule(body, adminId) {
        try {
            await (0, assert_imported_course_tree_locked_1.assertImportedCourseTreeLocked)(this.prisma, { courseId: body.id });
            const module = await this.prisma.module.create({
                data: {
                    title: body.title,
                    description: body.description,
                    courseId: body.id,
                },
            });
            const publishedVersion = await this.autoPublishAfterStructureChange(body.id, adminId, `Added module "${body.title}"`);
            return {
                message: publishedVersion
                    ? `Successfully created module (published v${publishedVersion.versionNumber})`
                    : 'Successfully create module record',
                statusCode: 200,
                data: module,
                publishedVersion: publishedVersion ?? undefined,
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async createChapter(body, adminId) {
        try {
            await (0, assert_imported_course_tree_locked_1.assertImportedCourseTreeLocked)(this.prisma, { moduleId: body.id });
            const courseId = await this.resolveCourseIdFromModuleId(body.id);
            const chapter = await this.prisma.chapter.create({
                data: {
                    title: body.title,
                    description: body.description,
                    pdfFile: body.pdfFile,
                    moduleId: body.id,
                },
            });
            const publishedVersion = await this.autoPublishAfterStructureChange(courseId, adminId, `Added chapter "${body.title}"`);
            return {
                message: publishedVersion
                    ? `Successfully created chapter (published v${publishedVersion.versionNumber})`
                    : 'Successfully create chapter record',
                statusCode: 200,
                data: chapter,
                publishedVersion: publishedVersion ?? undefined,
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async createSection(body, adminId) {
        try {
            await (0, assert_imported_course_tree_locked_1.assertImportedCourseTreeLocked)(this.prisma, {
                chapterId: body.chapterId || body.id,
            });
            (0, reject_inline_base64_1.assertNoInlineBase64)(body.description);
            (0, reject_inline_base64_1.assertNoInlineBase64)(body.shortDescription, 'shortDescription');
            const data = {
                title: body.title,
                description: body.description,
                shortDescription: body.shortDescription ?? '',
                type: body.type || dto_1.SectionType.DEFAULT,
                chapterId: body.chapterId || body.id,
                moduleId: body.moduleId,
                orderIndex: body.orderIndex || null,
            };
            if (body.type === dto_1.SectionType.MATCH_AND_LEARN) {
                const matchData = body;
                const categories = matchData.categories || [
                    ...new Set(matchData.items.map((item) => item.correctCategory)),
                ];
                data.itemLabel = matchData.itemLabel;
                data.categoryLabel = matchData.categoryLabel;
                data.categories = categories;
                data.maxPerCategory = matchData.maxPerCategory || 1;
                data.isActive = matchData.isActive ?? true;
                data.items = matchData.items;
            }
            if (body.type === dto_1.SectionType.VISUAL_ACTIVITY) {
                const visualData = body;
                const hasCorrectOption = visualData.options.some((option) => option.isCorrect === true);
                if (!hasCorrectOption) {
                    throw new Error('At least one option must be marked as correct for Visual Activity sections');
                }
                data.questionText = visualData.questionText;
                data.imageUrl = visualData.imageUrl || null;
                data.allowMultipleSelection =
                    visualData.allowMultipleSelection ?? false;
                data.options = visualData.options;
            }
            if (body.type === dto_1.SectionType.ORDERING) {
                const ord = body;
                this.assertValidOrderingItems(ord.items, ord.correctOrder);
                data.type = dto_1.SectionType.ORDERING;
                data.questionText = ord.questionText ?? null;
                data.items = ord.items;
                data.config = {
                    correctOrder: ord.correctOrder,
                };
            }
            if (body.type === dto_1.SectionType.MATCHING) {
                const mat = body;
                const ids = new Set(mat.pairs.map((p) => p.id));
                if (ids.size !== mat.pairs.length) {
                    throw new Error('Matching pairs must have unique ids');
                }
                data.type = dto_1.SectionType.MATCHING;
                data.questionText = mat.questionText ?? null;
                data.config = { pairs: mat.pairs };
            }
            if (body.type === dto_1.SectionType.FLASHCARDS) {
                const fc = body;
                data.type = dto_1.SectionType.FLASHCARDS;
                data.config = (0, flashcards_section_1.buildFlashcardsConfig)(fc.cards, fc.layout);
            }
            const feedback = await this.prepareSectionFeedback(body.feedback, data, data.chapterId);
            if (feedback !== undefined)
                data.feedback = feedback;
            const section = await this.prisma.section.create({
                data,
            });
            const chapterId = section.chapterId;
            const courseId = await this.resolveCourseIdFromChapterId(chapterId);
            const publishedVersion = await this.autoPublishAfterStructureChange(courseId, adminId, `Added section "${section.title}"`);
            return {
                message: publishedVersion
                    ? `Successfully created section (published v${publishedVersion.versionNumber})`
                    : 'Successfully create section record',
                statusCode: 200,
                data: section,
                publishedVersion: publishedVersion ?? undefined,
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async getCourse(id) {
        try {
            const course = await this.prisma.course.findUnique({
                where: { id },
                include: {
                    category: { select: course_category_service_1.courseCategorySelect },
                    courseForms: { where: { detachedAt: null } },
                    Policy: {
                        where: { detachedAt: null },
                        include: {
                            items: { where: { detachedAt: null } },
                        },
                    },
                    feedbackForm: true,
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
                    CoursePolicy: course.Policy?.flatMap((policy) => ({
                        id: policy.id,
                        courseId: policy.courseId,
                        title: policy.title,
                        description: policy.description,
                        link: policy.items?.[0]?.link,
                        isRequired: true,
                        order: policy.order,
                        createdAt: policy.createdAt,
                        updatedAt: policy.updatedAt,
                    })) || [],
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async canAccessCourseContent(userId, courseId, userRole = client_1.Role.user) {
        const isLearner = userRole === client_1.Role.user;
        try {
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
            if (course.users.length === 0) {
                return {
                    message: 'User is not assigned to this course',
                    statusCode: 403,
                    data: { canAccessContent: false },
                };
            }
            if (isLearner && !course.users[0].isActive) {
                return {
                    message: 'Your enrolment on this course is not active. Please contact your administrator.',
                    statusCode: 403,
                    data: { canAccessContent: false, inactive: true },
                };
            }
            const completion = await this.prisma.courseCompletion.findUnique({
                where: { userId_courseId: { userId, courseId } },
                select: { courseCompletedAt: true, validityDaysAtCompletion: true },
            });
            if (isLearner && completion?.courseCompletedAt) {
                const expiresAt = (0, course_access_expiry_1.courseAccessExpiresAt)(completion.courseCompletedAt, completion.validityDaysAtCompletion, course.validityDays);
                if (new Date() > expiresAt) {
                    return {
                        message: `Your access to this course expired on ${expiresAt.toISOString().split('T')[0]}. Please contact your administrator to renew access.`,
                        statusCode: 403,
                        data: { canAccessContent: false, expired: true, expiresAt },
                    };
                }
            }
            const [allForms, allPolicies, allPolicyCompletions, allPolicyItemCompletions, attachedRegistrationForm] = await Promise.all([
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
                this.prisma.policy.findMany({
                    where: { courseId, detachedAt: null },
                    include: {
                        items: {
                            where: { isRequired: true, detachedAt: null },
                            select: { id: true, requiredSince: true, detachedWindows: true },
                        },
                    },
                }),
                this.prisma.userPolicyCompletion.findMany({
                    where: {
                        userId,
                        courseId,
                        isComplete: true,
                        policy: { detachedAt: null },
                    },
                    select: { policyId: true },
                }),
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
            const forms = allForms.filter((f) => (0, course_form_applicability_1.courseFormAppliesToEnrollment)(f, enrolledAt));
            const registrationForm = attachedRegistrationForm &&
                (0, course_form_applicability_1.courseFormAttachedForEnrollment)(attachedRegistrationForm, enrolledAt)
                ? attachedRegistrationForm
                : null;
            const policies = allPolicies.filter((p) => (0, course_form_applicability_1.policyAppliesToEnrollment)(p, enrolledAt));
            const applicablePolicyIds = new Set(policies.map((p) => p.id));
            const applicableItemIds = new Set(policies.flatMap((p) => p.items
                .filter((i) => (0, course_form_applicability_1.policyItemAppliesToEnrollment)(i, enrolledAt))
                .map((i) => i.id)));
            const policyCompletions = allPolicyCompletions.filter((c) => applicablePolicyIds.has(c.policyId));
            const policyItemCompletions = allPolicyItemCompletions.filter((c) => applicableItemIds.has(c.itemId));
            const totalRequiredForms = forms.length;
            let completedForms = 0;
            const formStatus = forms.map((form) => {
                const isComplete = form.userFormCompletions[0]?.isComplete || false;
                if (isComplete)
                    completedForms++;
                return {
                    formId: form.formId,
                    formName: form.formName,
                    isRequired: form.isRequired,
                    isComplete,
                };
            });
            const completedPolicyIds = new Set(policyCompletions.map((c) => c.policyId));
            const completedItemIds = new Set(allPolicyItemCompletions.map((c) => c.itemId));
            const completePolicyIds = new Set(policies
                .filter((policy) => (0, policy_completion_1.isPolicyComplete)(completedPolicyIds.has(policy.id), policy.items.map((item) => ({
                applies: applicableItemIds.has(item.id),
                isComplete: completedItemIds.has(item.id),
            }))))
                .map((policy) => policy.id));
            const totalRequiredPolicies = policies.length;
            const completedPolicies = completePolicyIds.size;
            const totalRequiredPolicyItems = applicableItemIds.size;
            const completedPolicyItems = policyItemCompletions.length;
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
            const requirementsMet = completedForms === totalRequiredForms &&
                completedPolicyItems === totalRequiredPolicyItems;
            const registrationGate = (0, advisor_review_metadata_1.evaluateRegistrationAccess)([
                {
                    formId: 'registration-form',
                    metadata: registrationForm?.userFormCompletions[0]?.metadata,
                },
            ]);
            const canAccessContent = requirementsMet && !registrationGate.blocked;
            const registrationBlocksContent = requirementsMet && registrationGate.blocked;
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
                    ...(registrationGate.changesRequestedAt
                        ? {
                            registrationChangesRequestedAt: registrationGate.changesRequestedAt,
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.INTERNAL_SERVER_ERROR,
                error: error?.message || 'Failed to check course access',
            }, common_1.HttpStatus.INTERNAL_SERVER_ERROR, {
                cause: error,
            });
        }
    }
    async getCourseDetailPublic(id) {
        try {
            const course = await this.prisma.course.findFirst({
                where: { id, isActive: true },
                select: {
                    id: true,
                    title: true,
                    description: true,
                    image: true,
                    price: true,
                    category: { select: course_category_service_1.courseCategorySelect },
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async getModule(id) {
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async getChapter(id) {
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async getSection(id) {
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async getAllCourses() {
        try {
            const courses = await this.prisma.course.findMany({
                include: {
                    category: { select: course_category_service_1.courseCategorySelect },
                    _count: {
                        select: {
                            modules: { where: { isArchived: false } },
                            users: true,
                        },
                    },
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
            const activeEnrollments = await this.prisma.userCourse.groupBy({
                by: ['courseId'],
                where: { isActive: true },
                _count: { _all: true },
            });
            const activeByCourse = new Map(activeEnrollments.map((row) => [row.courseId, row._count._all]));
            const scormCourseIds = courses
                .filter((c) => c.deliveryMode === client_1.CourseDeliveryMode.IMPORTED_SCORM)
                .map((c) => c.id);
            const latestPackageByCourse = new Map();
            if (scormCourseIds.length > 0) {
                const packages = await this.prisma.scormPackage.findMany({
                    where: { courseId: { in: scormCourseIds } },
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
                    if (latestPackageByCourse.has(pkg.courseId))
                        continue;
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
                    scormImport: course.deliveryMode === client_1.CourseDeliveryMode.IMPORTED_SCORM
                        ? latestPackageByCourse.get(course.id) ?? null
                        : null,
                };
            });
            return {
                message: 'Successfully fetched all Courses with form information',
                statusCode: 200,
                data,
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async getAllPublicCourses() {
        try {
            const courses = await this.prisma.course.findMany({
                where: { isActive: true },
                include: {
                    category: { select: course_category_service_1.courseCategorySelect },
                    _count: {
                        select: {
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async assertCourseCategoryExists(categoryId) {
        const category = await this.prisma.courseCategory.findUnique({
            where: { id: categoryId },
            select: { id: true },
        });
        if (!category) {
            throw new Error('Category not found');
        }
    }
    async assertScormCoursePublishable(courseId) {
        const ready = await this.prisma.scormPackage.findFirst({
            where: { courseId, status: 'READY' },
            orderBy: { versionNumber: 'desc' },
            select: { id: true, sectionId: true, lessons: true, createdAt: true },
        });
        const expected = (0, scorm_publish_gate_1.scormPackageSectionIds)(ready);
        if (!ready || expected.size === 0) {
            throw new Error('Imported SCORM course cannot be published without a READY package — import the package first');
        }
        const unfinishedDelete = await this.prisma.adminAuditLog.findFirst({
            where: {
                courseId,
                action: CourseService_1.PARTIAL_SCORM_DELETE_ACTION,
                createdAt: { gt: ready.createdAt },
            },
            select: { id: true },
        });
        if (unfinishedDelete) {
            throw new Error('Imported SCORM course cannot be published: a delete of this course stopped part-way and its SCORM Cloud content may already be gone — finish the delete, or import the package again');
        }
        const candidates = await this.prisma.section.findMany({
            where: (0, scorm_publish_gate_1.scormGateCandidateSectionsWhere)(courseId),
            select: { id: true, isActive: true },
        });
        const { problems } = (0, scorm_publish_gate_1.evaluateScormPublishGate)(expected, candidates);
        if (problems.length === 0)
            return;
        throw new Error(`Imported SCORM course cannot be published: ${problems.join('; ')}`);
    }
    async setCourseActive(courseId, isActive, adminId) {
        try {
            const existing = await this.prisma.course.findUnique({
                where: { id: courseId },
            });
            if (!existing) {
                throw new Error('Course not found');
            }
            if (isActive && existing.deliveryMode === client_1.CourseDeliveryMode.IMPORTED_SCORM) {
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async getAllModules(id) {
        try {
            const modules = await this.prisma.module.findMany({
                where: {
                    courseId: id,
                    isArchived: false,
                },
                include: {
                    _count: {
                        select: {
                            chapters: { where: { isArchived: false } },
                        },
                    },
                },
                orderBy: {
                    createdAt: 'asc',
                },
            });
            return {
                message: 'Successfully fetch all Modules info against course',
                statusCode: 200,
                data: modules,
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async getAllUserModules(id, userId) {
        try {
            const [completion, curriculum, quizProgressRows, chapterCompletions] = await Promise.all([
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
            const chapterCompletedAt = new Map(chapterCompletions.map((row) => [row.chapterId, row.completedAt]));
            const newSinceCompletion = await this.courseVersionService.summarizeNewSincePinnedVersion(userId, id);
            if (curriculum.mode === 'versioned') {
                const progressRows = await this.prisma.userCourseProgress.findMany({
                    where: { userId, courseId: id },
                    select: { sectionId: true, chapterId: true, moduleId: true },
                });
                const progressByChapter = new Map();
                const progressByModule = new Map();
                const progressSectionIds = new Set(progressRows.map((p) => p.sectionId));
                for (const mod of curriculum.tree.modules) {
                    const sourceModuleId = mod.sourceModuleId;
                    let modCount = 0;
                    for (const ch of mod.chapters) {
                        const sourceChapterId = ch.sourceChapterId;
                        const sectionIds = ch.sections.map((s) => s.id);
                        const chCount = sectionIds.filter((sid) => progressSectionIds.has(sid)).length;
                        progressByChapter.set(sourceChapterId, chCount);
                        modCount += chCount;
                    }
                    progressByModule.set(sourceModuleId, modCount);
                }
                let modules = this.courseVersionService.buildUserModulesFromVersion(curriculum.tree, progressByChapter, progressByModule);
                const quizByChapter = new Map(quizProgressRows.map((q) => [q.chapterId, q]));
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
            const [courses] = await Promise.all([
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
                                                quizPlacements: { where: chapter_quiz_1.LIVE_PLACEMENT },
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
                    (0, chapter_quiz_1.exposeQuizCount)(chapter);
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async getAllChapters(id) {
        try {
            const chapters = await this.prisma.chapter.findMany({
                where: {
                    moduleId: id,
                    isArchived: false,
                },
                include: {
                    _count: {
                        select: {
                            sections: { where: { isArchived: false } },
                            quizPlacements: { where: chapter_quiz_1.LIVE_PLACEMENT },
                        },
                    },
                },
                orderBy: {
                    createdAt: 'asc',
                },
            });
            return {
                message: 'Successfully fetch all Chapters info against module',
                statusCode: 200,
                data: chapters.map(chapter_quiz_1.exposeQuizCount),
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async getAllSections(id) {
        try {
            const sections = await this.prisma.section.findMany({
                where: {
                    chapterId: id,
                    isArchived: false,
                },
                orderBy: {
                    createdAt: 'asc',
                },
            });
            sections.sort((a, b) => {
                const aOrder = a.orderIndex;
                const bOrder = b.orderIndex;
                if (aOrder === null && bOrder === null)
                    return 0;
                if (aOrder === null)
                    return 1;
                if (bOrder === null)
                    return -1;
                return aOrder - bOrder;
            });
            return {
                message: 'Successfully fetch all Sections info against chapter',
                statusCode: 200,
                data: sections,
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async getAllUserSections(id, userId, courseId) {
        try {
            const [userCourseProgress, lastSeenLesson, completion, curriculum] = await Promise.all([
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
            const newSinceCompletion = await this.courseVersionService.summarizeNewSincePinnedVersion(userId, courseId);
            if (curriculum.mode === 'versioned') {
                const found = this.courseVersionService.findVersionChapterBySourceId(curriculum.tree, id);
                if (!found) {
                    throw new Error('Chapter not found in enrolled course version');
                }
                const { chapter: versionChapter } = found;
                const allSections = this.courseVersionService.mapVersionSectionsForLearner(versionChapter.sections);
                const completedSections = userCourseProgress ?? [];
                allSections.forEach((section) => {
                    const isCompleted = completedSections.some((completedSection) => completedSection.sectionId === section.id);
                    section.isLastSeen = lastSeenLesson?.sectionId === section.id;
                    section.isCompleted = isCompleted;
                    if (section.type === dto_1.SectionType.ORDERING ||
                        section.type === dto_1.SectionType.MATCHING) {
                        this.sanitizeLessonSectionForStudent(section);
                    }
                });
                if (allSections.length === 0) {
                    throw new Error('No Sections found');
                }
                await this.attachSectionFeedbackForLearner(allSections, courseId, curriculum.tree);
                const quizzes = this.courseVersionService.mapVersionQuizzesForLearner(versionChapter.quizzes, false);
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
                    where: { chapterId: id, isArchived: false, isActive: true },
                    orderBy: {
                        createdAt: 'asc',
                    },
                }),
                this.prisma.chapter.findUnique({
                    where: { id },
                    include: {
                        quizPlacements: {
                            where: chapter_quiz_1.LIVE_PLACEMENT,
                            orderBy: chapter_quiz_1.PLACEMENT_ORDER,
                            select: {
                                quiz: { select: { id: true, question: true, options: true } },
                            },
                        },
                    },
                }),
            ]);
            const { quizPlacements, ...chapterFields } = chapterRow ?? {};
            const chapter = chapterRow
                ? { ...chapterFields, quizzes: quizPlacements.map((p) => p.quiz) }
                : null;
            const sortedSections = [...sections].sort((a, b) => {
                const aOrder = a.orderIndex;
                const bOrder = b.orderIndex;
                if (aOrder === null && bOrder === null)
                    return 0;
                if (aOrder === null)
                    return 1;
                if (bOrder === null)
                    return -1;
                return aOrder - bOrder;
            });
            const allSections = sortedSections?.length > 0 ? [...sortedSections] : [];
            const completedSections = userCourseProgress?.length > 0 ? [...userCourseProgress] : [];
            allSections?.forEach((section) => {
                const isCompleted = completedSections?.some((completedSection) => completedSection.sectionId === section.id);
                section.isLastSeen =
                    lastSeenLesson?.sectionId === section.id ? true : false;
                section.isCompleted = isCompleted;
                if (section.type === dto_1.SectionType.ORDERING ||
                    section.type === dto_1.SectionType.MATCHING) {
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
        }
        catch (error) {
            if (error instanceof common_1.HttpException) {
                throw error;
            }
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    static courseFieldChanges(before, after, keys) {
        const isLarge = (value) => (typeof value === 'string' && value.length > 200) ||
            (value !== null && typeof value === 'object' && !(value instanceof Date));
        const changes = {};
        for (const key of keys) {
            const from = before[key];
            const to = after[key];
            if (JSON.stringify(from) === JSON.stringify(to))
                continue;
            changes[key] = isLarge(from) || isLarge(to) ? 'changed' : { from, to };
        }
        return changes;
    }
    async syncCoursePolicies(courseId, incoming, existing) {
        const summary = {
            added: [],
            reattached: [],
            updated: [],
            removed: [],
            itemsAdded: 0,
            itemsReattached: 0,
            itemsRemoved: 0,
        };
        const takeMatch = (pool, candidate) => {
            const index = candidate.id
                ? pool.findIndex((row) => row.id === candidate.id)
                : pool.findIndex((row) => row.title === candidate.title);
            return index === -1 ? undefined : pool.splice(index, 1)[0];
        };
        const matchAll = (entries, attached, detached) => {
            const matches = new Map();
            for (const pass of [true, false]) {
                for (const entry of entries) {
                    if (Boolean(entry.id) !== pass)
                        continue;
                    matches.set(entry, takeMatch(attached, entry) ?? takeMatch(detached, entry));
                }
            }
            return matches;
        };
        await this.prisma.$transaction(async (tx) => {
            const now = new Date();
            const detachItems = async (itemIds) => {
                if (itemIds.length === 0)
                    return;
                await tx.policyItem.updateMany({
                    where: { id: { in: itemIds } },
                    data: { detachedAt: now },
                });
            };
            const unmatchedPolicies = existing.filter((row) => !row.detachedAt);
            const policyMatches = matchAll(incoming, unmatchedPolicies, existing.filter((row) => row.detachedAt));
            for (const policy of incoming) {
                const items = policy.items ?? [];
                const itemData = (item, index) => ({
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
                }
                else if ((0, course_policy_signature_1.coursePoliciesSignature)([policy]) !==
                    (0, course_policy_signature_1.coursePoliciesSignature)([{ ...match, items: attachedItems }])) {
                    summary.updated.push(policy.title);
                }
                await tx.policy.update({
                    where: { id: match.id },
                    data: {
                        title: policy.title,
                        description: policy.description,
                        order: policy.order ?? 0,
                        ...(match.detachedAt ? (0, course_form_applicability_1.reattachData)(match, now) : {}),
                    },
                });
                const unmatchedItems = [...attachedItems];
                const itemMatches = matchAll(items, unmatchedItems, match.items.filter((row) => row.detachedAt));
                for (const [index, item] of items.entries()) {
                    const itemMatch = itemMatches.get(item);
                    if (itemMatch) {
                        const data = itemData(item, index);
                        await tx.policyItem.update({
                            where: { id: itemMatch.id },
                            data: {
                                ...data,
                                ...(!itemMatch.isRequired && data.isRequired
                                    ? { requiredSince: new Date() }
                                    : {}),
                                ...(itemMatch.detachedAt ? (0, course_form_applicability_1.reattachData)(itemMatch, now) : {}),
                            },
                        });
                        if (itemMatch.detachedAt)
                            summary.itemsReattached += 1;
                    }
                    else {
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
                await tx.policy.updateMany({
                    where: { id: { in: unmatchedPolicies.map((policy) => policy.id) } },
                    data: { detachedAt: now },
                });
                summary.removed = unmatchedPolicies.map((policy) => policy.title);
            }
        }, { timeout: 15000, maxWait: 5000 });
        return summary;
    }
    async updateCourse(id, body, adminId) {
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
            const updatedCourse = await this.prisma.course.update({
                where: { id },
                data: courseData,
            });
            const formChanges = {
                attached: [],
                reattached: [],
                detached: [],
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
                const existingByFormId = new Map(existingForms.map((form) => [form.formId, form]));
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
                            ...(current && !current.isRequired && isRequired
                                ? { requiredSince: now }
                                : {}),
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
                    }
                    else if (current.detachedAt) {
                        formChanges.reattached.push(form.value);
                    }
                }
            }
            let feedbackChange = null;
            if (feedbackForm) {
                const formName = feedbackForm.formName || 'Course Completion Feedback';
                const existingFeedback = await this.prisma.courseFeedbackForm.findUnique({
                    where: { courseId: id },
                    select: { id: true, isRequired: true },
                });
                if (!existingFeedback) {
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
                }
                else {
                    const isRequired = feedbackForm.isRequired ?? existingFeedback.isRequired;
                    await this.prisma.courseFeedbackForm.update({
                        where: { id: existingFeedback.id },
                        data: {
                            formName,
                            isRequired,
                            ...(feedbackForm.formStructure !== undefined
                                ? { formStructure: feedbackForm.formStructure }
                                : {}),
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
            let policyChanges = null;
            if (policies) {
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
                if ((0, course_policy_signature_1.coursePoliciesSignature)(policies) !==
                    (0, course_policy_signature_1.coursePoliciesSignature)(currentPolicies)) {
                    policyChanges = await this.syncCoursePolicies(id, policies, storedPolicies);
                }
            }
            const fieldChanges = CourseService_1.courseFieldChanges(course, updatedCourse, Object.keys(courseData));
            const formsChanged = formChanges.attached.length +
                formChanges.reattached.length +
                formChanges.detached.length >
                0;
            if (adminId &&
                (Object.keys(fieldChanges).length > 0 ||
                    formsChanged ||
                    feedbackChange ||
                    policyChanges)) {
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong while updating the course',
            }, common_1.HttpStatus.FORBIDDEN, { cause: error });
        }
    }
    async updateModule(id, body) {
        try {
            await (0, assert_imported_course_tree_locked_1.assertImportedCourseTreeLocked)(this.prisma, { moduleId: id });
            const isModuleExist = await this.prisma.module.findUnique({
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
            const updatedModule = await this.prisma.module.update({
                where: { id },
                data: updateModule,
            });
            return {
                message: 'Successfully updated module record',
                statusCode: 200,
                data: updatedModule,
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async updateChapter(id, body) {
        try {
            await (0, assert_imported_course_tree_locked_1.assertImportedCourseTreeLocked)(this.prisma, { chapterId: id });
            const isChapterExist = await this.prisma.chapter.findUnique({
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
            const updatedChapter = await this.prisma.chapter.update({
                where: { id },
                data: updateChapter,
            });
            return {
                message: 'Successfully updated chapter record',
                statusCode: 200,
                data: updatedChapter,
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async updateSection(id, body) {
        try {
            await (0, assert_imported_course_tree_locked_1.assertImportedCourseTreeLocked)(this.prisma, { sectionId: id });
            const isSectionExist = await this.prisma.section.findUnique({
                where: { id: id },
            });
            if (!isSectionExist) {
                throw new Error('Section does not exist');
            }
            if (Object.entries(body).length === 0) {
                throw new Error('wrong keys');
            }
            const updateData = {};
            if (body.title !== undefined)
                updateData.title = body.title;
            if (body.description !== undefined) {
                (0, reject_inline_base64_1.assertNoInlineBase64)(body.description);
                updateData.description = body.description;
            }
            if (body.shortDescription !== undefined) {
                (0, reject_inline_base64_1.assertNoInlineBase64)(body.shortDescription, 'shortDescription');
                updateData.shortDescription = body.shortDescription;
            }
            if (body.chapterId !== undefined)
                updateData.chapterId = body.chapterId;
            if (body.moduleId !== undefined)
                updateData.moduleId = body.moduleId;
            if (body.orderIndex !== undefined)
                updateData.orderIndex = body.orderIndex;
            if (body.type !== undefined)
                updateData.type = body.type;
            const sectionType = isSectionExist.type;
            if (sectionType === dto_1.SectionType.MATCH_AND_LEARN ||
                body.type === dto_1.SectionType.MATCH_AND_LEARN) {
                const matchData = body;
                if (matchData.itemLabel !== undefined)
                    updateData.itemLabel = matchData.itemLabel;
                if (matchData.categoryLabel !== undefined)
                    updateData.categoryLabel = matchData.categoryLabel;
                if (matchData.maxPerCategory !== undefined)
                    updateData.maxPerCategory = matchData.maxPerCategory;
                if (matchData.isActive !== undefined)
                    updateData.isActive = matchData.isActive;
                if (matchData.items !== undefined) {
                    updateData.items = matchData.items;
                    if (matchData.categories === undefined) {
                        updateData.categories = [
                            ...new Set(matchData.items.map((item) => item.correctCategory)),
                        ];
                    }
                    else {
                        updateData.categories = matchData.categories;
                    }
                }
                else if (matchData.categories !== undefined) {
                    updateData.categories = matchData.categories;
                }
            }
            if (sectionType === dto_1.SectionType.VISUAL_ACTIVITY ||
                body.type === dto_1.SectionType.VISUAL_ACTIVITY) {
                const visualData = body;
                if (visualData.questionText !== undefined)
                    updateData.questionText = visualData.questionText;
                if (visualData.imageUrl !== undefined)
                    updateData.imageUrl = visualData.imageUrl;
                if (visualData.allowMultipleSelection !== undefined)
                    updateData.allowMultipleSelection = visualData.allowMultipleSelection;
                if (visualData.options !== undefined) {
                    const hasCorrectOption = visualData.options.some((option) => option.isCorrect === true);
                    if (!hasCorrectOption) {
                        throw new Error('At least one option must be marked as correct for Visual Activity sections');
                    }
                    updateData.options = visualData.options;
                }
            }
            if (sectionType === dto_1.SectionType.ORDERING ||
                body.type === dto_1.SectionType.ORDERING) {
                const ord = body;
                if (ord.questionText !== undefined)
                    updateData.questionText = ord.questionText;
                if (ord.items !== undefined)
                    updateData.items = ord.items;
                if (ord.items !== undefined || ord.correctOrder !== undefined) {
                    const items = ord.items ??
                        (Array.isArray(isSectionExist.items)
                            ? isSectionExist.items
                            : null);
                    const existingCfg = isSectionExist.config;
                    const correctOrder = ord.correctOrder ?? existingCfg?.correctOrder ?? null;
                    if (!items?.length || !correctOrder?.length) {
                        throw new Error('ORDERING section update requires existing items and correctOrder, or provide both in the request');
                    }
                    this.assertValidOrderingItems(items, correctOrder);
                    updateData.config = {
                        correctOrder,
                    };
                }
            }
            if (sectionType === dto_1.SectionType.MATCHING ||
                body.type === dto_1.SectionType.MATCHING) {
                const mat = body;
                if (mat.questionText !== undefined)
                    updateData.questionText = mat.questionText;
                if (mat.pairs !== undefined) {
                    const ids = new Set(mat.pairs.map((p) => p.id));
                    if (ids.size !== mat.pairs.length) {
                        throw new Error('Matching pairs must have unique ids');
                    }
                    updateData.config = {
                        pairs: mat.pairs,
                    };
                }
            }
            if (sectionType === dto_1.SectionType.FLASHCARDS ||
                body.type === dto_1.SectionType.FLASHCARDS) {
                const fc = body;
                if (fc.cards !== undefined || fc.layout !== undefined) {
                    const existingCfg = isSectionExist.config;
                    const cards = fc.cards ?? existingCfg?.cards;
                    const layout = fc.layout ?? existingCfg?.layout ?? 'grid';
                    updateData.config = (0, flashcards_section_1.buildFlashcardsConfig)(cards, layout);
                }
            }
            const merged = {
                type: updateData.type ?? sectionType,
                options: updateData.options ?? isSectionExist.options,
                items: updateData.items ?? isSectionExist.items,
                config: updateData.config ?? isSectionExist.config,
            };
            if (body.feedback !== undefined) {
                updateData.feedback = await this.prepareSectionFeedback(body.feedback, merged, updateData.chapterId ?? isSectionExist.chapterId, id);
            }
            else if (isSectionExist.feedback !== null &&
                updateData.chapterId !== undefined &&
                updateData.chapterId !== isSectionExist.chapterId) {
                updateData.feedback = await this.prepareSectionFeedback((0, section_feedback_1.readSectionFeedback)(isSectionExist.feedback), merged, updateData.chapterId, id);
            }
            else if (isSectionExist.feedback !== null &&
                (updateData.type !== undefined ||
                    updateData.options !== undefined ||
                    updateData.items !== undefined ||
                    updateData.config !== undefined)) {
                updateData.feedback = section_feedback_1.FEEDBACK_SECTION_TYPES.has(String(merged.type))
                    ? (0, section_feedback_1.normalizeSectionFeedback)((0, section_feedback_1.readSectionFeedback)(isSectionExist.feedback), (0, section_feedback_1.sectionFeedbackKeys)(merged))
                    : client_1.Prisma.DbNull;
            }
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async updateSectionOrder(body) {
        try {
            await (0, assert_imported_course_tree_locked_1.assertImportedCourseTreeLocked)(this.prisma, {
                chapterId: body.chapterId,
            });
            const sectionIds = body.sections.map((s) => s.id);
            const sections = await this.prisma.section.findMany({
                where: {
                    id: { in: sectionIds },
                    chapterId: body.chapterId,
                },
            });
            if (sections.length !== sectionIds.length) {
                throw new Error('Some sections not found or do not belong to the specified chapter');
            }
            const updatePromises = body.sections.map((sectionOrder) => this.prisma.section.update({
                where: { id: sectionOrder.id },
                data: { orderIndex: sectionOrder.orderIndex },
            }));
            await this.prisma.$transaction(updatePromises);
            return {
                message: 'Successfully updated section order',
                statusCode: 200,
                data: { chapterId: body.chapterId, updatedCount: body.sections.length },
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.BAD_REQUEST,
                error: error?.message || 'Failed to update section order',
            }, common_1.HttpStatus.BAD_REQUEST, {
                cause: error,
            });
        }
    }
    async gatherCourseDeletionImpact(courseId) {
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
        const [enrollments, scormRegistrations, courseCompletions, certificatesIssued, progressRows, chapterCompletions, moduleCompletions, timeSpentRows, timeSpentDailyRows, lastSeenRows, quizProgressRows, quizAnswerRows, formCompletionRows, policyCompletionRows, policyItemCompletionRows, feedbackSubmissionRows, assessmentAttemptRows, assignmentSubmissionRows, learnerPostRows, learnerPostCommentRows, sharedQuestionUses, sharedQuestionAssessmentRows, versions, modules, sections, quizzes, courseForms, assignments, questions, posts, forumThreads,] = await Promise.all([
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
            this.prisma.post.count({
                where: { courseId, user: { role: client_1.Role.user } },
            }),
            this.prisma.comment.count({
                where: { post: { courseId }, user: { role: client_1.Role.user } },
            }),
            this.prisma.assessmentQuestion.count({
                where: CourseService_1.sharedQuestionUseWhere(courseId),
            }),
            this.prisma.assessmentQuestion.groupBy({
                by: ['assessmentId'],
                where: CourseService_1.sharedQuestionUseWhere(courseId),
                orderBy: { assessmentId: 'asc' },
                take: CourseService_1.SHARED_QUESTION_ASSESSMENTS_CAP + 1,
            }),
            this.prisma.courseVersion.count({ where: { courseId } }),
            this.prisma.module.count({ where: { courseId } }),
            chapterIds.length > 0
                ? this.prisma.section.count({
                    where: { chapterId: { in: chapterIds } },
                })
                : Promise.resolve(0),
            chapterIds.length > 0
                ? this.prisma.quiz.count({ where: (0, chapter_quiz_1.quizzesOnlyInChapters)(chapterIds) })
                : Promise.resolve(0),
            this.prisma.courseForm.count({ where: { courseId } }),
            this.prisma.assignment.count({ where: { courseId } }),
            this.prisma.question.count({ where: { courseId } }),
            this.prisma.post.count({
                where: { courseId, user: { role: { not: client_1.Role.user } } },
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
        const learnerStateTotal = Object.entries(learnerState)
            .filter(([key]) => key !== 'certificatesIssued')
            .reduce((sum, [, value]) => sum + value, 0);
        const content = {
            scormPackages: packages.length,
            scormCloudCourses: new Set(packages
                .filter((p) => p.status !== client_1.ScormPackageStatus.PRUNED)
                .map((p) => p.scormCloudCourseId)).size,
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
        const sharedAssessmentIds = (sharedQuestionAssessmentRows ?? []).map((row) => row.assessmentId);
        const sharedQuestionAssessmentsTruncated = sharedAssessmentIds.length >
            CourseService_1.SHARED_QUESTION_ASSESSMENTS_CAP;
        const sharedAssessmentRows = sharedAssessmentIds.length > 0
            ? await this.prisma.assessment.findMany({
                where: {
                    id: {
                        in: sharedAssessmentIds.slice(0, CourseService_1.SHARED_QUESTION_ASSESSMENTS_CAP),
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
    static sharedQuestionUseWhere(courseId) {
        return {
            question: { courseId },
            assessment: { courseId: { not: courseId } },
        };
    }
    async getCourseDeletionPreview(id) {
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
                    sharedQuestionAssessmentsTruncated: impact.sharedQuestionAssessmentsTruncated,
                    canDeleteWithoutForce: !impact.hasLearnerState && impact.sharedQuestionUses === 0,
                },
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, { cause: error });
        }
    }
    static isAlreadyGoneOnCloud(err) {
        return err instanceof scorm_cloud_client_1.ScormCloudHttpError && err.cloudStatus === 404;
    }
    static isTransientCloudError(err) {
        return (err instanceof scorm_cloud_client_1.ScormCloudTimeoutError ||
            err instanceof scorm_cloud_client_1.ScormCloudNetworkError ||
            (err instanceof scorm_cloud_client_1.ScormCloudHttpError && err.cloudStatus >= 500));
    }
    async purgeScormCloudForLearner(userId, courseId, scormCloudRegistrationIds) {
        const failures = [];
        let registrationsDeleted = 0;
        for (const registrationId of scormCloudRegistrationIds) {
            try {
                await this.scormCloud.deleteRegistration(registrationId);
                registrationsDeleted += 1;
            }
            catch (err) {
                if (CourseService_1.isAlreadyGoneOnCloud(err)) {
                    registrationsDeleted += 1;
                    continue;
                }
                failures.push(`registration:${registrationId}`);
                CourseService_1.completionLogger.warn(`Failed SCORM Cloud DeleteRegistration ${registrationId} (unassign user ${userId} from course ${courseId}): ${(0, error_message_1.errorMessage)(err)}`);
            }
        }
        return {
            registrations: scormCloudRegistrationIds.length,
            registrationsDeleted,
            failures,
        };
    }
    async purgeScormCloudForCourse(courseId, packages, deadline, force) {
        const failures = [];
        const retryableFailures = [];
        let cloudDeletesStarted = 0;
        const outOfTime = () => cloudDeletesStarted > 0 && Date.now() >= deadline;
        const seen = new Set();
        let registrationsDeleted = 0;
        let registrationsRemaining = 0;
        let retryableRegistrations = 0;
        let incomplete = false;
        for (let pass = 0; pass < 2 && !incomplete; pass += 1) {
            let rows = [];
            try {
                rows = await this.prisma.scormRegistration.findMany({
                    where: { courseId },
                    select: { id: true, scormCloudRegistrationId: true },
                });
            }
            catch (err) {
                CourseService_1.completionLogger.warn(`Failed to list ScormRegistration rows for course destroy ${courseId}: ${(0, error_message_1.errorMessage)(err)}`);
                incomplete = true;
                break;
            }
            if (!force && rows.length > 0) {
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.CONFLICT,
                    error: `Refusing to delete: ${rows.length} SCORM Cloud registration(s) ` +
                        'were created for this course while the delete was running. ' +
                        'Nothing was removed from SCORM Cloud and no local record was ' +
                        'deleted; the course was left deactivated. Review the deletion ' +
                        'preview again, then re-send with { force: true } to proceed.',
                    details: { learnerState: { scormRegistrations: rows.length } },
                }, common_1.HttpStatus.CONFLICT);
            }
            const queue = rows.filter((r) => !seen.has(r.scormCloudRegistrationId));
            const purgeOne = async (reg) => {
                try {
                    await this.scormCloud.deleteRegistration(reg.scormCloudRegistrationId);
                }
                catch (err) {
                    if (CourseService_1.isTransientCloudError(err)) {
                        retryableFailures.push(`registration:${reg.scormCloudRegistrationId}`);
                        retryableRegistrations += 1;
                        incomplete = true;
                        CourseService_1.completionLogger.warn(`Transient SCORM Cloud DeleteRegistration failure ${reg.scormCloudRegistrationId} (course ${courseId}) — will retry: ${(0, error_message_1.errorMessage)(err)}`);
                        return;
                    }
                    if (!CourseService_1.isAlreadyGoneOnCloud(err)) {
                        failures.push(`registration:${reg.scormCloudRegistrationId}`);
                        CourseService_1.completionLogger.warn(`Failed SCORM Cloud DeleteRegistration ${reg.scormCloudRegistrationId} (course ${courseId}): ${(0, error_message_1.errorMessage)(err)}`);
                        return;
                    }
                }
                registrationsDeleted += 1;
                try {
                    await this.prisma.scormRegistration.deleteMany({
                        where: { id: reg.id },
                    });
                }
                catch (err) {
                    CourseService_1.completionLogger.warn(`Purged SCORM Cloud registration ${reg.scormCloudRegistrationId} but could not delete its local row (course ${courseId}): ${(0, error_message_1.errorMessage)(err)}`);
                }
            };
            const worker = async () => {
                while (queue.length > 0) {
                    if (incomplete || outOfTime()) {
                        incomplete = true;
                        return;
                    }
                    const reg = queue.shift();
                    if (seen.has(reg.scormCloudRegistrationId))
                        continue;
                    seen.add(reg.scormCloudRegistrationId);
                    cloudDeletesStarted += 1;
                    await purgeOne(reg);
                }
            };
            await Promise.all(Array.from({
                length: Math.min(CourseService_1.SCORM_PURGE_CONCURRENCY, queue.length),
            }, worker));
            registrationsRemaining = queue.length + retryableRegistrations;
        }
        const cloudCourseIds = [
            ...new Set(packages
                .filter((p) => p.status !== client_1.ScormPackageStatus.PRUNED)
                .map((p) => p.scormCloudCourseId)
                .filter(Boolean)),
        ];
        let cloudCoursesDeleted = 0;
        const purgedCloudCourseIds = [];
        if (!incomplete) {
            for (const cloudCourseId of cloudCourseIds) {
                if (outOfTime()) {
                    incomplete = true;
                    break;
                }
                cloudDeletesStarted += 1;
                try {
                    await this.scormCloud.deleteCourse(cloudCourseId);
                    cloudCoursesDeleted += 1;
                    purgedCloudCourseIds.push(cloudCourseId);
                }
                catch (err) {
                    if (CourseService_1.isAlreadyGoneOnCloud(err)) {
                        cloudCoursesDeleted += 1;
                        purgedCloudCourseIds.push(cloudCourseId);
                        continue;
                    }
                    if (CourseService_1.isTransientCloudError(err)) {
                        retryableFailures.push(`course:${cloudCourseId}`);
                        incomplete = true;
                        CourseService_1.completionLogger.warn(`Transient SCORM Cloud DeleteCourse failure ${cloudCourseId} (course ${courseId}) — will retry: ${(0, error_message_1.errorMessage)(err)}`);
                        break;
                    }
                    failures.push(`course:${cloudCourseId}`);
                    CourseService_1.completionLogger.warn(`Failed SCORM Cloud DeleteCourse ${cloudCourseId} (course ${courseId}): ${(0, error_message_1.errorMessage)(err)}`);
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
    assertCourseDeleteForceIfLearnerState(impact, options, learnerStateError) {
        if (options?.force)
            return;
        const reasons = [];
        if (impact.hasLearnerState)
            reasons.push(learnerStateError);
        if (impact.sharedQuestionUses > 0) {
            const courses = [
                ...new Set(impact.sharedQuestionAssessments.map((a) => a.courseTitle ?? a.courseId)),
            ];
            reasons.push(`Refusing to delete: ${impact.sharedQuestionUses} question use(s) from ` +
                "this course's question bank are in assessments of other courses " +
                `(${courses.join(', ')}${impact.sharedQuestionAssessmentsTruncated ? ', …' : ''}). Deleting the course removes those questions from those ` +
                'assessments, changing quizzes in courses you are not deleting. ' +
                'Remove them from those assessments first, or re-send with ' +
                '{ force: true } to proceed anyway.');
        }
        if (reasons.length === 0)
            return;
        throw new common_1.HttpException({
            status: common_1.HttpStatus.CONFLICT,
            error: reasons.join(' '),
            details: {
                learnerState: impact.learnerState,
                content: impact.content,
                sharedQuestionUses: impact.sharedQuestionUses,
                sharedQuestionAssessments: impact.sharedQuestionAssessments,
            },
        }, common_1.HttpStatus.CONFLICT);
    }
    static deletedLearnerRowCount(deleted, purgedRegistrations = 0) {
        return (CourseService_1.LEARNER_DELETED_KEYS.reduce((sum, key) => sum + (deleted[key] ?? 0), 0) + purgedRegistrations);
    }
    static isForcedCourseDelete(impact, deleted, purgedRegistrations = 0) {
        return (impact.hasLearnerState ||
            impact.sharedQuestionUses > 0 ||
            (deleted.sharedQuestionUses ?? 0) > 0 ||
            CourseService_1.deletedLearnerRowCount(deleted, purgedRegistrations) > 0);
    }
    static foreignKeyViolationTarget(err) {
        const meta = (err.meta ?? {});
        const target = meta.field_name ?? meta.constraint ?? meta.modelName;
        return typeof target === 'string' && target ? target : null;
    }
    async deactivateCourseBeforeDestroy(course) {
        if (course.isActive) {
            await this.prisma.course.update({
                where: { id: course.id },
                data: { isActive: false },
            });
        }
    }
    async countLearnerRowsForDestroy(tx, courseId) {
        const [enrollments, scormRegistrations, courseCompletions, progressRows, learnerPostRows, learnerPostCommentRows, assessmentAttemptRows, assignmentSubmissionRows, formCompletionRows, policyCompletionRows,] = await Promise.all([
            tx.userCourse.count({ where: { courseId } }),
            tx.scormRegistration.count({ where: { courseId } }),
            tx.courseCompletion.count({ where: { courseId } }),
            tx.userCourseProgress.count({ where: { courseId } }),
            tx.post.count({ where: { courseId, user: { role: client_1.Role.user } } }),
            tx.comment.count({
                where: { post: { courseId }, user: { role: client_1.Role.user } },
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
    async teardownCourseLocalRows(courseId, options) {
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
        const teardown = this.prisma.$transaction(async (tx) => {
            if (options.deactivate) {
                await tx.course.update({
                    where: { id: courseId },
                    data: { isActive: false },
                });
            }
            if (!options.force) {
                const recount = await this.countLearnerRowsForDestroy(tx, courseId);
                const total = Object.values(recount).reduce((a, b) => a + b, 0);
                if (total > 0) {
                    throw new common_1.HttpException({
                        status: common_1.HttpStatus.CONFLICT,
                        error: `Refusing to delete: ${total} learner record(s) were written ` +
                            'to this course while the delete was running.' +
                            refusalSuffix,
                        details: { learnerState: recount },
                    }, common_1.HttpStatus.CONFLICT);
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
            const counts = {};
            const [attemptRefs, assignmentRefs, submissionRefs] = await Promise.all([
                assessmentIds.length > 0
                    ? tx.assessmentAttempt.findMany({
                        where: { assessmentId: { in: assessmentIds } },
                        select: { id: true },
                    })
                    : Promise.resolve([]),
                tx.assignment.findMany({
                    where: { courseId },
                    select: { id: true },
                }),
                tx.assignmentSubmission.findMany({
                    where: { assignment: { courseId } },
                    select: { id: true },
                }),
            ]);
            const notificationRefIds = [
                courseId,
                ...[...attemptRefs, ...assignmentRefs, ...submissionRefs].map((r) => r.id),
            ];
            counts.notifications = await tx.$executeRaw `
          DELETE FROM "notifications"
          WHERE "referenceId" = ANY(${notificationRefIds})`;
            counts.forumThreadsDetached = (await tx.forumThread.updateMany({
                where: { courseId },
                data: { courseId: null, status: 'inActive' },
            })).count;
            [counts.learnerPosts, counts.learnerPostComments] = await Promise.all([
                tx.post.count({ where: { courseId, user: { role: client_1.Role.user } } }),
                tx.comment.count({
                    where: { post: { courseId }, user: { role: client_1.Role.user } },
                }),
            ]);
            const posts = await tx.post.findMany({
                where: { courseId },
                select: { id: true },
            });
            counts.postComments =
                posts.length > 0
                    ? (await tx.comment.deleteMany({
                        where: { postId: { in: posts.map((p) => p.id) } },
                    })).count
                    : 0;
            counts.posts = (await tx.post.deleteMany({ where: { courseId } })).count;
            counts.courseCompletions = (await tx.courseCompletion.deleteMany({ where: { courseId } })).count;
            if (assessmentIds.length > 0) {
                counts.assessmentAttempts = (await tx.assessmentAttempt.deleteMany({
                    where: { assessmentId: { in: assessmentIds } },
                })).count;
            }
            counts.sharedQuestionUses = (await tx.assessmentQuestion.deleteMany({
                where: CourseService_1.sharedQuestionUseWhere(courseId),
            })).count;
            if (counts.sharedQuestionUses > 0 && !options.force) {
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.CONFLICT,
                    error: "Refusing to delete: this course's questions were added to " +
                        "another course's assessment while the delete was running." +
                        refusalSuffix,
                }, common_1.HttpStatus.CONFLICT);
            }
            counts.assessmentQuestions =
                assessmentIds.length > 0
                    ? (await tx.assessmentQuestion.deleteMany({
                        where: { assessmentId: { in: assessmentIds } },
                    })).count
                    : 0;
            counts.assessments = (await tx.assessment.deleteMany({ where: { courseId } })).count;
            counts.questions = (await tx.question.deleteMany({ where: { courseId } })).count;
            counts.questionCategories = (await tx.questionCategory.deleteMany({ where: { courseId } })).count;
            counts.assignmentSubmissions = (await tx.assignmentSubmission.deleteMany({
                where: { assignment: { courseId } },
            })).count;
            counts.assignments = (await tx.assignment.deleteMany({ where: { courseId } })).count;
            counts.feedbackSubmissions = (await tx.courseFeedbackSubmission.deleteMany({ where: { courseId } })).count;
            counts.feedbackForms = (await tx.courseFeedbackForm.deleteMany({ where: { courseId } })).count;
            counts.formCompletions = (await tx.userFormCompletion.deleteMany({ where: { courseId } })).count;
            counts.courseForms = (await tx.courseForm.deleteMany({ where: { courseId } })).count;
            counts.policyItemCompletions = (await tx.userPolicyItemCompletion.deleteMany({
                where: { item: { policy: { courseId } } },
            })).count;
            counts.policyCompletions = (await tx.userPolicyCompletion.deleteMany({ where: { courseId } })).count;
            counts.policyItems = (await tx.policyItem.deleteMany({
                where: { policy: { courseId } },
            })).count;
            counts.policies = (await tx.policy.deleteMany({ where: { courseId } })).count;
            counts.progressRows = (await tx.userCourseProgress.deleteMany({ where: { courseId } })).count;
            counts.lastSeenRows = (await tx.lastSeenSection.deleteMany({ where: { courseId } })).count;
            counts.chapterCompletions = (await tx.userChapterCompletion.deleteMany({ where: { courseId } })).count;
            counts.moduleCompletions = (await tx.userModuleCompletion.deleteMany({ where: { courseId } })).count;
            counts.timeSpentRows = (await tx.sectionTimeSpent.deleteMany({ where: { courseId } })).count;
            counts.timeSpentDailyRows = (await tx.sectionTimeSpentDaily.deleteMany({ where: { courseId } })).count;
            if (chapterIds.length > 0) {
                counts.quizProgressRows = (await tx.quizProgress.deleteMany({
                    where: { chapterId: { in: chapterIds } },
                })).count;
                counts.quizAnswerRows = (await tx.quizAnswer.deleteMany({
                    where: { chapterId: { in: chapterIds } },
                })).count;
            }
            counts.scormRegistrations = (await tx.scormRegistration.deleteMany({ where: { courseId } })).count;
            counts.scormPackages = (await tx.scormPackage.deleteMany({ where: { courseId } })).count;
            counts.enrollments = (await tx.userCourse.deleteMany({ where: { courseId } })).count;
            counts.versions = (await tx.courseVersion.deleteMany({ where: { courseId } })).count;
            if (chapterIds.length > 0) {
                counts.quizzes = (await tx.quiz.deleteMany({
                    where: (0, chapter_quiz_1.quizzesOnlyInChapters)(chapterIds),
                })).count;
                counts.sections = (await tx.section.deleteMany({
                    where: { chapterId: { in: chapterIds } },
                })).count;
                counts.chapters = (await tx.chapter.deleteMany({ where: { id: { in: chapterIds } } })).count;
            }
            counts.modules = (await tx.module.deleteMany({ where: { courseId } })).count;
            await tx.course.delete({ where: { id: courseId } });
            return counts;
        }, options.tx ?? { timeout: 30000, maxWait: 8000 });
        return teardown.catch((err) => {
            throw CourseService_1.isCourseRowMissing(err)
                ? CourseService_1.courseAlreadyDeletedError(err)
                : err;
        });
    }
    static courseAlreadyDeletedError(cause, error = 'Course not found — it was deleted by another request while ' +
        'this one was running.') {
        return new common_1.HttpException({
            status: common_1.HttpStatus.FORBIDDEN,
            code: 'COURSE_ALREADY_DELETED',
            error,
        }, common_1.HttpStatus.FORBIDDEN, { cause });
    }
    async hasCompletedCourseDelete(courseId) {
        try {
            const row = await this.prisma.adminAuditLog.findFirst({
                where: {
                    courseId,
                    action: { in: CourseService_1.COMPLETED_DELETE_ACTIONS },
                },
                select: { id: true },
            });
            return Boolean(row);
        }
        catch {
            return false;
        }
    }
    static isCourseRowMissing(err) {
        return (err instanceof client_1.Prisma.PrismaClientKnownRequestError &&
            err.code === 'P2025');
    }
    static isCourseAlreadyDeletedError(err) {
        return (err instanceof common_1.HttpException &&
            err.getResponse()?.code ===
                'COURSE_ALREADY_DELETED');
    }
    async destroyNativeCourse(course, options) {
        const courseId = course.id;
        const impact = await this.gatherCourseDeletionImpact(courseId);
        this.assertCourseDeleteForceIfLearnerState(impact, options, 'Refusing to delete: this course has learner data. ' +
            'Deleting it permanently removes every enrollment, progress record, ' +
            'completion, certificate and learner post/comment for this course. ' +
            'This cannot be undone. Re-send with { force: true } to destroy it ' +
            'anyway, or deactivate the course instead to hide it while keeping ' +
            'learner records.');
        const deleted = await this.teardownCourseLocalRows(courseId, {
            force: options?.force,
            deactivate: course.isActive,
        });
        const learnerRowsDeleted = CourseService_1.deletedLearnerRowCount(deleted);
        if (options?.adminId) {
            await this.courseVersionService.writeAudit({
                adminId: options.adminId,
                action: CourseService_1.isForcedCourseDelete(impact, deleted)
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
            message: impact.hasLearnerState || learnerRowsDeleted > 0
                ? 'Successfully deleted course and all learner records'
                : 'Successfully deleted course',
            statusCode: 200,
            data: { course, deleted },
        };
    }
    static latestPackageCreatedAt(packages) {
        let latest;
        for (const p of packages) {
            if (p.createdAt && (!latest || p.createdAt > latest))
                latest = p.createdAt;
        }
        return latest;
    }
    async findPriorPartialScormDeletes(courseId, since) {
        try {
            const rows = await this.prisma.adminAuditLog.findMany({
                where: {
                    courseId,
                    action: CourseService_1.PARTIAL_SCORM_DELETE_ACTION,
                    ...(since ? { createdAt: { gt: since } } : {}),
                },
                select: { id: true, metadata: true },
                orderBy: { createdAt: 'asc' },
            });
            return rows.map((r) => {
                const meta = (r.metadata ?? {});
                return {
                    id: r.id,
                    forced: meta.force === true || (meta.cloud?.registrationsDeleted ?? 0) > 0,
                };
            });
        }
        catch (err) {
            CourseService_1.completionLogger.warn(`Could not read prior partial-delete audits for course ${courseId}: ${(0, error_message_1.errorMessage)(err)}`);
            return [];
        }
    }
    async destroyImportedScormCourse(course, options, startedAt) {
        const courseId = course.id;
        const impact = await this.gatherCourseDeletionImpact(courseId);
        this.assertCourseDeleteForceIfLearnerState(impact, options, 'Refusing to delete: this SCORM course has learner data. ' +
            'Deleting it permanently removes every enrollment, progress ' +
            'record, completion, certificate and learner post/comment for this ' +
            'course, and deletes the package and all learner registrations from ' +
            'SCORM Cloud. This cannot be undone. Re-send with { force: true } to ' +
            'destroy it anyway, or deactivate the course instead to hide it ' +
            'while keeping learner records.');
        await this.deactivateCourseBeforeDestroy(course);
        const { purgedCloudCourseIds, ...cloud } = await this.purgeScormCloudForCourse(courseId, impact.packages, startedAt + CourseService_1.SCORM_PURGE_BUDGET_MS, Boolean(options?.force));
        if (purgedCloudCourseIds.length > 0) {
            try {
                await this.prisma.scormPackage.updateMany({
                    where: {
                        courseId,
                        scormCloudCourseId: { in: purgedCloudCourseIds },
                        status: { not: client_1.ScormPackageStatus.PRUNED },
                    },
                    data: { status: client_1.ScormPackageStatus.PRUNED },
                });
            }
            catch (err) {
                CourseService_1.completionLogger.warn(`SCORM course delete ${courseId}: could not mark purged packages PRUNED: ${(0, error_message_1.errorMessage)(err)}`);
            }
        }
        if (cloud.incomplete) {
            const why = cloud.retryableFailures.length
                ? `SCORM Cloud failed transiently (timeout or 5xx) on ${cloud.retryableFailures.length} object(s)`
                : 'the SCORM Cloud purge did not fit in one request';
            CourseService_1.completionLogger.warn(`SCORM course delete ${courseId}: ${why} — ${cloud.registrationsDeleted} registration(s) purged this request, ${cloud.registrationsRemaining} still pending; local teardown skipped until a retry`);
            if (options?.adminId) {
                await this.courseVersionService.writeAudit({
                    adminId: options.adminId,
                    action: CourseService_1.PARTIAL_SCORM_DELETE_ACTION,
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
            throw new common_1.HttpException({
                status: common_1.HttpStatus.CONFLICT,
                code: 'SCORM_PURGE_INCOMPLETE',
                retryable: true,
                error: `Partially purged: ${why} (${cloud.registrationsDeleted} ` +
                    `registration(s) removed now, ${cloud.registrationsRemaining} ` +
                    'still pending). The course is deactivated and nothing else was ' +
                    'deleted. Retry the same delete to continue — each retry only ' +
                    'handles what is left.',
                details: { cloud },
            }, common_1.HttpStatus.CONFLICT);
        }
        let deleted;
        try {
            deleted = await this.teardownCourseLocalRows(courseId, {
                force: options?.force,
                afterCloudPurge: { registrationsDeleted: cloud.registrationsDeleted },
                tx: CourseService_1.SCORM_TEARDOWN_TX,
            });
        }
        catch (err) {
            if (CourseService_1.isCourseAlreadyDeletedError(err))
                throw err;
            CourseService_1.completionLogger.warn(`SCORM course delete ${courseId}: local teardown failed after the SCORM Cloud purge — course left deactivated: ${(0, error_message_1.errorMessage)(err)}`);
            if (options?.adminId) {
                await this.courseVersionService.writeAudit({
                    adminId: options.adminId,
                    action: CourseService_1.PARTIAL_SCORM_DELETE_ACTION,
                    targetType: 'Course',
                    targetId: courseId,
                    courseId,
                    metadata: {
                        title: course.title,
                        force: Boolean(options.force),
                        learnerState: impact.learnerState,
                        cloud,
                        teardownError: (0, error_message_1.errorMessage)(err),
                    },
                });
            }
            if (err instanceof common_1.HttpException &&
                err.getStatus() === common_1.HttpStatus.CONFLICT) {
                const body = err.getResponse();
                throw new common_1.HttpException({ ...body, details: { ...(body?.details ?? {}), cloud } }, common_1.HttpStatus.CONFLICT, { cause: err });
            }
            const fkTarget = err instanceof client_1.Prisma.PrismaClientKnownRequestError &&
                err.code === 'P2003'
                ? CourseService_1.foreignKeyViolationTarget(err)
                : undefined;
            const cause = err instanceof common_1.HttpException
                ? err.getResponse()?.error ?? err.message
                : fkTarget !== undefined
                    ? `a row still references this course${fkTarget ? ` (${fkTarget})` : ''}`
                    : (0, error_message_1.errorMessage)(err);
            throw new common_1.HttpException({
                status: err instanceof common_1.HttpException
                    ? err.getStatus()
                    : common_1.HttpStatus.FORBIDDEN,
                error: 'SCORM Cloud assets were removed, but deleting the local course ' +
                    `records failed (${cause}). The course has been left deactivated ` +
                    'so learners cannot launch missing content — retry the delete.',
                details: { cloud, ...(fkTarget ? { constraint: fkTarget } : {}) },
            }, err instanceof common_1.HttpException ? err.getStatus() : common_1.HttpStatus.FORBIDDEN, { cause: err });
        }
        if (options?.adminId) {
            const priorPartials = await this.findPriorPartialScormDeletes(courseId, CourseService_1.latestPackageCreatedAt(impact.packages.filter((p) => p.status === client_1.ScormPackageStatus.READY ||
                p.status === client_1.ScormPackageStatus.PRUNED)));
            const forcedEarlier = priorPartials.some((p) => p.forced);
            await this.courseVersionService.writeAudit({
                adminId: options.adminId,
                action: forcedEarlier ||
                    CourseService_1.isForcedCourseDelete(impact, deleted, cloud.registrationsDeleted)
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
    async deleteCourse(id, options) {
        const startedAt = Date.now();
        try {
            const course = await this.prisma.course.findUnique({
                where: { id },
            });
            if (!course) {
                if (await this.hasCompletedCourseDelete(id)) {
                    throw CourseService_1.courseAlreadyDeletedError(null, 'Course not found — it has already been deleted.');
                }
                throw new Error('Course not found');
            }
            if (course.deliveryMode === client_1.CourseDeliveryMode.IMPORTED_SCORM) {
                return await this.destroyImportedScormCourse(course, options, startedAt);
            }
            return await this.destroyNativeCourse(course, options);
        }
        catch (error) {
            if (error instanceof common_1.HttpException) {
                throw error;
            }
            if (CourseService_1.isCourseRowMissing(error)) {
                throw CourseService_1.courseAlreadyDeletedError(error);
            }
            if (error instanceof client_1.Prisma.PrismaClientKnownRequestError &&
                error.code === 'P2003') {
                const constraint = CourseService_1.foreignKeyViolationTarget(error);
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.FORBIDDEN,
                    error: `Cannot delete it because it is associated with other records${constraint ? ` (${constraint})` : ''}.`,
                    details: { constraint },
                }, common_1.HttpStatus.FORBIDDEN, { cause: error });
            }
            else {
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.FORBIDDEN,
                    error: error?.message || 'Something went wrong',
                }, common_1.HttpStatus.FORBIDDEN, {
                    cause: error,
                });
            }
        }
    }
    async countLearnerRecordsOn(entity, id) {
        if (entity === 'Section') {
            const [sectionProgress, lastSeen] = await Promise.all([
                this.prisma.userCourseProgress.count({ where: { sectionId: id } }),
                this.prisma.lastSeenSection.count({ where: { sectionId: id } }),
            ]);
            return { sectionProgress, lastSeen };
        }
        const where = entity === 'Chapter' ? { chapterId: id } : { moduleId: id };
        const [sectionProgress, chapterCompletions, moduleCompletions] = await Promise.all([
            this.prisma.userCourseProgress.count({ where }),
            this.prisma.userChapterCompletion.count({ where }),
            entity === 'Module'
                ? this.prisma.userModuleCompletion.count({ where: { moduleId: id } })
                : 0,
        ]);
        return { sectionProgress, chapterCompletions, moduleCompletions };
    }
    async auditCurriculumDelete(args) {
        if (!args.adminId)
            return;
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
    async deleteModule(id, adminId) {
        try {
            const mod = await this.prisma.module.findUnique({
                where: { id },
                include: { course: { select: { deliveryMode: true } } },
            });
            if (!mod) {
                throw new Error('Module not found');
            }
            await (0, assert_imported_course_tree_locked_1.assertImportedCourseTreeLocked)(this.prisma, { courseId: mod.courseId }, { deliveryMode: mod.course?.deliveryMode });
            const references = await this.courseVersionService.getReferencingVersionsWithEnrollments('module', id, mod.courseId);
            const referenced = references.versions.length > 0;
            if (referenced) {
                const archived = await this.prisma.module.update({
                    where: { id },
                    data: { isArchived: true, archivedAt: new Date() },
                });
                const publishedVersion = await this.autoPublishAfterStructureChange(mod.courseId, adminId, `Archived module "${mod.title}"`);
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
                    message: this.buildArchiveMessage('Module', references.stillServedTo, references.versions),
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
            const publishedVersion = await this.autoPublishAfterStructureChange(mod.courseId, adminId, `Removed module "${mod.title}"`);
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
        }
        catch (error) {
            if (error instanceof client_1.Prisma.PrismaClientKnownRequestError &&
                error.code === 'P2003') {
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.FORBIDDEN,
                    error: 'Cannot delete it because it is associated with other records.',
                }, common_1.HttpStatus.FORBIDDEN);
            }
            else {
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.FORBIDDEN,
                    error: error?.message || 'Something went wrong',
                }, common_1.HttpStatus.FORBIDDEN, {
                    cause: error,
                });
            }
        }
    }
    async deleteChapter(id, adminId) {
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
            await (0, assert_imported_course_tree_locked_1.assertImportedCourseTreeLocked)(this.prisma, { courseId }, { deliveryMode: chapter.module.course?.deliveryMode });
            const references = await this.courseVersionService.getReferencingVersionsWithEnrollments('chapter', id, courseId);
            const referenced = references.versions.length > 0;
            if (referenced) {
                const archived = await this.prisma.chapter.update({
                    where: { id },
                    data: { isArchived: true, archivedAt: new Date() },
                });
                const publishedVersion = await this.autoPublishAfterStructureChange(courseId, adminId, `Archived chapter "${chapter.title}"`);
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
                    message: this.buildArchiveMessage('Chapter', references.stillServedTo, references.versions),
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
            const publishedVersion = await this.autoPublishAfterStructureChange(courseId, adminId, `Removed chapter "${chapter.title}"`);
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
        }
        catch (error) {
            if (error instanceof client_1.Prisma.PrismaClientKnownRequestError &&
                error.code === 'P2003') {
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.FORBIDDEN,
                    error: 'Cannot delete it because it is associated with other records.',
                }, common_1.HttpStatus.FORBIDDEN);
            }
            else {
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.FORBIDDEN,
                    error: error?.message || 'Something went wrong',
                }, common_1.HttpStatus.FORBIDDEN, {
                    cause: error,
                });
            }
        }
    }
    async deleteSection(id, adminId) {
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
            await (0, assert_imported_course_tree_locked_1.assertImportedCourseTreeLocked)(this.prisma, { courseId }, { deliveryMode: section.chapter.module.course?.deliveryMode });
            if (section.isArchived) {
                const stillReferenced = await this.courseVersionService.isReferencedByAnyVersion('section', id, courseId);
                if (stillReferenced) {
                    return {
                        message: 'Archived section is still referenced by a published version and cannot be removed',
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
            const references = await this.courseVersionService.getReferencingVersionsWithEnrollments('section', id, courseId);
            const referenced = references.versions.length > 0;
            if (referenced) {
                const archived = await this.prisma.section.update({
                    where: { id },
                    data: { isArchived: true, archivedAt: new Date() },
                });
                const publishedVersion = await this.autoPublishAfterStructureChange(courseId, adminId, `Archived section "${section.title}"`);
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
                    message: this.buildArchiveMessage('Section', references.stillServedTo, references.versions),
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
            const publishedVersion = await this.autoPublishAfterStructureChange(courseId, adminId, `Removed section "${section.title}"`);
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
        }
        catch (error) {
            if (error instanceof client_1.Prisma.PrismaClientKnownRequestError &&
                error.code === 'P2003') {
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.FORBIDDEN,
                    error: 'Cannot delete it because it is associated with other records.',
                }, common_1.HttpStatus.FORBIDDEN);
            }
            else {
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.FORBIDDEN,
                    error: error?.message || 'Something went wrong',
                }, common_1.HttpStatus.FORBIDDEN, {
                    cause: error,
                });
            }
        }
    }
    async restoreModule(id, adminId) {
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
            throw new common_1.HttpException({ status: common_1.HttpStatus.NOT_FOUND, error: 'Module not found' }, common_1.HttpStatus.NOT_FOUND);
        }
        await (0, assert_imported_course_tree_locked_1.assertImportedCourseTreeLocked)(this.prisma, { courseId: mod.courseId }, { deliveryMode: mod.course?.deliveryMode });
        if (!mod.isArchived) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.CONFLICT,
                error: 'Cannot restore: Module is already live (not archived)',
                details: { id: mod.id, isArchived: false },
            }, common_1.HttpStatus.CONFLICT);
        }
        const restored = await this.prisma.module.update({
            where: { id },
            data: { isArchived: false, archivedAt: null },
        });
        const latest = await this.courseVersionService.getLatestPublishedVersion(mod.courseId);
        const publishedInLatest = this._isRowInVersion(latest, 'module', id);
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
                    parentWasArchived: false,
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
    async restoreChapter(id, adminId) {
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
            throw new common_1.HttpException({ status: common_1.HttpStatus.NOT_FOUND, error: 'Chapter not found' }, common_1.HttpStatus.NOT_FOUND);
        }
        await (0, assert_imported_course_tree_locked_1.assertImportedCourseTreeLocked)(this.prisma, { courseId: chapter.module.courseId }, { deliveryMode: chapter.module.course?.deliveryMode });
        if (!chapter.isArchived) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.CONFLICT,
                error: 'Cannot restore: Chapter is already live (not archived)',
                details: { id: chapter.id, isArchived: false },
            }, common_1.HttpStatus.CONFLICT);
        }
        if (chapter.module?.isArchived) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.CONFLICT,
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
            }, common_1.HttpStatus.CONFLICT);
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
    async restoreSection(id, adminId) {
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
            throw new common_1.HttpException({ status: common_1.HttpStatus.NOT_FOUND, error: 'Section not found' }, common_1.HttpStatus.NOT_FOUND);
        }
        await (0, assert_imported_course_tree_locked_1.assertImportedCourseTreeLocked)(this.prisma, { courseId: section.chapter.module.courseId }, { deliveryMode: section.chapter.module.course?.deliveryMode });
        if (!section.isArchived) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.CONFLICT,
                error: 'Cannot restore: Section is already live (not archived)',
                details: { id: section.id, isArchived: false },
            }, common_1.HttpStatus.CONFLICT);
        }
        const chain = [];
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
            const highest = chain[0];
            throw new common_1.HttpException({
                status: common_1.HttpStatus.CONFLICT,
                error: `Cannot restore: parent ${highest.entityType === 'module' ? 'Module' : 'Chapter'} "${highest.title}" is archived; restore the ${highest.entityType} first`,
                details: {
                    parentEntityType: highest.entityType,
                    parentId: highest.id,
                    parentTitle: highest.title,
                    chain,
                },
            }, common_1.HttpStatus.CONFLICT);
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
    _isRowInVersion(version, table, sourceId) {
        if (!version)
            return false;
        const parsed = (0, course_version_manifest_1.parseManifest)(version.manifest);
        return parsed ? (0, course_version_manifest_1.isIdReferencedInManifest)(parsed, table, sourceId) : false;
    }
    async getArchivedInventory(courseId, opts) {
        const page = Math.max(1, opts.page ?? 1);
        const pageSize = Math.min(100, Math.max(1, opts.pageSize ?? 20));
        const search = opts.search?.trim() || undefined;
        const sort = opts.sort || 'archivedAt:desc';
        const searchWhere = search
            ? { title: { contains: search, mode: 'insensitive' } }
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
                        placements: { some: (0, chapter_quiz_1.quizPlacementInCourse)(courseId) },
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
                            where: (0, chapter_quiz_1.quizPlacementInCourse)(courseId),
                            orderBy: chapter_quiz_1.PLACEMENT_ORDER,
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
                    .then((rows) => rows.map(({ placements, ...q }) => ({
                    ...q,
                    chapter: placements[0]?.chapter ?? null,
                })))
                : Promise.resolve([]),
        ]);
        const effArchivedAt = (r) => r.archivedAt ?? r.updatedAt;
        const flat = [
            ...modules.map((m) => ({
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
            ...chapters.map((c) => ({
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
            ...sections.map((s) => ({
                id: s.id,
                entityType: 'section',
                title: s.title,
                parentPath: `${s.chapter.module.title} › ${s.chapter.title}`,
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
            ...quizzes.map((q) => ({
                id: q.id,
                entityType: 'quiz',
                title: q.question.length > 100 ? q.question.slice(0, 100) + '…' : q.question,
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
        const idsByType = new Map();
        for (const row of flat) {
            const bucket = idsByType.get(row.entityType) ?? [];
            bucket.push(row.id);
            idsByType.set(row.entityType, bucket);
        }
        const referencesByType = new Map();
        for (const [type, ids] of idsByType) {
            if (ids.length === 0)
                continue;
            const map = await this.courseVersionService.getReferencingVersionsWithEnrollmentsBatch(type, ids, courseId);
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
        const [sortKey, sortDirRaw] = sort.split(':');
        const sortDir = sortDirRaw === 'asc' ? 1 : -1;
        flat.sort((a, b) => {
            if (sortKey === 'title') {
                return a.title.localeCompare(b.title) * sortDir;
            }
            if (sortKey === 'stillServedTo') {
                return (a.stillServedTo - b.stillServedTo) * sortDir;
            }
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
    async assignCourse(userId, courseId) {
        try {
            const course = await this.prisma.course.findUnique({
                where: { id: courseId },
            });
            if (!course) {
                throw new common_1.HttpException({ status: common_1.HttpStatus.NOT_FOUND, error: 'Course not found.' }, common_1.HttpStatus.NOT_FOUND);
            }
            const user = await this.prisma.user.findUnique({
                where: { id: userId },
            });
            if (!user) {
                throw new common_1.HttpException({ status: common_1.HttpStatus.NOT_FOUND, error: 'User not found.' }, common_1.HttpStatus.NOT_FOUND);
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
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.CONFLICT,
                    error: 'This course is already assigned to this user. No changes were made.',
                }, common_1.HttpStatus.CONFLICT);
            }
            await this.prisma.userCourse.create({
                data: {
                    userId,
                    courseId,
                    isActive: false,
                    isPaid: false,
                },
            });
            return {
                message: 'Successfully assigned course to user',
                statusCode: 200,
                data: {},
            };
        }
        catch (error) {
            if (error instanceof common_1.HttpException) {
                throw error;
            }
            if (error instanceof client_1.Prisma.PrismaClientKnownRequestError &&
                error.code === 'P2002') {
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.CONFLICT,
                    error: 'This course is already assigned to this user. No changes were made.',
                }, common_1.HttpStatus.CONFLICT);
            }
            throw new common_1.HttpException({
                status: common_1.HttpStatus.BAD_REQUEST,
                error: error instanceof Error ? error.message : 'Something went wrong',
            }, common_1.HttpStatus.BAD_REQUEST);
        }
    }
    async assignCoursePublic(userId, courseId) {
        try {
            const course = await this.prisma.course.findUnique({
                where: { id: courseId },
            });
            if (!course) {
                throw new common_1.HttpException({ status: common_1.HttpStatus.NOT_FOUND, error: 'Course not found.' }, common_1.HttpStatus.NOT_FOUND);
            }
            const user = await this.prisma.user.findUnique({
                where: { id: userId },
            });
            if (!user) {
                throw new common_1.HttpException({ status: common_1.HttpStatus.NOT_FOUND, error: 'User not found.' }, common_1.HttpStatus.NOT_FOUND);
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
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.CONFLICT,
                    error: 'This course is already assigned to this user. No changes were made.',
                }, common_1.HttpStatus.CONFLICT);
            }
            await this.prisma.userCourse.create({
                data: {
                    userId,
                    courseId,
                    isActive: false,
                    isPaid: false,
                },
            });
            return {
                message: 'Successfully assigned course to user',
                statusCode: 200,
                data: {},
            };
        }
        catch (error) {
            if (error instanceof common_1.HttpException) {
                throw error;
            }
            if (error instanceof client_1.Prisma.PrismaClientKnownRequestError &&
                error.code === 'P2002') {
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.CONFLICT,
                    error: 'This course is already assigned to this user. No changes were made.',
                }, common_1.HttpStatus.CONFLICT);
            }
            throw new common_1.HttpException({
                status: common_1.HttpStatus.BAD_REQUEST,
                error: error instanceof Error ? error.message : 'Something went wrong',
            }, common_1.HttpStatus.BAD_REQUEST);
        }
    }
    async unAssignCourse(userId, courseId, options) {
        try {
            const user = await this.prisma.user.findUnique({
                where: { id: userId },
            });
            if (!user) {
                throw new Error('User not found');
            }
            const course = await this.prisma.course.findUnique({
                where: { id: courseId },
            });
            if (!course) {
                throw new Error('Course not found');
            }
            const userCourse = await this.prisma.userCourse.findFirst({
                where: { userId, courseId },
            });
            if (!userCourse) {
                throw new Error('User is not assigned to this course');
            }
            const residual = await this.probeUserCourseResidualState(userId, courseId);
            if (residual.hasAny && !options?.force) {
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.CONFLICT,
                    error: 'Refusing to unassign: learner has progress or completion data. ' +
                        'Deleting the enrollment now would leave orphaned state that ' +
                        'silently re-attaches on re-assignment (progress % may drop, ' +
                        'completion may be re-pinned to a newer version). ' +
                        'Re-send with { force: true } to wipe all learner state for ' +
                        'this course, or use POST /courses/enrollments/migrate-version ' +
                        'to move the learner between versions without touching progress.',
                    details: residual.counts,
                }, common_1.HttpStatus.CONFLICT);
            }
            const wiped = await this.prisma.$transaction(async (tx) => {
                const counts = await this.wipeUserCourseState(tx, userId, courseId, {
                    deleteSectionTimeSpent: true,
                    deleteScormRegistrations: true,
                    chapterIds: residual.chapterIds,
                    assessmentIds: residual.assessmentIds,
                });
                await tx.userCourse.delete({ where: { id: userCourse.id } });
                return counts;
            }, { timeout: 15000, maxWait: 5000 });
            const scormCloud = wiped.scormCloudRegistrationIds.length
                ? await this.purgeScormCloudForLearner(userId, courseId, wiped.scormCloudRegistrationIds)
                : null;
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
            const cloudFailed = scormCloud?.failures.length
                ? ` ${scormCloud.failures.length} SCORM Cloud registration(s) could ` +
                    `not be removed — delete them from the Cloud console: ` +
                    scormCloud.failures.join(', ')
                : '';
            return {
                message: (residual.hasAny
                    ? 'Successfully unassigned course and wiped all learner state (force)'
                    : 'Successfully unassigned course from user') + cloudFailed,
                statusCode: 200,
                data: {
                    wiped: residual.hasAny ? wiped : undefined,
                    scormCloud: scormCloud ?? undefined,
                },
            };
        }
        catch (error) {
            if (error instanceof common_1.HttpException)
                throw error;
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Failed to unassign course from user',
            }, common_1.HttpStatus.FORBIDDEN);
        }
    }
    async toggleCourseStatus(userId, courseId, isActive) {
        try {
            const user = await this.prisma.user.findUnique({
                where: { id: userId },
            });
            if (!user) {
                throw new Error('User not found');
            }
            const course = await this.prisma.course.findUnique({
                where: { id: courseId },
            });
            if (!course) {
                throw new Error('Course not found');
            }
            const userCourse = await this.prisma.userCourse.findFirst({
                where: { userId, courseId },
            });
            if (!userCourse) {
                throw new Error('User is not assigned to this course');
            }
            const isFirstActivation = isActive && !userCourse.isActive && !userCourse.activatedAt;
            await this.prisma.$transaction(async (tx) => {
                await tx.userCourse.update({
                    where: { id: userCourse.id },
                    data: {
                        isActive,
                        ...(isFirstActivation ? { activatedAt: new Date() } : {}),
                    },
                });
                if (isFirstActivation && !userCourse.enrolledVersionId) {
                    await this.courseVersionService.pinEnrollmentToLatest(userCourse.id, tx);
                }
            });
            return {
                message: `Successfully ${isActive ? 'activated' : 'deactivated'} course status for user`,
                statusCode: 200,
                data: {
                    userId,
                    courseId,
                    isActive,
                },
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message ||
                    `Failed to ${isActive ? 'activate' : 'deactivate'} course status`,
            }, common_1.HttpStatus.FORBIDDEN);
        }
    }
    async toggleCoursePaymentStatus(userId, courseId, isPaid) {
        try {
            const user = await this.prisma.user.findUnique({
                where: { id: userId },
            });
            if (!user) {
                throw new Error('User not found');
            }
            const course = await this.prisma.course.findUnique({
                where: { id: courseId },
            });
            if (!course) {
                throw new Error('Course not found');
            }
            const userCourse = await this.prisma.userCourse.findFirst({
                where: { userId, courseId },
            });
            if (!userCourse) {
                throw new Error('User is not assigned to this course');
            }
            await this.prisma.userCourse.update({
                where: { id: userCourse.id },
                data: { isPaid },
            });
            return {
                message: `Successfully ${isPaid ? 'activated' : 'deactivated'} course payment status for user`,
                statusCode: 200,
                data: {
                    userId,
                    courseId,
                    isPaid,
                },
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message ||
                    `Failed to ${isPaid ? 'activate' : 'deactivate'} course payment status`,
            }, common_1.HttpStatus.FORBIDDEN);
        }
    }
    async getAllAssignedCourses(userId, role) {
        try {
            const whereCondition = role === 'user' ? { userId, isActive: true } : { userId };
            const assignedCourses = await this.prisma.userCourse.findMany({
                where: whereCondition,
                include: {
                    course: {
                        include: {
                            category: { select: course_category_service_1.courseCategorySelect },
                            courseForms: {
                                where: { detachedAt: null },
                                include: {
                                    userFormCompletions: {
                                        where: { userId },
                                        select: { isComplete: true, metadata: true },
                                    },
                                },
                            },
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
            const feedbackSubmittedIds = new Set(feedbackSubmissions.map((s) => s.courseId));
            const completedAtByCourse = new Map(completions
                .filter((c) => c.courseCompletedAt)
                .map((c) => [c.courseId, c.courseCompletedAt]));
            const certificateByCourse = new Map(completions.map((c) => [c.courseId, c]));
            const learnerPercentages = await (0, learner_percentage_1.computeLearnerPercentages)(this.prisma, assignedCourses.map((uc) => ({
                userId,
                courseId: uc.courseId,
                enrolledVersionId: uc.enrolledVersionId ?? null,
            })));
            const coursesWithDetails = assignedCourses.map((userCourse) => {
                const { course, isActive, isPaid } = userCourse;
                const attachedForms = (course.courseForms || []).filter((form) => (0, course_form_applicability_1.courseFormAttachedForEnrollment)(form, userCourse.createdAt));
                const isFormRequired = (form) => form.isRequired &&
                    (0, course_form_applicability_1.courseFormAppliesToEnrollment)(form, userCourse.createdAt);
                const listedForms = attachedForms;
                const formStatus = {
                    totalForms: listedForms.length,
                    completedForms: listedForms.filter((form) => form.userFormCompletions?.some((uc) => uc.isComplete)).length,
                    forms: listedForms.map((form) => ({
                        courseFormId: form.id,
                        formId: form.formId,
                        formName: form.formName,
                        isRequired: isFormRequired(form),
                        isComplete: form.userFormCompletions?.some((uc) => uc.isComplete) || false,
                        metadata: form.userFormCompletions?.[0]?.metadata ?? null,
                    })) || [],
                };
                const requiredPolicies = (course.Policy || []).filter((policy) => (0, course_form_applicability_1.policyAppliesToEnrollment)(policy, userCourse.createdAt));
                const itemApplies = (item) => item.isRequired &&
                    (0, course_form_applicability_1.policyItemAppliesToEnrollment)(item, userCourse.createdAt);
                const allRequiredItems = requiredPolicies.flatMap((policy) => policy.items?.filter(itemApplies) || []);
                const allRequiredItemsCompleted = allRequiredItems.every((item) => item.completions?.some((uc) => uc.isComplete));
                const policyComplete = (policy) => (0, policy_completion_1.isPolicyComplete)(Boolean(policy.completions?.some((uc) => uc.isComplete)), (policy.items ?? []).map((item) => ({
                    applies: itemApplies(item),
                    isComplete: Boolean(item.completions?.some((uc) => uc.isComplete)),
                })));
                const listedPolicies = requiredPolicies;
                const policyStatus = {
                    totalPolicies: listedPolicies.length,
                    completedPolicies: listedPolicies.filter(policyComplete).length,
                    policies: listedPolicies.map((policy) => ({
                        policyId: policy.id,
                        title: policy.title,
                        description: policy.description,
                        isComplete: policyComplete(policy),
                        items: policy.items?.map((item) => ({
                            itemId: item.id,
                            title: item.title,
                            description: item.description,
                            link: item.link,
                            isRequired: itemApplies(item),
                            isComplete: item.completions?.some((uc) => uc.isComplete) || false,
                        })) || [],
                    })) || [],
                };
                const learnerProgress = learnerPercentages.get((0, learner_percentage_1.percentageKey)(userId, course.id));
                const sectionsCount = learnerProgress?.denominator ??
                    (course.modules
                        ?.flatMap((module) => module.chapters)
                        ?.reduce((acc, chapter) => acc + chapter._count.sections, 0) ||
                        0);
                const userCourseProgressCount = learnerProgress?.numerator ?? course._count?.UserCourseProgress ?? 0;
                const latestLastSeenSection = course.LastSeenSection?.[0];
                const formsCompleted = attachedForms
                    .filter(isFormRequired)
                    .every((form) => form.userFormCompletions?.some((uc) => uc.isComplete));
                const canAccessPolicies = formsCompleted;
                const registrationGate = (0, advisor_review_metadata_1.evaluateRegistrationAccess)(attachedForms.map((form) => ({
                    formId: form.formId,
                    metadata: form.userFormCompletions?.[0]?.metadata ?? null,
                })));
                const canAccessContent = formsCompleted &&
                    allRequiredItemsCompleted &&
                    !registrationGate.blocked;
                const completedAt = completedAtByCourse.get(course.id);
                const issuedCertificate = certificateByCourse.get(course.id);
                const isFrozen = !!completedAt;
                if (completedAt &&
                    learnerProgress &&
                    learnerProgress.percentage < 100 &&
                    learnerProgress.denominator > 0) {
                    CourseService_1.completionLogger.warn(`Percentage invariant: certified learner ${userId} on course ${course.id} computed ` +
                        `${learnerProgress.numerator}/${learnerProgress.denominator} ` +
                        `(source=${learnerProgress.denominatorSource}); frozen to 100 for display.`);
                }
                let expired = false;
                let expiresAt = null;
                if (completedAt) {
                    expiresAt = (0, course_access_expiry_1.courseAccessExpiresAt)(completedAt, issuedCertificate?.validityDaysAtCompletion, course.validityDays);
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
                    feedbackForm: course.feedbackForm
                        ? {
                            isRequired: course.feedbackForm.isRequired &&
                                (0, feedback_applicability_1.feedbackAppliesToCompletion)(course.feedbackForm.requiredSince, completedAt),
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
                        completedItems: allRequiredItems.filter((item) => item.completions?.some((uc) => uc.isComplete)).length,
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
                            registrationChangesRequestedAt: registrationGate.changesRequestedAt,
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
        }
        catch (error) {
            console.error(error);
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN);
        }
    }
    async getAllAssignedCoursesPublic(userId) {
        try {
            const assignedCourses = await this.prisma.userCourse.findMany({
                where: { userId },
                include: {
                    course: {
                        select: {
                            id: true,
                            title: true,
                            price: true,
                            category: { select: course_category_service_1.courseCategorySelect },
                        },
                    },
                },
            });
            return {
                message: 'Successfully retrieved assigned courses',
                statusCode: 200,
                data: assignedCourses,
            };
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN);
        }
    }
    async updateUserChapterProgress(userId, body, userEmail) {
        try {
            const progressKey = {
                userId,
                courseId: body.courseId,
                chapterId: body.chapterId,
                sectionId: body.sectionId,
            };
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
            if (course.deliveryMode === client_1.CourseDeliveryMode.IMPORTED_SCORM) {
                throw new common_1.ForbiddenException('Imported SCORM courses cannot be completed via native section progress. Finish the package in the SCORM player.');
            }
            if (!chapter) {
                throw new common_1.ForbiddenException('Chapter not found');
            }
            if (chapter.module.courseId !== body.courseId) {
                throw new Error('Chapter does not belong to the specified course');
            }
            if (section?.type === client_1.SectionType.SCORM) {
                throw new common_1.ForbiddenException('SCORM sections cannot be marked complete via native section progress.');
            }
            await (0, chapter_progression_1.assertChapterAccessible)(this.prisma, this.config, userId, body.chapterId, userEmail, { courseId: body.courseId });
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
            }
            catch (error) {
                if (error instanceof client_1.Prisma.PrismaClientKnownRequestError &&
                    error.code === 'P2002') {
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
            await Promise.all([
                this.courseCompletion.checkContentCompletion(userId, body.courseId),
                (0, chapter_progression_1.recordChapterAndModuleCompletionIfNeeded)(this.prisma, userId, body.chapterId, { courseId: body.courseId }),
            ]);
            return {
                message: 'User course progress updated successfully',
                statusCode: 200,
                data: {
                    userCourseProgress,
                },
            };
        }
        catch (error) {
            if (error instanceof common_1.HttpException) {
                throw error;
            }
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async getUserChapterProgress(userId, courseId, chapterId) {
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
            const newSinceCompletion = await this.courseVersionService.summarizeNewSincePinnedVersion(userId, courseId);
            if (curriculum.mode === 'versioned') {
                const found = this.courseVersionService.findVersionChapterBySourceId(curriculum.tree, chapterId);
                if (!found) {
                    throw new common_1.HttpException({ status: common_1.HttpStatus.NOT_FOUND, error: 'Chapter not found' }, common_1.HttpStatus.NOT_FOUND);
                }
                const versionSectionIds = found.chapter.sections.map((s) => s.id);
                const totalSections = versionSectionIds.length;
                const progressSectionIds = new Set(userCourseProgress.map((p) => p.sectionId));
                const completedSections = Math.min(versionSectionIds.filter((id) => progressSectionIds.has(id)).length, totalSections);
                const isFrozen = !!completion?.courseCompletedAt;
                let percentage = 0;
                if (isFrozen) {
                    percentage = 100;
                }
                else if (totalSections > 0) {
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
                    sections: {
                        where: { isArchived: false, isActive: true },
                        select: { id: true },
                    },
                    module: { select: { courseId: true } },
                },
            });
            if (!chapter) {
                throw new common_1.HttpException({ status: common_1.HttpStatus.NOT_FOUND, error: 'Chapter not found' }, common_1.HttpStatus.NOT_FOUND);
            }
            if (chapter.module?.courseId !== courseId) {
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.BAD_REQUEST,
                    error: 'Chapter does not belong to the specified course',
                }, common_1.HttpStatus.BAD_REQUEST);
            }
            const isFrozen = !!completion?.courseCompletedAt;
            const liveSectionIds = chapter.sections.map((s) => s.id);
            const totalSections = liveSectionIds.length;
            const progressedSectionIds = new Set(userCourseProgress.map((p) => p.sectionId));
            const completedSections = liveSectionIds.filter((sid) => progressedSectionIds.has(sid)).length;
            let percentage = 0;
            if (isFrozen) {
                percentage = 100;
            }
            else if (totalSections > 0) {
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async getLastSeenSection(userId, chapterId) {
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
        }
        catch (error) {
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async updateLastSeenSection(userId, chapterId, sectionId, moduleId, courseId, userEmail) {
        try {
            await (0, chapter_progression_1.assertChapterAccessible)(this.prisma, this.config, userId, chapterId, userEmail);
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
        }
        catch (error) {
            if (error instanceof common_1.HttpException) {
                throw error;
            }
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Something went wrong',
            }, common_1.HttpStatus.FORBIDDEN, {
                cause: error,
            });
        }
    }
    async submitCourseFeedback(studentId, courseId, body) {
        return this.feedbackService.submitCourseFeedback(studentId, courseId, body);
    }
    async getCourseFeedbackStatus(studentId, courseId) {
        return this.feedbackService.getCourseFeedbackStatus(studentId, courseId);
    }
    async getCourseFeedbackSubmissions(courseId, adminId) {
        return this.feedbackService.getCourseFeedbackSubmissions(courseId, adminId);
    }
    async resetUserCourseProgress(adminId, userId, courseId) {
        try {
            const admin = await this.prisma.user.findUnique({
                where: { id: adminId },
                select: { role: true },
            });
            if (!admin || admin.role !== 'admin') {
                throw new common_1.ForbiddenException('Only admins can reset course progress');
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
                throw new common_1.BadRequestException('User not found');
            }
            if (!course) {
                throw new common_1.BadRequestException('Course not found');
            }
            if (course.deliveryMode === client_1.CourseDeliveryMode.IMPORTED_SCORM) {
                throw new common_1.HttpException({
                    status: common_1.HttpStatus.CONFLICT,
                    error: 'Cannot reset progress on an imported SCORM course in v1. Cloud registrations are only removed by GDPR purge.',
                }, common_1.HttpStatus.CONFLICT);
            }
            const wiped = await this.prisma.$transaction((tx) => this.wipeUserCourseState(tx, userId, courseId, {
                deleteSectionTimeSpent: false,
                deleteScormRegistrations: false,
            }), { timeout: 15000, maxWait: 5000 });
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
        }
        catch (error) {
            if (error instanceof common_1.HttpException) {
                throw error;
            }
            throw new common_1.HttpException({
                status: common_1.HttpStatus.FORBIDDEN,
                error: error?.message || 'Failed to reset course progress',
            }, common_1.HttpStatus.FORBIDDEN);
        }
    }
};
exports.CourseService = CourseService;
CourseService.completionLogger = new common_1.Logger(CourseService_1.name);
CourseService.SHARED_QUESTION_ASSESSMENTS_CAP = 20;
CourseService.SCORM_PURGE_CONCURRENCY = 8;
CourseService.SCORM_PURGE_BUDGET_MS = 25000;
CourseService.SCORM_TEARDOWN_TX = {
    timeout: 15000,
    maxWait: 4000,
};
CourseService.LEARNER_DELETED_KEYS = [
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
];
CourseService.PARTIAL_SCORM_DELETE_ACTION = 'DELETE_SCORM_COURSE_PARTIAL';
CourseService.COMPLETED_DELETE_ACTIONS = [
    'DELETE_COURSE',
    'DELETE_COURSE_FORCE',
    'DELETE_SCORM_COURSE',
    'DELETE_SCORM_COURSE_FORCE',
];
exports.CourseService = CourseService = CourseService_1 = __decorate([
    (0, common_1.Injectable)(),
    __metadata("design:paramtypes", [prisma_service_1.PrismaService,
        config_1.ConfigService,
        mail_service_1.MailService,
        feedback_service_1.FeedbackService,
        course_version_service_1.CourseVersionService,
        course_completion_service_1.CourseCompletionService,
        notification_service_1.NotificationService,
        scorm_cloud_client_1.ScormCloudClient])
], CourseService);
//# sourceMappingURL=course.service.js.map