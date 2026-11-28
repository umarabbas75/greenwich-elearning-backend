import { QuestionType } from '@prisma/client';
export declare const QUIZ_QUESTION_TYPES: readonly ["SINGLE_CHOICE", "MULTIPLE_CHOICE", "TRUE_FALSE", "FILL_IN_THE_BLANK", "ORDERING", "MATCHING", "VISUAL_ACTIVITY"];
export type QuizQuestionType = (typeof QUIZ_QUESTION_TYPES)[number];
export declare function visualActivityCorrectIds(content: any): Set<string>;
export declare function calculateAutoScore(type: QuestionType, content: any, answer: any, maxMarks: number): number | null;
export declare function scrambled<T>(list: T[], idOf: (item: T) => string, answer: string[]): T[];
export declare function stripCorrectAnswerFields(content: any): any;
