import {
  Role,
  QuestionType,
  QuestionDifficulty,
  AssessmentMode,
  CertificateIssueMode,
} from '@prisma/client';
import {
  IsEmail,
  IsNotEmpty,
  IsString,
  IsOptional,
  IsArray,
  IsNumber,
  IsEnum,
  IsIn,
  IsBoolean,
  ValidateIf,
  ValidateNested,
  ArrayMaxSize,
  ArrayMinSize,
  IsObject,
  IsInt,
  IsUUID,
  Min,
  Max,
  MinLength,
  MaxLength,
  Length,
  Matches,
  IsDateString,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  QUIZ_QUESTION_TYPES,
  QuizQuestionType,
} from './utils/question-grading';

export class BodyDto {
  @IsString()
  @IsNotEmpty()
  firstName: string;

  @IsString()
  @IsNotEmpty()
  lastName: string;

  @IsEmail()
  @IsNotEmpty()
  @IsOptional()
  email: string;

  @IsString()
  @IsNotEmpty()
  @IsOptional()
  password: string;

  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsString()
  @IsOptional()
  address?: string;

  @IsString()
  @IsNotEmpty()
  role: Role;

  @IsString()
  @IsOptional()
  photo?: string;

  // True when the public signup form created this account (vs an admin). Drives
  // the welcome email + skips the force-password-change-on-first-login gate.
  @IsBoolean()
  @IsOptional()
  selfRegistered?: boolean;
}
export class BodyUpdateDto {
  @IsOptional()
  @IsString()
  firstName?: string;

  @IsOptional()
  @IsString()
  lastName?: string;

  @IsOptional()
  @IsString()
  phone?: string;

  @IsOptional()
  @IsString()
  address?: string;

  @IsOptional()
  @IsString()
  photo?: string;

  @IsOptional()
  @IsString()
  timezone?: string;

  @IsOptional()
  @IsString()
  role?: string;

  @IsOptional()
  @IsString()
  status?: string;
}
/** Admin-only: change a learner/admin login email (PUT /users/:id/email). */
export class AdminChangeUserEmailDto {
  @IsEmail()
  @IsNotEmpty()
  email: string;
}

export class ChangePasswordDto {
  @IsString()
  @IsNotEmpty()
  password: string;

  @IsString()
  @IsNotEmpty()
  oldPassword: string;
}
export class LoginDto {
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @IsString()
  @IsNotEmpty()
  password: string;
}
export class ForceChangePasswordDto {
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @IsString()
  @IsNotEmpty()
  currentPassword: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(8, { message: 'Password must be at least 8 characters' })
  newPassword: string;
}
export class CourseDto {
  @IsNotEmpty()
  @IsString()
  title: string;

  @IsString()
  price: string;

  @IsString()
  @IsOptional()
  duration: string;

  @IsString()
  @IsNotEmpty()
  description: string;

  @IsString()
  @IsOptional()
  assessment: string;
  @IsString()
  @IsNotEmpty()
  image: string;

  @IsString()
  @IsOptional()
  overview: string;

  @IsString()
  @IsOptional()
  syllabusOverview: string;

  @IsString()
  @IsOptional()
  resourcesOverview: string;

  @IsString()
  @IsOptional()
  tutorInfo?: string;

  // Additional fields
  @IsArray()
  @IsOptional()
  assessments: Array<{ file: string; isSeen: boolean }>;

  @IsArray()
  @IsOptional()
  resources: Array<{ file: string; isSeen: boolean }>;

  @IsArray()
  @IsOptional()
  syllabus: Array<{ file: string; isSeen: boolean }>;

  @IsOptional()
  @IsArray()
  courseForms?: Array<{
    value: string;
    label: string;
    isRequired?: boolean; // default true
  }>;

  @IsOptional()
  feedbackForm?: {
    isRequired: boolean;
    formName: string;
    formStructure: any; // The actual form questions/structure
  };

  @IsOptional()
  @IsArray()
  policies?: Array<any>;

  // Days a learner keeps access after completing the course. Optional — when
  // omitted the DB default of 365 (one year) applies.
  @IsOptional()
  @IsInt()
  @Min(1)
  validityDays?: number;

  @IsOptional()
  @IsEnum(CertificateIssueMode)
  certificateIssueMode?: CertificateIssueMode;

  @IsOptional()
  @IsUUID()
  categoryId?: string;
}

export class SetCourseActiveDto {
  @IsBoolean()
  isActive: boolean;
}
// A quiz is either legacy (no `type`: single-correct-answer MCQ via
// `options`/`answer`) or multi-type (`type` + `content`, reusing the
// Assessment feature's 7 auto-gradable question shapes). See
// docs/quiz-question-types-backend-handoff.md.
export class QuizDto {
  @IsNotEmpty()
  @IsString()
  question: string;

  @ValidateIf((o) => !o.type)
  @IsArray()
  @IsNotEmpty()
  options?: string[];

  @ValidateIf((o) => !o.type)
  @IsNotEmpty()
  @IsString()
  answer?: string;

  @IsOptional()
  @IsIn(QUIZ_QUESTION_TYPES)
  type?: QuizQuestionType;

  @ValidateIf((o) => !!o.type)
  @IsObject()
  @IsNotEmpty()
  content?: Record<string, any>;

  /** Developmental feedback — see QuizFeedback in src/quiz/quiz-feedback.ts. */
  @IsOptional()
  @IsObject()
  feedback?: Record<string, any> | null;
}
export class UpdateQuizDto {
  @IsString()
  @IsOptional()
  question?: string;

  @IsArray()
  @IsOptional()
  options?: string[];

  @IsOptional()
  @IsString()
  answer?: string;

  @IsOptional()
  @IsIn(QUIZ_QUESTION_TYPES)
  type?: QuizQuestionType;

  @IsOptional()
  @IsObject()
  content?: Record<string, any>;

  /** Developmental feedback — see QuizFeedback in src/quiz/quiz-feedback.ts.
   *  null clears it; omitted leaves it unchanged. */
  @IsOptional()
  @IsObject()
  feedback?: Record<string, any> | null;
}
export class AssignQuizDto {
  @IsString()
  @IsNotEmpty()
  chapterId: string;

  @IsString()
  @IsNotEmpty()
  quizId: string;
}
export class BulkAssignQuizDto {
  @IsString()
  @IsNotEmpty()
  chapterId: string;

  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  quizIds: string[];
}
export class UpdateCourseDto {
  @IsOptional()
  @IsString()
  title?: string;

  @IsOptional()
  @IsString()
  pdfFile?: string;

  @IsOptional()
  @IsString()
  price?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  assessment?: string;

  @IsOptional()
  @IsString()
  image?: string;

  @IsOptional()
  @IsString()
  overview?: string;

  @IsOptional()
  @IsString()
  tutorInfo?: string;

  @IsOptional()
  @IsArray()
  courseForms?: Array<{
    value: string;
    label: string;
    isRequired?: boolean; // default true
  }>;

  @IsOptional()
  feedbackForm?: {
    isRequired: boolean;
    formName: string;
    formStructure: any; // The actual form questions/structure
  };

  @IsOptional()
  @IsArray()
  policies?: Array<any>;

  // Days a learner keeps access after completing the course. Omit to leave the
  // existing value unchanged.
  @IsOptional()
  @IsInt()
  @Min(1)
  validityDays?: number;

  @IsOptional()
  @IsEnum(CertificateIssueMode)
  certificateIssueMode?: CertificateIssueMode;

  /** Set to move the course. Null clears the category. Omit to leave it. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  categoryId?: string | null;
}

export class CreateCourseCategoryDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  slug?: string;

  @IsOptional()
  @IsInt()
  sortOrder?: number;
}

export class UpdateCourseCategoryDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  description?: string | null;

  @IsOptional()
  @IsString()
  slug?: string;

  @IsOptional()
  @IsInt()
  sortOrder?: number;
}

export class AssignCourseCategoryDto {
  /** Null removes the course from its category. */
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  categoryId: string | null;
}

export class UpdateCourseProgress {
  @IsString()
  @IsNotEmpty()
  courseId: string;
  @IsString()
  @IsNotEmpty()
  chapterId: string;
  @IsString()
  @IsNotEmpty()
  sectionId: string;
}

/** Body for `POST /courses/markFormComplete` (student course requirement forms). */
export class MarkFormCompleteDto {
  @IsString()
  @IsNotEmpty()
  courseId: string;

  @IsString()
  @IsNotEmpty()
  formId: string;

  @IsString()
  @IsNotEmpty()
  courseFormId: string;

  @IsOptional()
  @IsObject()
  metaData?: Record<string, unknown>;

  /**
   * Resubmitting a registration the advisor sent back: the request being
   * answered (`changesRequested.requestedAt`). If the advisor has updated the
   * request since, the submit is refused with 409. Older clients omit it.
   */
  @IsOptional()
  @IsDateString()
  changesRequestedAt?: string;
}

/** Body for `POST /courses/updateFormMetadata` (admin advisor review of a v2 registration form). */
export class UpdateFormMetadataDto {
  @IsString()
  @IsNotEmpty()
  courseId: string;

  @IsString()
  @IsNotEmpty()
  formId: string;

  @IsString()
  @IsNotEmpty()
  courseFormId: string;

  /** Learner whose stored submission is being reviewed. Required to identify the row. */
  @IsString()
  @IsNotEmpty()
  userId: string;

  @IsObject()
  metaData: Record<string, unknown>;

  /**
   * `completedAt` of the submission the advisor was looking at (null while it
   * is sent back). When sent, a mismatch means the learner resubmitted since
   * and the save is refused with 409. Older clients omit it.
   */
  @IsOptional()
  @IsDateString()
  submissionCompletedAt?: string | null;
}

/** Body for `POST /courses/requestFormChanges` (admin sends a v2 registration back to the learner). */
export class RequestFormChangesDto {
  @IsString()
  @IsNotEmpty()
  courseId: string;

  @IsString()
  @IsNotEmpty()
  formId: string;

  @IsString()
  @IsNotEmpty()
  courseFormId: string;

  /** Learner whose submission is sent back. */
  @IsString()
  @IsNotEmpty()
  userId: string;

  /** What the learner has to change. Shown to them on the form and in the email. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  comments: string;

  /** Same meaning as on UpdateFormMetadataDto. */
  @IsOptional()
  @IsDateString()
  submissionCompletedAt?: string | null;
}

export class AssignCourseDto {
  @IsString()
  @IsNotEmpty()
  userId: string;

  @IsString()
  @IsNotEmpty()
  courseId: string;

  @IsString()
  @IsNotEmpty()
  @IsOptional()
  chapterId: string;
}
export class ModuleDto {
  @IsNotEmpty()
  @IsString()
  title: string;

  @IsString()
  @IsNotEmpty()
  description: string;

  @IsString()
  @IsNotEmpty()
  id: string;

  @IsString()
  @IsOptional()
  pdfFile: string;
}
export class ParamsDto {
  @IsString()
  @IsNotEmpty()
  id: string;
}
export class ParamsDto1 {
  @IsString()
  @IsNotEmpty()
  id: string;

  @IsString()
  @IsNotEmpty()
  courseId: string;
}

// Legacy submissions send `answer` (a plain string, matched against the
// quiz's single correct answer). Multi-type submissions send `studentAnswer`
// instead (the polymorphic per-type shape). The service re-checks which one
// applies against the target quiz's own `type` rather than trusting whichever
// field the client sent.
export class CheckQuiz {
  @IsString()
  @IsNotEmpty()
  quizId: string;
  @IsString()
  @IsNotEmpty()
  chapterId: string;

  @ValidateIf((o) => o.studentAnswer === undefined)
  @IsString()
  @IsNotEmpty()
  answer?: string;

  @ValidateIf((o) => o.answer === undefined)
  @IsObject()
  @IsNotEmpty()
  studentAnswer?: Record<string, any>;

  @IsOptional()
  @IsBoolean()
  isAnswered?: boolean;
}

export class GetUpdateLastSeen {
  @IsString()
  @IsNotEmpty()
  userId: string;
  @IsString()
  @IsNotEmpty()
  chapterId: string;
}
export class UpdateLastSeen {
  @IsString()
  @IsNotEmpty()
  chapterId: string;
  @IsString()
  @IsNotEmpty()
  sectionId: string;
}
export interface ResponseDto {
  message: string;
  statusCode: number;
  data: object | object[];
  /** Present on paginated admin list endpoints. */
  total?: number;
  /** Set when a structural edit auto-published a new course version. */
  publishedVersion?: { versionNumber: number; versionId: string };
  /**
   * Set on delete/unassign endpoints for versioned entities (module, chapter,
   * section, quiz). Tells the admin whether the row was truly deleted or
   * archived (kept as content source for pinned learners on referencing
   * versions). Paired with `stillServedTo` and `versionsReferencing`.
   */
  outcome?: 'deleted' | 'archived' | 'unassigned';
  /**
   * When `outcome === 'archived'`, the number of active enrollments still
   * pinned to a version that references the archived row. 0 when nothing is
   * pinned to a referencing version, or when the row was truly deleted.
   */
  stillServedTo?: number;
  /**
   * When `outcome === 'archived'`, the list of versions that still reference
   * the archived row and how many enrollments each holds. Sorted by
   * versionNumber descending. Empty on true deletes.
   */
  versionsReferencing?: Array<{
    versionId: string;
    versionNumber: number;
    status: string;
    enrollmentCount: number;
  }>;
}

// Section DTOs
export enum SectionType {
  DEFAULT = 'DEFAULT',
  MATCH_AND_LEARN = 'MATCH_AND_LEARN',
  VISUAL_ACTIVITY = 'VISUAL_ACTIVITY',
  ORDERING = 'ORDERING',
  MATCHING = 'MATCHING',
  FLASHCARDS = 'FLASHCARDS',
}

export enum FlashcardLayout {
  GRID = 'grid',
  SINGLE = 'single',
}

export class CreateSectionDto {
  @IsString()
  @IsNotEmpty()
  title: string;

  @IsString()
  @IsNotEmpty()
  description: string;

  @IsString()
  @IsOptional()
  shortDescription?: string;

  @IsEnum(SectionType)
  @IsOptional()
  type?: SectionType = SectionType.DEFAULT;

  @IsString()
  @IsNotEmpty()
  chapterId: string;

  @IsString()
  @IsOptional()
  moduleId?: string;

  @IsNumber()
  @IsOptional()
  orderIndex?: number; // Order within chapter (1, 2, 3, etc.)
}

export class MatchAndLearnItemDto {
  @IsString()
  @IsNotEmpty()
  id: string;

  @IsString()
  @IsNotEmpty()
  name: string;

  @IsString()
  @IsNotEmpty()
  correctCategory: string;
}

export class CreateMatchAndLearnSectionDto extends CreateSectionDto {
  @IsString()
  @IsNotEmpty()
  itemLabel: string;

  @IsString()
  @IsNotEmpty()
  categoryLabel: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => MatchAndLearnItemDto)
  @IsNotEmpty()
  items: MatchAndLearnItemDto[];

  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  categories?: string[];

  @IsNumber()
  @IsOptional()
  maxPerCategory?: number;

  @IsBoolean()
  @IsOptional()
  isActive?: boolean;
}

export class UpdateSectionDto {
  @IsEnum(SectionType)
  @IsOptional()
  type?: SectionType;

  @IsString()
  @IsOptional()
  title?: string;

  @IsString()
  @IsOptional()
  description?: string;

  @IsString()
  @IsOptional()
  shortDescription?: string;

  @IsString()
  @IsOptional()
  chapterId?: string;

  @IsString()
  @IsOptional()
  moduleId?: string;

  @IsNumber()
  @IsOptional()
  orderIndex?: number; // Order within chapter (1, 2, 3, etc.)
}

export class UpdateMatchAndLearnSectionDto extends UpdateSectionDto {
  @IsString()
  @IsOptional()
  itemLabel?: string;

  @IsString()
  @IsOptional()
  categoryLabel?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => MatchAndLearnItemDto)
  @IsOptional()
  items?: MatchAndLearnItemDto[];

  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  categories?: string[];

  @IsNumber()
  @IsOptional()
  maxPerCategory?: number;

  @IsBoolean()
  @IsOptional()
  isActive?: boolean;
}

// Visual Activity DTOs
export class VisualActivityOptionDto {
  @IsString()
  @IsNotEmpty()
  id: string;

  @IsString()
  @IsNotEmpty()
  text: string;

  @IsBoolean()
  @IsNotEmpty()
  isCorrect: boolean;
}

export class CreateVisualActivitySectionDto extends CreateSectionDto {
  @IsString()
  @IsNotEmpty()
  questionText: string;

  @IsString()
  @IsOptional()
  imageUrl?: string;

  @IsBoolean()
  @IsOptional()
  allowMultipleSelection?: boolean;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => VisualActivityOptionDto)
  @IsNotEmpty()
  @ArrayMinSize(2, { message: 'At least 2 options are required' })
  options: VisualActivityOptionDto[];
}

export class UpdateVisualActivitySectionDto extends UpdateSectionDto {
  @IsString()
  @IsOptional()
  questionText?: string;

  @IsString()
  @IsOptional()
  imageUrl?: string;

  @IsBoolean()
  @IsOptional()
  allowMultipleSelection?: boolean;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => VisualActivityOptionDto)
  @IsOptional()
  @ArrayMinSize(2, { message: 'At least 2 options are required' })
  options?: VisualActivityOptionDto[];
}

export class OrderingItemDto {
  @IsString()
  @IsNotEmpty()
  id: string;

  @IsString()
  @IsNotEmpty()
  text: string;
}

export class CreateOrderingSectionDto extends CreateSectionDto {
  @IsEnum(SectionType)
  type: SectionType.ORDERING;

  @IsString()
  @IsOptional()
  questionText?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OrderingItemDto)
  @ArrayMinSize(2, { message: 'At least 2 items are required' })
  items: OrderingItemDto[];

  @IsArray()
  @IsString({ each: true })
  @ArrayMinSize(2)
  correctOrder: string[];
}

export class UpdateOrderingSectionDto extends UpdateSectionDto {
  @IsString()
  @IsOptional()
  questionText?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OrderingItemDto)
  @IsOptional()
  items?: OrderingItemDto[];

  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  correctOrder?: string[];
}

export class MatchingPairDto {
  @IsString()
  @IsNotEmpty()
  id: string;

  @IsString()
  @IsNotEmpty()
  left: string;

  @IsString()
  @IsNotEmpty()
  right: string;
}

export class CreateMatchingSectionDto extends CreateSectionDto {
  @IsEnum(SectionType)
  type: SectionType.MATCHING;

  @IsString()
  @IsOptional()
  questionText?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => MatchingPairDto)
  @ArrayMinSize(2, { message: 'At least 2 pairs are required' })
  pairs: MatchingPairDto[];
}

export class UpdateMatchingSectionDto extends UpdateSectionDto {
  @IsString()
  @IsOptional()
  questionText?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => MatchingPairDto)
  @IsOptional()
  @ArrayMinSize(2)
  pairs?: MatchingPairDto[];
}

export class FlashcardFaceDto {
  @IsString()
  @IsOptional()
  text?: string;

  @IsString()
  @IsOptional()
  imageUrl?: string;
}

export class FlashcardDto {
  @IsString()
  @IsNotEmpty()
  id: string;

  @ValidateNested()
  @Type(() => FlashcardFaceDto)
  front: FlashcardFaceDto;

  @ValidateNested()
  @Type(() => FlashcardFaceDto)
  back: FlashcardFaceDto;
}

export class CreateFlashcardsSectionDto extends CreateSectionDto {
  @IsEnum(SectionType)
  type: SectionType.FLASHCARDS;

  @IsEnum(FlashcardLayout)
  @IsOptional()
  layout?: FlashcardLayout;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FlashcardDto)
  @ArrayMinSize(1, { message: 'At least 1 flashcard is required' })
  cards: FlashcardDto[];
}

export class UpdateFlashcardsSectionDto extends UpdateSectionDto {
  @IsEnum(FlashcardLayout)
  @IsOptional()
  layout?: FlashcardLayout;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FlashcardDto)
  @IsOptional()
  @ArrayMinSize(1, { message: 'At least 1 flashcard is required' })
  cards?: FlashcardDto[];
}

// Bulk update orderIndex DTO
export class SectionOrderItemDto {
  @IsString()
  @IsNotEmpty()
  id: string;

  @IsNumber()
  @IsNotEmpty()
  orderIndex: number;
}

export class UpdateSectionOrderDto {
  @IsString()
  @IsNotEmpty()
  chapterId: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SectionOrderItemDto)
  @IsNotEmpty()
  sections: SectionOrderItemDto[];
}

export class QuizOrderItemDto {
  @IsString()
  @IsNotEmpty()
  id: string;

  @IsNumber()
  @IsNotEmpty()
  orderIndex: number;
}

export class UpdateChapterQuizOrderDto {
  @IsString()
  @IsNotEmpty()
  chapterId: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => QuizOrderItemDto)
  @ArrayMinSize(1)
  quizzes: QuizOrderItemDto[];
}

// ─────────────────────────────────────────────────────────────────────────────
// ASSESSMENT FEATURE DTOs
// ─────────────────────────────────────────────────────────────────────────────

// --- Question Bank ---

export class CreateQuestionCategoryDto {
  @IsString()
  @IsNotEmpty()
  courseId: string;

  @IsString()
  @IsNotEmpty()
  name: string;
}

export class UpdateQuestionCategoryDto {
  @IsString()
  @IsNotEmpty()
  name: string;
}

export class CreateQuestionDto {
  @IsString()
  @IsNotEmpty()
  courseId: string;

  @IsString()
  @IsNotEmpty()
  categoryId: string;

  @IsEnum(QuestionType)
  type: QuestionType;

  @IsEnum(QuestionDifficulty)
  difficulty: QuestionDifficulty;

  @IsString()
  @IsNotEmpty()
  text: string;

  @IsOptional()
  @IsString()
  imageUrl?: string;

  @IsObject()
  @IsNotEmpty()
  content: Record<string, any>;

  @IsNumber()
  @Min(0)
  maxMarks: number;
}

export class UpdateQuestionDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  categoryId?: string;

  @IsOptional()
  @IsEnum(QuestionType)
  type?: QuestionType;

  @IsOptional()
  @IsEnum(QuestionDifficulty)
  difficulty?: QuestionDifficulty;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  text?: string;

  @IsOptional()
  @IsString()
  imageUrl?: string;

  @IsOptional()
  @IsObject()
  content?: Record<string, any>;

  @IsOptional()
  @IsNumber()
  @Min(0)
  maxMarks?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

// --- Assessment Management ---

export class AutoConfigCategoryDto {
  @IsString()
  @IsNotEmpty()
  categoryId: string;

  @IsNumber()
  @Min(1)
  count: number;
}

export class AutoConfigDifficultyDto {
  @IsEnum(QuestionDifficulty)
  difficulty: QuestionDifficulty;

  @IsNumber()
  @Min(1)
  count: number;
}

export class AssessmentAutoConfigDto {
  @IsNumber()
  @Min(1)
  totalQuestions: number;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AutoConfigCategoryDto)
  byCategory: AutoConfigCategoryDto[];

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AutoConfigDifficultyDto)
  byDifficulty: AutoConfigDifficultyDto[];
}

export class CreateAssessmentDto {
  @IsString()
  @IsNotEmpty()
  courseId: string;

  @IsString()
  @IsNotEmpty()
  title: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsEnum(AssessmentMode)
  mode: AssessmentMode;

  @IsNumber()
  @Min(1)
  @Max(100)
  passingPercentage: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  timeLimitMinutes?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  maxAttempts?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => AssessmentAutoConfigDto)
  autoConfig?: AssessmentAutoConfigDto;
}

export class UpdateAssessmentDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  title?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(100)
  passingPercentage?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  timeLimitMinutes?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  maxAttempts?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => AssessmentAutoConfigDto)
  autoConfig?: AssessmentAutoConfigDto;
}

// --- Manual Assessment Question Roster ---

export class AddAssessmentQuestionDto {
  @IsString()
  @IsNotEmpty()
  questionId: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  orderIndex?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  marksOverride?: number;
}

export class ReorderQuestionItemDto {
  @IsString()
  @IsNotEmpty()
  questionId: string;

  @IsNumber()
  @Min(0)
  orderIndex: number;
}

export class ReorderAssessmentQuestionsDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ReorderQuestionItemDto)
  @ArrayMinSize(1)
  questions: ReorderQuestionItemDto[];
}

// --- Student Flow ---

export class StartAttemptDto {
  @IsString()
  @IsNotEmpty()
  assessmentId: string;
}

export class AnswerItemDto {
  @IsString()
  @IsNotEmpty()
  snapshotId: string;

  @IsNotEmpty()
  studentAnswer: Record<string, any>;
}

/**
 * Final submit. Answers already saved through PATCH .../answers are graded too,
 * so `answers` only needs whatever changed since the last save (or nothing).
 */
export class SubmitAttemptDto {
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AnswerItemDto)
  answers?: AnswerItemDto[];
}

/** Autosave while the attempt is in progress. Only the changed answers. */
export class SaveAttemptAnswersDto {
  @IsArray()
  @ValidateNested({ each: true })
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @Type(() => AnswerItemDto)
  answers: AnswerItemDto[];
}

// --- Admin Grading ---

export class QuestionScoreDto {
  @IsString()
  @IsNotEmpty()
  snapshotId: string;

  @IsNumber()
  @Min(0)
  adminScore: number;

  @IsOptional()
  @IsString()
  adminFeedback?: string;
}

export class GradeAttemptDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => QuestionScoreDto)
  @ArrayMinSize(1)
  scores: QuestionScoreDto[];
}

export class SetCertificateDto {
  @IsString()
  @IsNotEmpty()
  certificateUrl: string;
}

/** Admin/testing: wipe a learner's progress for one course (keeps enrollment). */
export class ResetUserCourseProgressDto {
  @IsString()
  @IsNotEmpty()
  userId: string;

  @IsString()
  @IsNotEmpty()
  courseId: string;
}

// ── Forgot-password flow ─────────────────────────────────────────────────────

/** Step 1: request an OTP. Always responds 200 (no account enumeration). */
export class ForgotPasswordRequestDto {
  @IsEmail()
  @IsNotEmpty()
  email: string;
}

/** Step 1b: resend the OTP for an in-progress reset (rate-limited). */
export class ForgotPasswordResendDto {
  @IsEmail()
  @IsNotEmpty()
  email: string;
}

/** Step 2: verify the 6-digit OTP. Returns a one-time reset token on success. */
export class VerifyOtpDto {
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @IsString()
  @IsNotEmpty()
  @Length(6, 6, { message: 'OTP must be exactly 6 digits' })
  @Matches(/^[0-9]{6}$/, { message: 'OTP must be 6 digits' })
  otp: string;
}

/** Step 3: set the new password using the reset token from step 2. */
export class ResetPasswordDto {
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @IsString()
  @IsNotEmpty()
  resetToken: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(8, { message: 'Password must be at least 8 characters' })
  newPassword: string;
}

// ── Platform tracking ────────────────────────────────────────────────────────

/**
 * A single time-tracking heartbeat: "this lesson tab is visible", idle included.
 * Sent by the FE every ~30s while a section is on screen. A hidden tab does not
 * ping. The backend resolves chapter/module/course from the section, so the FE
 * only sends the id.
 */
export class TrackingHeartbeatDto {
  @IsString()
  @IsNotEmpty()
  sectionId: string;

  /**
   * Visible seconds the client measured since its LAST successful ping,
   * including idle. Hidden-tab time is not included. The field name is
   * historical. The server credits min(activeSeconds, serverGap, perPingCap)
   * — so this can never inflate the total beyond real elapsed server time.
   * Omit on old clients (gap-rejection fallback applies).
   */
  @IsOptional()
  @IsNumber()
  @Min(0)
  activeSeconds?: number;

  /** The client's ping cadence in seconds (used to size the per-ping cap). */
  @IsOptional()
  @IsNumber()
  @Min(0)
  intervalSeconds?: number;
}

/** Interactive section verify/check — increments aggregate attempt counter. */
export class SectionAttemptDto {
  @IsString()
  @IsNotEmpty()
  sectionId: string;

  @IsBoolean()
  isCorrect: boolean;
}
