import { Prisma, QuestionType } from '@prisma/client';
export type FeedbackEntry = {
    text?: string;
    review?: Record<string, string>;
};
export type QuizFeedback = {
    options?: Record<string, FeedbackEntry>;
    correct?: FeedbackEntry;
    incorrect?: FeedbackEntry;
};
export type ReviewLesson = {
    sectionId: string;
    title: string;
    chapterId: string;
    chapterTitle: string;
    moduleId: string;
};
export type LearnerQuizFeedback = {
    explanations: Array<{
        option: string | null;
        isCorrect: boolean | null;
        text: string | null;
        review: ReviewLesson | null;
    }>;
    selected: string[];
    answerItems: Array<{
        label: string;
        isCorrect: boolean | null;
        key?: string;
    }>;
    guessed: boolean;
};
export declare function isRichTextEmpty(value: string | null | undefined): boolean;
export declare function cleanText(value: unknown, field: string): string | undefined;
export declare function normalizeQuizFeedback(raw: unknown): QuizFeedback | typeof Prisma.DbNull | undefined;
export declare function reviewLinks(feedback: QuizFeedback): Array<{
    courseId: string;
    sectionId: string;
}>;
export declare function filterReviewLinks(feedback: QuizFeedback, keep: (courseId: string, sectionId: string) => boolean): QuizFeedback;
export declare function readQuizFeedback(value: unknown): QuizFeedback;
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
export declare function reviewSectionIdsForCourse(quizFeedback: unknown, courseId: string): string[];
export declare function resolveLearnerFeedback(quiz: GradableQuiz, stored: StoredAnswer, isAnswerCorrect: boolean, courseId: string | null, lessons: Map<string, ReviewLesson>): LearnerQuizFeedback;
export declare function tickedEveryOption(quiz: GradableQuiz, studentAnswer: unknown): boolean;
export declare function answerKeyLabels(quiz: GradableQuiz): string[];
export declare function isStoredAnswerComplete(quiz: {
    type: QuestionType | null;
}, stored: StoredAnswer | null | undefined): boolean;
export {};
