"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isStoredAnswerComplete = exports.answerKeyLabels = exports.tickedEveryOption = exports.resolveLearnerFeedback = exports.reviewSectionIdsForCourse = exports.readQuizFeedback = exports.filterReviewLinks = exports.reviewLinks = exports.normalizeQuizFeedback = exports.cleanText = exports.isRichTextEmpty = void 0;
const common_1 = require("@nestjs/common");
const client_1 = require("@prisma/client");
const question_grading_1 = require("../utils/question-grading");
const reject_inline_base64_1 = require("../utils/reject-inline-base64");
const MAX_TEXT = 100000;
const MAX_KEY = 1000;
const MAX_OPTION_KEY = 20000;
function richTextHtml(value) {
    try {
        const parsed = JSON.parse(value);
        if (parsed &&
            typeof parsed === 'object' &&
            typeof parsed.html === 'string') {
            return parsed.html;
        }
    }
    catch {
    }
    return value;
}
function isRichTextEmpty(value) {
    if (!value || !value.trim())
        return true;
    const html = richTextHtml(value);
    if (/<(img|iframe|video|audio)\b/i.test(html))
        return false;
    const text = html
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;|&#160;|&#xa0;|\u00a0/gi, ' ')
        .trim();
    return text.length === 0;
}
exports.isRichTextEmpty = isRichTextEmpty;
function cleanText(value, field) {
    if (value === undefined || value === null)
        return undefined;
    if (typeof value !== 'string') {
        throw new common_1.BadRequestException(`${field} must be text`);
    }
    if (value.length > MAX_TEXT) {
        throw new common_1.BadRequestException(`${field} is too long`);
    }
    (0, reject_inline_base64_1.assertNoInlineBase64)(value, field);
    return isRichTextEmpty(value) ? undefined : value.trim();
}
exports.cleanText = cleanText;
function cleanReview(value, field) {
    if (value === undefined || value === null)
        return undefined;
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new common_1.BadRequestException(`${field} must be an object`);
    }
    const out = {};
    for (const [courseId, sectionId] of Object.entries(value)) {
        if (!courseId || courseId.length > MAX_KEY)
            continue;
        if (sectionId === null || sectionId === undefined || sectionId === '') {
            continue;
        }
        if (typeof sectionId !== 'string' || sectionId.length > MAX_KEY) {
            throw new common_1.BadRequestException(`${field} must map a course to a lesson`);
        }
        out[courseId] = sectionId;
    }
    return Object.keys(out).length ? out : undefined;
}
function cleanEntry(raw, field) {
    if (raw === undefined || raw === null)
        return undefined;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
        throw new common_1.BadRequestException(`${field} must be an object`);
    }
    const input = raw;
    const entry = {};
    const text = cleanText(input.text, `${field}.text`);
    const review = cleanReview(input.review, `${field}.review`);
    if (text)
        entry.text = text;
    if (review)
        entry.review = review;
    return Object.keys(entry).length ? entry : undefined;
}
function normalizeQuizFeedback(raw) {
    if (raw === undefined)
        return undefined;
    if (raw === null)
        return client_1.Prisma.DbNull;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
        throw new common_1.BadRequestException('feedback must be an object');
    }
    const input = raw;
    const feedback = {};
    if (input.options !== undefined && input.options !== null) {
        if (typeof input.options !== 'object' || Array.isArray(input.options)) {
            throw new common_1.BadRequestException('feedback.options must be an object');
        }
        const options = {};
        for (const [key, value] of Object.entries(input.options)) {
            if (!key)
                continue;
            if (key.length > MAX_OPTION_KEY) {
                throw new common_1.BadRequestException('An answer option is too long to attach feedback to');
            }
            const entry = cleanEntry(value, 'feedback.options');
            if (entry)
                options[key] = entry;
        }
        if (Object.keys(options).length)
            feedback.options = options;
    }
    const correct = cleanEntry(input.correct, 'feedback.correct');
    const incorrect = cleanEntry(input.incorrect, 'feedback.incorrect');
    if (correct)
        feedback.correct = correct;
    if (incorrect)
        feedback.incorrect = incorrect;
    return Object.keys(feedback).length ? feedback : client_1.Prisma.DbNull;
}
exports.normalizeQuizFeedback = normalizeQuizFeedback;
function reviewLinks(feedback) {
    const entries = [
        ...Object.values(feedback.options ?? {}),
        feedback.correct,
        feedback.incorrect,
    ];
    const links = [];
    for (const entry of entries) {
        for (const [courseId, sectionId] of Object.entries(entry?.review ?? {})) {
            links.push({ courseId, sectionId });
        }
    }
    return links;
}
exports.reviewLinks = reviewLinks;
function asEntry(value) {
    if (typeof value === 'string')
        return value ? { text: value } : undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return undefined;
    }
    const raw = value;
    const entry = {};
    if (typeof raw.text === 'string')
        entry.text = raw.text;
    if (raw.review && typeof raw.review === 'object') {
        const review = {};
        for (const [courseId, sectionId] of Object.entries(raw.review)) {
            if (typeof sectionId === 'string' && sectionId) {
                review[courseId] = sectionId;
            }
        }
        entry.review = review;
    }
    return entry;
}
function filterReviewLinks(feedback, keep) {
    const filter = (entry) => entry && {
        ...entry,
        review: Object.fromEntries(Object.entries(entry.review ?? {}).filter(([courseId, sectionId]) => keep(courseId, sectionId))),
    };
    return {
        options: Object.fromEntries(Object.entries(feedback.options ?? {}).map(([key, entry]) => [
            key,
            filter(entry),
        ])),
        correct: filter(feedback.correct),
        incorrect: filter(feedback.incorrect),
    };
}
exports.filterReviewLinks = filterReviewLinks;
function readQuizFeedback(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return {};
    const raw = value;
    const options = {};
    if (raw.options && typeof raw.options === 'object') {
        for (const [key, entry] of Object.entries(raw.options)) {
            const parsed = asEntry(entry);
            if (parsed)
                options[key] = parsed;
        }
    }
    return {
        options,
        correct: asEntry(raw.correct),
        incorrect: asEntry(raw.incorrect),
    };
}
exports.readQuizFeedback = readQuizFeedback;
function asRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : {};
}
function pickedOptions(quiz, stored) {
    if (!quiz.type) {
        const chosen = stored.answer;
        if (!chosen)
            return [];
        return [{ key: chosen, label: chosen, isCorrect: chosen === quiz.answer }];
    }
    const content = asRecord(quiz.content);
    const studentAnswer = asRecord(stored.studentAnswer);
    const options = Array.isArray(content.options)
        ? content.options
        : [];
    const labelOf = (id) => options.find((o) => o?.id === id)?.text ?? id;
    switch (quiz.type) {
        case client_1.QuestionType.SINGLE_CHOICE: {
            const id = studentAnswer.selectedOptionId;
            if (typeof id !== 'string')
                return [];
            return [
                {
                    key: id,
                    label: labelOf(id),
                    isCorrect: id === content.correctOptionId,
                },
            ];
        }
        case client_1.QuestionType.MULTIPLE_CHOICE:
        case client_1.QuestionType.VISUAL_ACTIVITY: {
            const ids = Array.isArray(studentAnswer.selectedOptionIds)
                ? studentAnswer.selectedOptionIds
                : [];
            const correctIds = quiz.type === client_1.QuestionType.VISUAL_ACTIVITY
                ? [...(0, question_grading_1.visualActivityCorrectIds)(content)]
                : Array.isArray(content.correctOptionIds)
                    ? content.correctOptionIds
                    : [];
            return ids
                .filter((id) => typeof id === 'string')
                .map((id) => ({
                key: id,
                label: labelOf(id),
                isCorrect: correctIds.includes(id),
            }));
        }
        case client_1.QuestionType.TRUE_FALSE: {
            if (typeof studentAnswer.answer !== 'boolean')
                return [];
            return [
                {
                    key: String(studentAnswer.answer),
                    label: studentAnswer.answer ? 'True' : 'False',
                    isCorrect: studentAnswer.answer === content.correctAnswer,
                },
            ];
        }
        case client_1.QuestionType.FILL_IN_THE_BLANK: {
            const word = studentAnswer.selectedWord;
            if (typeof word !== 'string' || !word)
                return [];
            const correct = typeof content.correctAnswer === 'string' &&
                word.trim().toLowerCase() ===
                    content.correctAnswer.trim().toLowerCase();
            return [{ key: word, label: word, isCorrect: correct }];
        }
        default:
            return [];
    }
}
function entryFor(options, key, caseInsensitive) {
    if (!options)
        return undefined;
    if (Object.prototype.hasOwnProperty.call(options, key))
        return options[key];
    if (!caseInsensitive)
        return undefined;
    const lower = key.trim().toLowerCase();
    const match = Object.keys(options).find((k) => k.trim().toLowerCase() === lower);
    return match ? options[match] : undefined;
}
function reviewSectionIdsForCourse(quizFeedback, courseId) {
    return reviewLinks(readQuizFeedback(quizFeedback))
        .filter((link) => link.courseId === courseId)
        .map((link) => link.sectionId);
}
exports.reviewSectionIdsForCourse = reviewSectionIdsForCourse;
function resolveLearnerFeedback(quiz, stored, isAnswerCorrect, courseId, lessons) {
    const feedback = readQuizFeedback(quiz.feedback);
    const keyChanged = gradeNow(quiz, stored) !== isAnswerCorrect;
    const guessed = tickedEveryOption(quiz, stored.studentAnswer);
    const picks = keyChanged || guessed ? [] : pickedOptions(quiz, stored);
    const multiSelect = quiz.type === client_1.QuestionType.MULTIPLE_CHOICE ||
        (quiz.type === client_1.QuestionType.VISUAL_ACTIVITY &&
            (Boolean(asRecord(quiz.content).allowMultiple) ||
                (0, question_grading_1.visualActivityCorrectIds)(quiz.content).size !== 1));
    if (!multiSelect && picks.length === 1)
        picks[0].isCorrect = isAnswerCorrect;
    const lessonFor = (entry) => {
        const sectionId = courseId ? entry?.review?.[courseId] : undefined;
        return (sectionId && lessons.get(sectionId)) || null;
    };
    const block = (entry, option, isCorrect) => {
        const text = entry?.text && !isRichTextEmpty(entry.text) ? entry.text : null;
        const review = lessonFor(entry);
        return text || review ? { option, isCorrect, text, review } : null;
    };
    const fillIn = quiz.type === client_1.QuestionType.FILL_IN_THE_BLANK;
    const explanations = picks
        .map((pick) => block(entryFor(feedback.options, pick.key, fillIn), pick.label, pick.isCorrect))
        .filter((b) => b !== null);
    const general = block(isAnswerCorrect ? feedback.correct : feedback.incorrect, null, null);
    if (general)
        explanations.push(general);
    const allPicks = keyChanged || guessed ? pickedOptions(quiz, stored) : picks;
    const items = quiz.type === client_1.QuestionType.ORDERING
        ? orderingItems(quiz.content, stored.studentAnswer)
        : quiz.type === client_1.QuestionType.MATCHING
            ? matchingItems(quiz.content, stored.studentAnswer)
            : allPicks.map((p) => ({
                label: p.label,
                isCorrect: p.isCorrect,
                key: p.key,
            }));
    return {
        explanations,
        selected: allPicks.map((p) => p.label),
        answerItems: keyChanged || guessed
            ? items.map((item) => ({ ...item, isCorrect: null }))
            : items,
        guessed,
    };
}
exports.resolveLearnerFeedback = resolveLearnerFeedback;
function tickedEveryOption(quiz, studentAnswer) {
    if (quiz.type !== client_1.QuestionType.MULTIPLE_CHOICE &&
        quiz.type !== client_1.QuestionType.VISUAL_ACTIVITY) {
        return false;
    }
    const content = asRecord(quiz.content);
    const optionIds = (Array.isArray(content.options) ? content.options : [])
        .map((option) => asRecord(option).id)
        .filter((id) => typeof id === 'string');
    if (optionIds.length < 2)
        return false;
    const given = asRecord(studentAnswer).selectedOptionIds;
    const picked = new Set(Array.isArray(given) ? given : []);
    if (!optionIds.every((id) => picked.has(id)))
        return false;
    const right = quiz.type === client_1.QuestionType.VISUAL_ACTIVITY
        ? (0, question_grading_1.visualActivityCorrectIds)(content)
        : new Set(Array.isArray(content.correctOptionIds)
            ? content.correctOptionIds
            : []);
    return !optionIds.every((id) => right.has(id));
}
exports.tickedEveryOption = tickedEveryOption;
function orderingItems(rawContent, rawAnswer) {
    const content = asRecord(rawContent);
    const items = Array.isArray(content.items) ? content.items : [];
    const correctOrder = Array.isArray(content.correctOrder)
        ? content.correctOrder
        : [];
    const orderedIds = Array.isArray(asRecord(rawAnswer).orderedIds)
        ? asRecord(rawAnswer).orderedIds
        : [];
    const textOf = (id) => {
        const item = items.find((i) => asRecord(i).id === id);
        return item ? String(asRecord(item).text ?? '') : String(id);
    };
    return orderedIds.map((id, index) => ({
        label: `${index + 1}. ${textOf(id)}`,
        isCorrect: correctOrder[index] === id,
    }));
}
function matchingItems(rawContent, rawAnswer) {
    const pairs = (Array.isArray(asRecord(rawContent).pairs)
        ? asRecord(rawContent).pairs
        : []).map(asRecord);
    const given = (Array.isArray(asRecord(rawAnswer).pairs)
        ? asRecord(rawAnswer).pairs
        : []).map(asRecord);
    return pairs.map((pair) => {
        const match = given.find((g) => g.leftId === pair.id);
        const chosen = match
            ? pairs.find((p) => p.id === match.rightId)
            : undefined;
        return {
            label: `${String(pair.left ?? '')} → ${chosen ? String(chosen.right ?? '') : 'not matched'}`,
            isCorrect: Boolean(match) && match.rightId === pair.id,
        };
    });
}
function answerKeyLabels(quiz) {
    if (!quiz.type)
        return quiz.answer ? [quiz.answer] : [];
    const content = asRecord(quiz.content);
    const options = (Array.isArray(content.options) ? content.options : []).map(asRecord);
    const optionTexts = (isRight) => options.filter((o) => isRight(o.id)).map((o) => String(o.text ?? ''));
    switch (quiz.type) {
        case client_1.QuestionType.SINGLE_CHOICE:
            return optionTexts((id) => id === content.correctOptionId);
        case client_1.QuestionType.MULTIPLE_CHOICE: {
            const right = Array.isArray(content.correctOptionIds)
                ? content.correctOptionIds
                : [];
            return optionTexts((id) => right.includes(id));
        }
        case client_1.QuestionType.VISUAL_ACTIVITY: {
            const right = (0, question_grading_1.visualActivityCorrectIds)(content);
            return optionTexts((id) => typeof id === 'string' && right.has(id));
        }
        case client_1.QuestionType.TRUE_FALSE:
            return typeof content.correctAnswer === 'boolean'
                ? [content.correctAnswer ? 'True' : 'False']
                : [];
        case client_1.QuestionType.FILL_IN_THE_BLANK: {
            if (typeof content.correctAnswer !== 'string')
                return [];
            const right = content.correctAnswer.trim();
            if (!right)
                return [];
            const words = Array.isArray(content.wordBank)
                ? content.wordBank
                : [];
            const asListed = words.find((w) => typeof w === 'string' &&
                w.trim().toLowerCase() === right.toLowerCase());
            return [typeof asListed === 'string' ? asListed.trim() : right];
        }
        case client_1.QuestionType.ORDERING: {
            const items = (Array.isArray(content.items) ? content.items : []).map(asRecord);
            const order = Array.isArray(content.correctOrder)
                ? content.correctOrder
                : [];
            return order
                .map((id) => items.find((item) => item.id === id))
                .filter((item) => Boolean(item))
                .map((item, index) => `${index + 1}. ${String(item.text ?? '')}`);
        }
        case client_1.QuestionType.MATCHING:
            return (Array.isArray(content.pairs) ? content.pairs : [])
                .map(asRecord)
                .map((pair) => `${String(pair.left ?? '')} → ${String(pair.right ?? '')}`);
        default:
            return [];
    }
}
exports.answerKeyLabels = answerKeyLabels;
function gradeNow(quiz, stored) {
    if (!quiz.type)
        return Boolean(stored.answer) && stored.answer == quiz.answer;
    if (tickedEveryOption(quiz, stored.studentAnswer))
        return false;
    const max = 1;
    try {
        const score = (0, question_grading_1.calculateAutoScore)(quiz.type, asRecord(quiz.content), stored.studentAnswer, max);
        return (score ?? 0) >= max;
    }
    catch {
        return false;
    }
}
function isStoredAnswerComplete(quiz, stored) {
    if (!stored)
        return false;
    return quiz.type ? stored.studentAnswer != null : Boolean(stored.answer);
}
exports.isStoredAnswerComplete = isStoredAnswerComplete;
//# sourceMappingURL=quiz-feedback.js.map