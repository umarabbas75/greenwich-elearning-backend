"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.safeEmbeddedMcqReviewIds = exports.embeddedMcqReviewIds = exports.filterSectionReviews = exports.sectionReviewIds = exports.readSectionFeedback = exports.normalizeSectionFeedback = exports.sectionFeedbackKeys = exports.FEEDBACK_SECTION_TYPES = void 0;
const common_1 = require("@nestjs/common");
const client_1 = require("@prisma/client");
const quiz_feedback_1 = require("../quiz/quiz-feedback");
exports.FEEDBACK_SECTION_TYPES = new Set([
    client_1.SectionType.VISUAL_ACTIVITY,
    client_1.SectionType.MATCH_AND_LEARN,
    client_1.SectionType.ORDERING,
    client_1.SectionType.MATCHING,
]);
const MAX_KEY = 1000;
function asRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : null;
}
function idsOf(list) {
    if (!Array.isArray(list))
        return [];
    return list
        .map((row) => asRecord(row)?.id)
        .filter((id) => typeof id === 'string' && id.length > 0);
}
function sectionFeedbackKeys(section) {
    switch (section.type) {
        case client_1.SectionType.VISUAL_ACTIVITY:
            return new Set(idsOf(section.options));
        case client_1.SectionType.MATCH_AND_LEARN:
        case client_1.SectionType.ORDERING:
            return new Set(idsOf(section.items));
        case client_1.SectionType.MATCHING:
            return new Set(idsOf(asRecord(section.config)?.pairs));
        default:
            return new Set();
    }
}
exports.sectionFeedbackKeys = sectionFeedbackKeys;
function cleanEntry(raw, field) {
    if (raw === undefined || raw === null)
        return undefined;
    const input = asRecord(raw);
    if (!input)
        throw new common_1.BadRequestException(`${field} must be an object`);
    const entry = {};
    const text = (0, quiz_feedback_1.cleanText)(input.text, `${field}.text`);
    if (text)
        entry.text = text;
    const review = input.review;
    if (review !== undefined && review !== null && review !== '') {
        if (typeof review !== 'string' || review.length > MAX_KEY) {
            throw new common_1.BadRequestException(`${field}.review must be a lesson id`);
        }
        entry.review = review;
    }
    return Object.keys(entry).length ? entry : undefined;
}
function normalizeSectionFeedback(raw, keys) {
    if (raw === undefined)
        return undefined;
    if (raw === null)
        return client_1.Prisma.DbNull;
    const input = asRecord(raw);
    if (!input)
        throw new common_1.BadRequestException('feedback must be an object');
    const feedback = {};
    if (input.items !== undefined && input.items !== null) {
        const items = asRecord(input.items);
        if (!items) {
            throw new common_1.BadRequestException('feedback.items must be an object');
        }
        const out = {};
        for (const [key, value] of Object.entries(items)) {
            if (!keys.has(key))
                continue;
            const entry = cleanEntry(value, 'feedback.items');
            if (entry)
                out[key] = entry;
        }
        if (Object.keys(out).length)
            feedback.items = out;
    }
    const correct = cleanEntry(input.correct, 'feedback.correct');
    const incorrect = cleanEntry(input.incorrect, 'feedback.incorrect');
    if (correct)
        feedback.correct = correct;
    if (incorrect)
        feedback.incorrect = incorrect;
    return Object.keys(feedback).length ? feedback : client_1.Prisma.DbNull;
}
exports.normalizeSectionFeedback = normalizeSectionFeedback;
function readSectionFeedback(value) {
    const input = asRecord(value);
    if (!input)
        return {};
    const entry = (raw) => {
        const rec = asRecord(raw);
        if (!rec)
            return undefined;
        const out = {};
        if (typeof rec.text === 'string' && rec.text)
            out.text = rec.text;
        if (typeof rec.review === 'string' && rec.review)
            out.review = rec.review;
        return Object.keys(out).length ? out : undefined;
    };
    const feedback = {};
    const items = asRecord(input.items);
    if (items) {
        const out = {};
        for (const [key, value] of Object.entries(items)) {
            const e = entry(value);
            if (e)
                out[key] = e;
        }
        if (Object.keys(out).length)
            feedback.items = out;
    }
    const correct = entry(input.correct);
    const incorrect = entry(input.incorrect);
    if (correct)
        feedback.correct = correct;
    if (incorrect)
        feedback.incorrect = incorrect;
    return feedback;
}
exports.readSectionFeedback = readSectionFeedback;
function sectionReviewIds(feedback) {
    const entries = [
        ...Object.values(feedback.items ?? {}),
        feedback.correct,
        feedback.incorrect,
    ];
    return [
        ...new Set(entries
            .map((entry) => entry?.review)
            .filter((id) => Boolean(id))),
    ];
}
exports.sectionReviewIds = sectionReviewIds;
function filterSectionReviews(feedback, keep) {
    const strip = (entry) => {
        if (!entry)
            return undefined;
        if (!entry.review || keep(entry.review))
            return entry;
        const { review: _dropped, ...rest } = entry;
        return Object.keys(rest).length ? rest : undefined;
    };
    const out = {};
    if (feedback.items) {
        const items = {};
        for (const [key, value] of Object.entries(feedback.items)) {
            const e = strip(value);
            if (e)
                items[key] = e;
        }
        if (Object.keys(items).length)
            out.items = items;
    }
    const correct = strip(feedback.correct);
    const incorrect = strip(feedback.incorrect);
    if (correct)
        out.correct = correct;
    if (incorrect)
        out.incorrect = incorrect;
    return out;
}
exports.filterSectionReviews = filterSectionReviews;
function embeddedMcqReviewIds(description) {
    if (typeof description !== 'string' || !description.includes('mcq')) {
        return [];
    }
    const ids = new Set();
    const add = (value) => {
        if (typeof value === 'string' && value && value.length <= MAX_KEY) {
            ids.add(value);
        }
    };
    let doc = null;
    let html = description;
    try {
        const parsed = JSON.parse(description);
        if (parsed && typeof parsed === 'object') {
            doc = parsed.doc ?? null;
            const envelopeHtml = parsed.html;
            html = typeof envelopeHtml === 'string' ? envelopeHtml : '';
        }
    }
    catch {
    }
    const MAX_NODES = 100000;
    if (doc) {
        const stack = [doc];
        let visited = 0;
        while (stack.length && visited++ < MAX_NODES) {
            const node = asRecord(stack.pop());
            if (!node)
                continue;
            if (node.type === 'mcq')
                add(asRecord(node.attrs)?.review);
            if (Array.isArray(node.content)) {
                for (const child of node.content)
                    stack.push(child);
            }
        }
        return [...ids];
    }
    const lower = html.toLowerCase();
    let from = 0;
    let seen = 0;
    while (seen++ < MAX_NODES) {
        const start = lower.indexOf('<div', from);
        if (start < 0)
            break;
        const end = lower.indexOf('>', start);
        if (end < 0)
            break;
        const tag = html.slice(start, end + 1);
        from = end + 1;
        if (!/data-type="mcq"/i.test(tag))
            continue;
        add(/data-review="([^"]+)"/i.exec(tag)?.[1]);
    }
    return [...ids];
}
exports.embeddedMcqReviewIds = embeddedMcqReviewIds;
function safeEmbeddedMcqReviewIds(description) {
    try {
        return embeddedMcqReviewIds(description);
    }
    catch {
        return [];
    }
}
exports.safeEmbeddedMcqReviewIds = safeEmbeddedMcqReviewIds;
//# sourceMappingURL=section-feedback.js.map