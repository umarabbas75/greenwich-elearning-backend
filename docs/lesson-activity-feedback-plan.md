# Lesson activities — developmental feedback (build plan)

**Status:** phases 0–3 built (29–30 Nov 2026): Match & Learn, Visual
activity, Ordering, Matching and the embedded multiple-choice block (see
"Built" below). The duplicate item ids (§1a) were fixed in prod on 1 Dec 2026. Phase 4
(server-side checks and records) not started. Plan written 28 Nov 2026. Built on the research in
[lesson-activity-feedback-research.md](lesson-activity-feedback-research.md). The
decisions in section 1 are defaults I picked; confirm or change them before
building. The chapter quiz version is in
[quiz-developmental-feedback.md](quiz-developmental-feedback.md).

> **Decision changed, 1 Dec 2026: there is no "Show answer".** After reviewing
> the test course, the user ruled that learners must work every activity out
> themselves: showing the answer let them skip the learning. Removed from all
> five types (frontend `ce3eb1f`). Nobody gets stuck without it: a wrong check
> marks and explains the learner's own picks, and "Try again" keeps the right
> ones. Mentions of "Show answer" / "reveal" below are history (decisions 1, 2
> and 8 and rule 4 no longer apply).

**Goal:** after a learner checks a lesson activity, tell them *why* their answer
is right or wrong and link the lesson to review. No more bare "Not quite — try
again", and no more dead ends.

## Built (phases 0 and 1, 29 Nov 2026)

- **Backend:** `sections.feedback` (migration `20261129120000_section_feedback`).
  `src/course/section-feedback.ts` cleans it; `createSection` / `updateSection`
  store it, check lesson links (same course, not itself, dead links dropped) and
  prune entries for removed options/items. `getAllUserSections` sends it with
  `reviewLessons` on both the pinned and live branches. `loadPinnedCurriculum`
  copies it. Tests: `course.service.section-feedback.spec.ts`.
- **Admin:** SectionModal has a "Learner feedback" section for Visual activity and
  Match & Learn (`ActivityFeedbackFields.tsx`), reusing the quiz form's
  `FeedbackEntryEditor` and lesson picker.
- **Learner:** `ActivityFeedbackCard.tsx` (built on the quiz's `AnswerFeedback`);
  `lib/course/activity-feedback.ts` builds what it shows.
  Visual activity marks the learner's picks and explains each. Match & Learn
  checks the board when it is full, marks placements, explains the right ones
  only (an item's why names where it belongs), and its pop-ups are gone; the
  footer says "Placed X/N". Both offer "Try again" (keeps right answers). (A
  "Show answer" after 2 wrong checks was built, then removed on 1 Dec.)
  Review links open in the quiz's `ReviewLessonSheet` beside the activity.
- **Phase 2, Ordering:** a wrong check marks each step's place and explains the
  steps in the right place only. Checking the
  same order twice isn't a new try. Admin: optional note per step plus
  right/wrong text, after the step editor.
- Review links resolve in a pinned learner's own version tree; live learners get
  only live, active lessons.
- **Phase 3, Matching:** an explicit Check (footer) replaces the instant
  red/green per row, which let learners probe one row at a time. Rows matched
  right show their pair's why; two pairs with the same right-hand text both
  count as right. The admin form now reloads saved pairs from `config.pairs`
  (it opened empty before, and a save could wipe them).
- **Phase 3, embedded multiple choice:** new node attributes `optionFeedback`
  (plain text per option) and `review` (lesson id). A wrong pick is marked and
  explained without showing the right option; the learner tries again until
  they pick it, which counts the block as done. The backend resolves the
  blocks' lesson links for learners (`embeddedMcqReviewIds`, bounded and
  never failing the request). A lesson opened in the review side panel reports
  no progress, so its questions can't tick off the page's.
- Not done: the "ticked every option" guard turned out to be unneeded, as the
  visual activity only lets the learner pick as many options as are right.

## 1. Decisions (confirmed 29 Nov 2026)

| # | Question (research §5) | Default | Why |
|---|---|---|---|
| 1 | Reveal answers? When? | Yes. "Show answer" appears after the **2nd wrong check** | Shute: try first, then explain. One wrong try is too easy to click through. A learner who never gets it is stuck today |
| 2 | After a reveal, does the lesson complete? | Yes. The answer fills in (as the completed view does now) and Submit works | Making them re-enter a shown answer only adds clicks |
| 3 | Record results on the server? | No, not in phases 1–3. Checks stay in the browser | The evidence asked for is the feedback itself. Phase 4 adds records if wanted |
| 4 | Which types first? | **Match & Learn and Visual activity** | They are the only activity types Element 1 uses (§1a). The embedded MCQ isn't used anywhere, so it moves to the end |
| 5 | Per option/item, or general only? | Per option/item for Visual, MCQ, Matching, Match & Learn. Ordering: general text, plus an optional note per step | Per-item "why" is the strong kind of feedback. Ordering steps rarely have a separate why |
| 6 | Embedded MCQ keeps revealing at once? | No. Same rule as the other activities | Today a wrong pick shows the key straight away |
| 7 | Flashcards in scope? | No | The back of the card already is the answer |
| 8 | No feedback written? | Still flag the learner's own picks, show a generic line, and offer "Show answer" after 2 wrong checks | Better than today even with no content. Admins write the text; I can draft Element 1 copy for review |

## 1a. What Element 1 uses (prod, read-only, 28 Nov 2026)

Live activity lessons in the NEBOSH "Element 1" chapters:

| Course | Match & Learn | Visual |
|---|---|---|
| NEBOSH International General Certificate | 3 ("Formative Assessment 1.1–1.3") | 1 (5 options, multi-select) |
| NEBOSH International General Certificate (TEST) | 3 | 1 (4 options, multi-select) |
| NEBOSH Health and Safety at Work Award | 2 ("Formative assessment 1.1–1.2") | 1 (4 options, multi-select) |

- No Ordering, Matching, flashcards or embedded MCQs in Element 1.
- Every Element 1 Match & Learn is one item per category (`maxPerCategory` 1, as many
  categories as items), e.g. Description → Concept. So it works like matching, and a
  "why" per item is a "why" per pair.
- These are the activities named "Formative Assessment", which is exactly what the
  reviewer means by formative feedback.

Across the platform (live lessons): 541 text, 128 Match & Learn, 34 SCORM,
31 Visual, 16 flashcards, 9 Ordering, **0 Matching**. **No lesson contains an
embedded MCQ or an embedded flashcard block.**

Id health: every Visual option and Element 1 Match & Learn item has a unique id.
Three Match & Learn lessons have **duplicate item ids**, all in the International
General Certificate: Formative Assessment 3.6 and 3.8 (Element 3) and 4.4 (Element 4).
They work for learners: the player keys its state by row, not by item id. But
feedback is keyed by item id, so the two items sharing an id would share their
"why". Re-saving the lesson in the admin form fixes the ids (SectionModal
de-duplicates them); do that before writing feedback for these three.

## 2. The learner rule for activities

Activities are ungraded practice, so they don't copy the strict quiz rule (no
reveal before a pass). Instead:

1. **Before the first Check:** nothing is shown.
2. **Wrong check:** flag the learner's **own** picks/placements right or wrong, show
   the "why" of each pick, the general `incorrect` text, and the review link.
   Never name the right answer at this stage.
3. **No select-all loophole:** the visual activity only lets a learner pick as many
   options as are right, so ticking everything can't hand over the key. (The
   quiz's `tickedEveryOption` guard isn't needed here.)
4. **No "Show answer"** (changed 1 Dec 2026): the learner keeps trying. "Try
   again" keeps the parts they got right, so they always get there, and Submit
   works once the answer is right.
5. **Right answer:** "Correct", the whys of the picks, the `correct` text ("to
   strengthen your understanding"), and the review link if set.
6. **Reopening a completed activity:** answer filled in, as now, with the `correct`
   text.

Checked answers are remembered in page state only to avoid logging the same
attempt twice; they start over when the learner leaves the lesson or reloads.

## 3. Data

### `sections.feedback JSONB NULL` (new, additive)

```jsonc
{
  // Keyed by the activity's own ids. Everything optional.
  "items": {
    "<id>": { "text": "<lesson-editor value>", "review": "<sectionId>" }
  },
  "correct":   { "text": "…", "review": "<sectionId>" },
  "incorrect": { "text": "…", "review": "<sectionId>" }
}
```

| Type | `items` key | Shown when |
|---|---|---|
| VISUAL_ACTIVITY | `options[].id` | the option is picked; right options also on reveal |
| ORDERING | `items[].id` (optional "why here" note) | on reveal and when right |
| MATCHING | `config.pairs[].id` | the row is right; every row on reveal |
| MATCH_AND_LEARN | `items[].id` (unique in Element 1; 3 other lessons need fixing first, §1a) | the item is placed right; every item on reveal |

Differences from `quizzes.feedback`:
- `review` is a plain section id, not keyed by course. A section belongs to one
  course.
- The container key is `items`, since it covers options, steps, pairs and items.

Rules on save (reuse the cleaning in `src/quiz/quiz-feedback.ts`):
- An empty editor (no words, no media) is dropped. If nothing is left, the column
  is set to null.
- Inline `data:` images are rejected.
- `review` must be a live lesson of the **same course** and not the activity itself.
  A link to another course is rejected. A link to a deleted lesson is dropped, so a
  stale link never blocks a save.
- Keys that don't match a current id are dropped. This runs against the merged
  items, so editing the options without resending feedback still prunes it.

### Embedded MCQ (inside the lesson body, no migration)

New attributes on the `mcq` node, rendered as `data-*` like the existing ones:

| Attribute | HTML | Meaning |
|---|---|---|
| `optionFeedback` | `data-option-feedback` (JSON) | `{ "<optionId>": "plain text why" }` |
| `review` | `data-review` | section id of the lesson to review |

The existing `explanation` becomes the text for a right answer. It
used to show after any check, so old explanations that name the answer stop leaking
on a wrong try. Missing attributes parse as empty, so old lessons keep working.

## 4. API

- `POST /courses/section` and `PUT /courses/section/update/:id` accept `feedback`.
  `null` clears it, leaving it out keeps it. Both controllers take `@Body() body: any`,
  so the global ValidationPipe checks nothing here: the normalizer is the only
  validation and must reject bad shapes itself.
- The admin section reads return `feedback` as stored.
- **Learner:** `getAllUserSections` returns each section's `feedback`, plus
  `reviewLessons`: a map from section id to
  `{ sectionId, title, chapterId, chapterTitle, moduleId }`. It's built from the
  `feedback` column **and** the embedded MCQs' `data-review` ids, with one query.
  It goes on both the pinned and the live branch. The frontend still hides a link
  the learner's version doesn't serve (`useServedLesson`), as quizzes do.
- The admin lesson picker reuses `GET /quizzes/review-lessons/:courseId`.
- **Versioning:** none. `updateSection` doesn't publish a version, and lesson
  content isn't in the manifest. But `loadPinnedCurriculum` copies a fixed field
  list, so add `feedback` to it and to `PinnedCurriculumSection`.

## 5. Work list

### Backend
1. Migration `…_section_feedback`: `ALTER TABLE "sections" ADD COLUMN "feedback" JSONB;`
   Add the field to `Section` in `schema.prisma`.
2. `src/course/section-feedback.ts`: `normalizeSectionFeedback(raw, { courseId, sectionId, keys })`,
   `collectReviewIds(section)` (feedback + `data-review` in the description), and
   `resolveReviewLessons(prisma, courseId, ids)`. Move the shared text helpers
   (`cleanText`, `isRichTextEmpty`, `richTextHtml`) out of `quiz-feedback.ts` into a
   small shared file instead of copying them.
3. DTOs in `src/dto.ts`: add `feedback?: … | null` to the create/update section
   DTOs for typing. The controllers take `any`, so this documents the field but
   doesn't validate it (item 2 does).
4. `createSection` / `updateSection` in `course.service.ts`: normalize with the keys
   from the final options/items/pairs; prune stored feedback when the items change.
5. `getAllUserSections`: attach `reviewLessons` on both branches.
6. `course-version.manifest.ts`: add `feedback` to the pinned section copy and type.
7. Tests: the normalizer (orphan keys, self link, other course, deleted lesson,
   `data:` image, empty → null), create/update merge and prune, the learner payload
   on both branches, manifest parity.
8. Rebuild `dist` (the repo commits it; `scripts/check-dist-fresh.sh`).

### Frontend — shared
1. Move `FeedbackEntryEditor` and `ReviewLessonPicker` out of
   `(dashboard)/quiz/_components/QuizFeedbackFields.tsx` into a shared folder and
   export them. The picker takes `courseId` and `excludeSectionId`. The quiz form
   keeps working through the same components.
2. Reuse `lib/quizzes/answer-giveaways.ts` to warn when text shown after a wrong try
   names a right answer.
3. `lib/course/activity-feedback.ts` (pure, unit-tested): builds a
   `LearnerQuizFeedback`-shaped object (explanations, answerItems) from the
   section's feedback and the learner's answer. That lets the lesson page reuse
   `AnswerFeedback` from `QuizFeedbackPanel.tsx` as is.
4. `useActivityReveal(sectionId)`: counts wrong checks, exposes `canReveal` (≥ 2)
   and `revealed`, resets when the section changes.
5. Move `ReviewLessonSheet` out of `quiz/_components` and make its subtitle a prop
   ("Your quiz is saved…" doesn't fit a lesson). It already records no progress.
6. Lesson page (`[...slug]/page.tsx`): pass `feedback`, `reviewLessons`, and the
   reveal state to each activity. A reveal sets the same fill-in path as
   `isCompleted`, so the existing Submit logic unlocks without changes.

### Frontend — per type (in build order)
| Type | Learner | Admin |
|---|---|---|
| Match & Learn (`MatchAndLearnActivity.tsx`) | Replace the "Not quite right… Reset" pop-up with flagged items plus their whys; footer says "Placed X/N" (the live "Correct" count gives every drop away) | Editor per item + general; new items always get unique ids |
| Visual (`VisualActivity.tsx`) | Swap the "Not quite" line for the feedback card; mark picks; Show answer | `SectionModal.tsx`: editor under each option, `correct` / `incorrect`, lesson picker |
| Ordering (`LessonOrderingActivity.tsx`) | Flag each position; general text; Show answer fills the order with step notes | `correct` / `incorrect` + optional note per step |
| Matching (`LessonMatchingActivity.tsx`) | Rows already go red/green; add general text and whys for right rows; Show answer fills the rest | Editor per pair + general |
| Embedded MCQ (`EmbeddedMcq.tsx`, `nodes/mcq.ts`) | Drop `showCorrect` on a wrong check; show the pick's why and the link; Show answer → right option + explanation, then `markComplete` | MCQ node editor: a plain-text box per option and a lesson picker. The editor needs the course id (extension option or context) |

## 6. Phases

| Phase | Scope | Effort |
|---|---|---|
| 0 | Confirm §1. Backend column, normalizer, API, manifest. Shared editors, card, reveal hook, review sheet | ~3 d |
| 1 | **Match & Learn** (with the live-count fix) and **Visual activity**. Covers all of Element 1 | 4–5 d |
| 2 | Check and fix the 3 Match & Learn lessons with duplicate ids (dry-run script, rollback file, then fix). Ordering (9 lessons) | ~3 d |
| 3 | Only if someone starts using them: Matching (0 lessons) and embedded MCQ (0 lessons). The MCQ's instant reveal is a bug, but no learner can hit it today | ~4 d |
| 4 | Optional: server check endpoint that records first-try-right and revealed | 3–4 d |

Phases 0–1 are 7–8 days and cover every Element 1 activity. Match & Learn is also
the most used activity on the platform (128 lessons), so phase 1 reaches most
learners. Ship each phase backend first: the column is additive and the old frontend
ignores it.

## 7. Rollout

- **Migration:** `.env` points both `DATABASE_URL` and `DIRECT_DATABASE_URL` at prod.
  Override **both** for local tests. Apply to prod on purpose, at deploy.
- **Content:** admins write the feedback in SectionModal. I can draft Element 1
  feedback for the client to check; any direct DB write needs a go-ahead and a
  rollback file, as with the test quizzes.
- **Evidence:** screenshots of the wrong / right / reveal states in Element 1.

## 8. Testing

- Backend unit and service tests (§5 backend, item 7).
- Frontend unit tests for `activity-feedback.ts` per type and for the reveal hook.
- Manual matrix per type: no feedback / with feedback × first wrong, second wrong,
  reveal, right first time, reopen completed, reload; once as a version-pinned
  learner (review link to a lesson their version lacks must be hidden).

## 9. Risks and open points

- Element 1 has 8–9 activities per course to write feedback for (§1a), across the
  two NEBOSH courses and the TEST copy. That content is the real bottleneck, not the
  code.
- The feedback ships in the learner payload, so all the whys are visible in dev
  tools. The answer keys already are; fine for practice.
- A review link can point into a locked chapter, the same gap as quizzes.
- The three Match & Learn lessons that shared item ids (§1a) were fixed on 1 Dec
  2026 (second copy of `item-3` renamed); none are left.
- A reveal means a completed activity no longer proves mastery. Phase 4 is the fix
  if that ever matters.
