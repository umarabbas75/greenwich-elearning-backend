import { Role, QuestionType, QuestionDifficulty, AssessmentMode, CertificateIssueMode } from '@prisma/client';
import { QuizQuestionType } from './utils/question-grading';
export declare class BodyDto {
    firstName: string;
    lastName: string;
    email: string;
    password: string;
    phone: string;
    address?: string;
    role: Role;
    photo?: string;
    selfRegistered?: boolean;
}
export declare class BodyUpdateDto {
    firstName?: string;
    lastName?: string;
    phone?: string;
    address?: string;
    photo?: string;
    timezone?: string;
    role?: string;
    status?: string;
}
export declare class AdminChangeUserEmailDto {
    email: string;
}
export declare class ChangePasswordDto {
    password: string;
    oldPassword: string;
}
export declare class LoginDto {
    email: string;
    password: string;
}
export declare class ForceChangePasswordDto {
    email: string;
    currentPassword: string;
    newPassword: string;
}
export declare class CourseDto {
    title: string;
    price: string;
    duration: string;
    description: string;
    assessment: string;
    image: string;
    overview: string;
    syllabusOverview: string;
    resourcesOverview: string;
    tutorInfo?: string;
    assessments: Array<{
        file: string;
        isSeen: boolean;
    }>;
    resources: Array<{
        file: string;
        isSeen: boolean;
    }>;
    syllabus: Array<{
        file: string;
        isSeen: boolean;
    }>;
    courseForms?: Array<{
        value: string;
        label: string;
        isRequired?: boolean;
    }>;
    feedbackForm?: {
        isRequired: boolean;
        formName: string;
        formStructure: any;
    };
    policies?: Array<any>;
    validityDays?: number;
    certificateIssueMode?: CertificateIssueMode;
    categoryId?: string;
}
export declare class SetCourseActiveDto {
    isActive: boolean;
}
export declare class QuizDto {
    question: string;
    options?: string[];
    answer?: string;
    type?: QuizQuestionType;
    content?: Record<string, any>;
    feedback?: Record<string, any> | null;
}
export declare class UpdateQuizDto {
    question?: string;
    options?: string[];
    answer?: string;
    type?: QuizQuestionType;
    content?: Record<string, any>;
    feedback?: Record<string, any> | null;
}
export declare class AssignQuizDto {
    chapterId: string;
    quizId: string;
}
export declare class BulkAssignQuizDto {
    chapterId: string;
    quizIds: string[];
}
export declare class UpdateCourseDto {
    title?: string;
    pdfFile?: string;
    price?: string;
    description?: string;
    assessment?: string;
    image?: string;
    overview?: string;
    tutorInfo?: string;
    courseForms?: Array<{
        value: string;
        label: string;
        isRequired?: boolean;
    }>;
    feedbackForm?: {
        isRequired: boolean;
        formName: string;
        formStructure: any;
    };
    policies?: Array<any>;
    validityDays?: number;
    certificateIssueMode?: CertificateIssueMode;
    categoryId?: string | null;
}
export declare class CreateCourseCategoryDto {
    name: string;
    description?: string;
    slug?: string;
    sortOrder?: number;
}
export declare class UpdateCourseCategoryDto {
    name?: string;
    description?: string | null;
    slug?: string;
    sortOrder?: number;
}
export declare class AssignCourseCategoryDto {
    categoryId: string | null;
}
export declare class UpdateCourseProgress {
    courseId: string;
    chapterId: string;
    sectionId: string;
}
export declare class MarkFormCompleteDto {
    courseId: string;
    formId: string;
    courseFormId: string;
    metaData?: Record<string, unknown>;
    changesRequestedAt?: string;
}
export declare class UpdateFormMetadataDto {
    courseId: string;
    formId: string;
    courseFormId: string;
    userId: string;
    metaData: Record<string, unknown>;
    submissionCompletedAt?: string | null;
}
export declare class RequestFormChangesDto {
    courseId: string;
    formId: string;
    courseFormId: string;
    userId: string;
    comments: string;
    submissionCompletedAt?: string | null;
}
export declare class AssignCourseDto {
    userId: string;
    courseId: string;
    chapterId: string;
}
export declare class ModuleDto {
    title: string;
    description: string;
    id: string;
    pdfFile: string;
}
export declare class ParamsDto {
    id: string;
}
export declare class ParamsDto1 {
    id: string;
    courseId: string;
}
export declare class CheckQuiz {
    quizId: string;
    chapterId: string;
    answer?: string;
    studentAnswer?: Record<string, any>;
    isAnswered?: boolean;
}
export declare class GetUpdateLastSeen {
    userId: string;
    chapterId: string;
}
export declare class UpdateLastSeen {
    chapterId: string;
    sectionId: string;
}
export interface ResponseDto {
    message: string;
    statusCode: number;
    data: object | object[];
    total?: number;
    publishedVersion?: {
        versionNumber: number;
        versionId: string;
    };
    outcome?: 'deleted' | 'archived' | 'unassigned';
    stillServedTo?: number;
    versionsReferencing?: Array<{
        versionId: string;
        versionNumber: number;
        status: string;
        enrollmentCount: number;
    }>;
}
export declare enum SectionType {
    DEFAULT = "DEFAULT",
    MATCH_AND_LEARN = "MATCH_AND_LEARN",
    VISUAL_ACTIVITY = "VISUAL_ACTIVITY",
    ORDERING = "ORDERING",
    MATCHING = "MATCHING",
    FLASHCARDS = "FLASHCARDS"
}
export declare enum FlashcardLayout {
    GRID = "grid",
    SINGLE = "single"
}
export declare class CreateSectionDto {
    title: string;
    description: string;
    shortDescription?: string;
    type?: SectionType;
    chapterId: string;
    moduleId?: string;
    orderIndex?: number;
}
export declare class MatchAndLearnItemDto {
    id: string;
    name: string;
    correctCategory: string;
}
export declare class CreateMatchAndLearnSectionDto extends CreateSectionDto {
    itemLabel: string;
    categoryLabel: string;
    items: MatchAndLearnItemDto[];
    categories?: string[];
    maxPerCategory?: number;
    isActive?: boolean;
}
export declare class UpdateSectionDto {
    type?: SectionType;
    title?: string;
    description?: string;
    shortDescription?: string;
    chapterId?: string;
    moduleId?: string;
    orderIndex?: number;
}
export declare class UpdateMatchAndLearnSectionDto extends UpdateSectionDto {
    itemLabel?: string;
    categoryLabel?: string;
    items?: MatchAndLearnItemDto[];
    categories?: string[];
    maxPerCategory?: number;
    isActive?: boolean;
}
export declare class VisualActivityOptionDto {
    id: string;
    text: string;
    isCorrect: boolean;
}
export declare class CreateVisualActivitySectionDto extends CreateSectionDto {
    questionText: string;
    imageUrl?: string;
    allowMultipleSelection?: boolean;
    options: VisualActivityOptionDto[];
}
export declare class UpdateVisualActivitySectionDto extends UpdateSectionDto {
    questionText?: string;
    imageUrl?: string;
    allowMultipleSelection?: boolean;
    options?: VisualActivityOptionDto[];
}
export declare class OrderingItemDto {
    id: string;
    text: string;
}
export declare class CreateOrderingSectionDto extends CreateSectionDto {
    type: SectionType.ORDERING;
    questionText?: string;
    items: OrderingItemDto[];
    correctOrder: string[];
}
export declare class UpdateOrderingSectionDto extends UpdateSectionDto {
    questionText?: string;
    items?: OrderingItemDto[];
    correctOrder?: string[];
}
export declare class MatchingPairDto {
    id: string;
    left: string;
    right: string;
}
export declare class CreateMatchingSectionDto extends CreateSectionDto {
    type: SectionType.MATCHING;
    questionText?: string;
    pairs: MatchingPairDto[];
}
export declare class UpdateMatchingSectionDto extends UpdateSectionDto {
    questionText?: string;
    pairs?: MatchingPairDto[];
}
export declare class FlashcardFaceDto {
    text?: string;
    imageUrl?: string;
}
export declare class FlashcardDto {
    id: string;
    front: FlashcardFaceDto;
    back: FlashcardFaceDto;
}
export declare class CreateFlashcardsSectionDto extends CreateSectionDto {
    type: SectionType.FLASHCARDS;
    layout?: FlashcardLayout;
    cards: FlashcardDto[];
}
export declare class UpdateFlashcardsSectionDto extends UpdateSectionDto {
    layout?: FlashcardLayout;
    cards?: FlashcardDto[];
}
export declare class SectionOrderItemDto {
    id: string;
    orderIndex: number;
}
export declare class UpdateSectionOrderDto {
    chapterId: string;
    sections: SectionOrderItemDto[];
}
export declare class QuizOrderItemDto {
    id: string;
    orderIndex: number;
}
export declare class UpdateChapterQuizOrderDto {
    chapterId: string;
    quizzes: QuizOrderItemDto[];
}
export declare class CreateQuestionCategoryDto {
    courseId: string;
    name: string;
}
export declare class UpdateQuestionCategoryDto {
    name: string;
}
export declare class CreateQuestionDto {
    courseId: string;
    categoryId: string;
    type: QuestionType;
    difficulty: QuestionDifficulty;
    text: string;
    imageUrl?: string;
    content: Record<string, any>;
    maxMarks: number;
}
export declare class UpdateQuestionDto {
    categoryId?: string;
    type?: QuestionType;
    difficulty?: QuestionDifficulty;
    text?: string;
    imageUrl?: string;
    content?: Record<string, any>;
    maxMarks?: number;
    isActive?: boolean;
}
export declare class AutoConfigCategoryDto {
    categoryId: string;
    count: number;
}
export declare class AutoConfigDifficultyDto {
    difficulty: QuestionDifficulty;
    count: number;
}
export declare class AssessmentAutoConfigDto {
    totalQuestions: number;
    byCategory: AutoConfigCategoryDto[];
    byDifficulty: AutoConfigDifficultyDto[];
}
export declare class CreateAssessmentDto {
    courseId: string;
    title: string;
    description?: string;
    mode: AssessmentMode;
    passingPercentage: number;
    timeLimitMinutes?: number;
    maxAttempts?: number;
    autoConfig?: AssessmentAutoConfigDto;
}
export declare class UpdateAssessmentDto {
    title?: string;
    description?: string;
    passingPercentage?: number;
    timeLimitMinutes?: number;
    maxAttempts?: number;
    autoConfig?: AssessmentAutoConfigDto;
}
export declare class AddAssessmentQuestionDto {
    questionId: string;
    orderIndex?: number;
    marksOverride?: number;
}
export declare class ReorderQuestionItemDto {
    questionId: string;
    orderIndex: number;
}
export declare class ReorderAssessmentQuestionsDto {
    questions: ReorderQuestionItemDto[];
}
export declare class StartAttemptDto {
    assessmentId: string;
}
export declare class AnswerItemDto {
    snapshotId: string;
    studentAnswer: Record<string, any>;
}
export declare class SubmitAttemptDto {
    answers?: AnswerItemDto[];
}
export declare class SaveAttemptAnswersDto {
    answers: AnswerItemDto[];
}
export declare class QuestionScoreDto {
    snapshotId: string;
    adminScore: number;
    adminFeedback?: string;
}
export declare class GradeAttemptDto {
    scores: QuestionScoreDto[];
}
export declare class SetCertificateDto {
    certificateUrl: string;
}
export declare class ResetUserCourseProgressDto {
    userId: string;
    courseId: string;
}
export declare class ForgotPasswordRequestDto {
    email: string;
}
export declare class ForgotPasswordResendDto {
    email: string;
}
export declare class VerifyOtpDto {
    email: string;
    otp: string;
}
export declare class ResetPasswordDto {
    email: string;
    resetToken: string;
    newPassword: string;
}
export declare class TrackingHeartbeatDto {
    sectionId: string;
    activeSeconds?: number;
    intervalSeconds?: number;
}
export declare class SectionAttemptDto {
    sectionId: string;
    isCorrect: boolean;
}
