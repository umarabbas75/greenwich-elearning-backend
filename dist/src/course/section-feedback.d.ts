import { Prisma } from '@prisma/client';
import { type ReviewLesson } from '../quiz/quiz-feedback';
export type SectionFeedbackEntry = {
    text?: string;
    review?: string;
};
export type SectionFeedback = {
    items?: Record<string, SectionFeedbackEntry>;
    correct?: SectionFeedbackEntry;
    incorrect?: SectionFeedbackEntry;
};
export declare const FEEDBACK_SECTION_TYPES: ReadonlySet<string>;
export declare function sectionFeedbackKeys(section: {
    type?: string | null;
    options?: unknown;
    items?: unknown;
    config?: unknown;
}): Set<string>;
export declare function normalizeSectionFeedback(raw: unknown, keys: Set<string>): SectionFeedback | typeof Prisma.DbNull | undefined;
export declare function readSectionFeedback(value: unknown): SectionFeedback;
export declare function sectionReviewIds(feedback: SectionFeedback): string[];
export declare function filterSectionReviews(feedback: SectionFeedback, keep: (sectionId: string) => boolean): SectionFeedback;
export declare function embeddedMcqReviewIds(description: unknown): string[];
export declare function safeEmbeddedMcqReviewIds(description: unknown): string[];
export type SectionReviewLessons = Record<string, ReviewLesson>;
