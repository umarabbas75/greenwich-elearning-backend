"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.stripCorrectAnswerFields = exports.scrambled = exports.calculateAutoScore = exports.visualActivityCorrectIds = exports.QUIZ_QUESTION_TYPES = void 0;
const client_1 = require("@prisma/client");
exports.QUIZ_QUESTION_TYPES = [
    client_1.QuestionType.SINGLE_CHOICE,
    client_1.QuestionType.MULTIPLE_CHOICE,
    client_1.QuestionType.TRUE_FALSE,
    client_1.QuestionType.FILL_IN_THE_BLANK,
    client_1.QuestionType.ORDERING,
    client_1.QuestionType.MATCHING,
    client_1.QuestionType.VISUAL_ACTIVITY,
];
function visualActivityCorrectIds(content) {
    const ids = new Set();
    for (const option of Array.isArray(content?.options) ? content.options : []) {
        if (option?.isCorrect && typeof option.id === 'string')
            ids.add(option.id);
    }
    for (const id of Array.isArray(content?.correctOptionIds)
        ? content.correctOptionIds
        : []) {
        if (typeof id === 'string')
            ids.add(id);
    }
    return ids;
}
exports.visualActivityCorrectIds = visualActivityCorrectIds;
function calculateAutoScore(type, content, answer, maxMarks) {
    if (!answer)
        return null;
    switch (type) {
        case client_1.QuestionType.SINGLE_CHOICE:
            return answer.selectedOptionId === content.correctOptionId ? maxMarks : 0;
        case client_1.QuestionType.TRUE_FALSE:
            return answer.answer === content.correctAnswer ? maxMarks : 0;
        case client_1.QuestionType.FILL_IN_THE_BLANK:
            return (answer.selectedWord ?? '').toLowerCase().trim() ===
                (content.correctAnswer ?? '').toLowerCase().trim()
                ? maxMarks
                : 0;
        case client_1.QuestionType.MULTIPLE_CHOICE: {
            const correct = new Set(content.correctOptionIds ?? []);
            const selected = new Set(answer.selectedOptionIds ?? []);
            const intersection = [...correct].filter((x) => selected.has(x)).length;
            const union = new Set([...correct, ...selected]).size;
            return union === 0 ? 0 : (intersection / union) * maxMarks;
        }
        case client_1.QuestionType.VISUAL_ACTIVITY: {
            const correct = visualActivityCorrectIds(content);
            const selected = new Set(answer.selectedOptionIds ?? []);
            if (correct.size === 1 && !content.allowMultiple) {
                const [onlyCorrect] = correct;
                return selected.has(onlyCorrect) && selected.size === 1 ? maxMarks : 0;
            }
            const intersection = [...correct].filter((x) => selected.has(x)).length;
            const union = new Set([...correct, ...selected]).size;
            return union === 0 ? 0 : (intersection / union) * maxMarks;
        }
        case client_1.QuestionType.ORDERING: {
            const correct = content.correctOrder ?? [];
            const given = answer.orderedIds ?? [];
            const matches = correct.filter((id, idx) => given[idx] === id).length;
            return correct.length === 0 ? 0 : (matches / correct.length) * maxMarks;
        }
        case client_1.QuestionType.MATCHING: {
            const pairs = content.pairs ?? [];
            const givenPairs = answer.pairs ?? [];
            const correct = pairs.filter((pair) => givenPairs.find((gp) => gp?.leftId === pair.id)?.rightId === pair.id).length;
            return pairs.length === 0 ? 0 : (correct / pairs.length) * maxMarks;
        }
        case client_1.QuestionType.SHORT_ANSWER:
        case client_1.QuestionType.LONG_ANSWER:
            return null;
        default:
            return null;
    }
}
exports.calculateAutoScore = calculateAutoScore;
function hash32(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}
function scrambled(list, idOf, answer) {
    const out = [...list];
    let seed = hash32(out.map(idOf).join('\u0000'));
    const random = () => {
        seed = (seed + 0x6d2b79f5) >>> 0;
        let t = seed;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
    }
    const isAnswer = out.length === answer.length &&
        out.every((item, i) => idOf(item) === answer[i]);
    if (out.length >= 3 && isAnswer)
        out.push(out.shift());
    return out;
}
exports.scrambled = scrambled;
function stripCorrectAnswerFields(content) {
    if (!content)
        return content;
    const sanitized = { ...content };
    if (Array.isArray(sanitized.items) && sanitized.items.length > 1) {
        const rightOrder = Array.isArray(content.correctOrder)
            ? content.correctOrder
            : sanitized.items.map((item) => item?.id);
        sanitized.items = scrambled(sanitized.items, (item) => String(item?.id), rightOrder.map(String));
    }
    delete sanitized.correctOptionId;
    delete sanitized.correctOptionIds;
    delete sanitized.correctAnswer;
    delete sanitized.correctOrder;
    if (sanitized.pairs) {
        sanitized.categories = scrambled(sanitized.pairs.map((p) => ({ id: p.id, text: p.right })), (category) => String(category.id), sanitized.pairs.map((p) => String(p.id)));
        sanitized.pairs = sanitized.pairs.map((p) => ({
            id: p.id,
            left: p.left,
        }));
    }
    if (sanitized.options) {
        sanitized.options = sanitized.options.map((o) => ({
            id: o.id,
            text: o.text,
        }));
    }
    return sanitized;
}
exports.stripCorrectAnswerFields = stripCorrectAnswerFields;
//# sourceMappingURL=question-grading.js.map