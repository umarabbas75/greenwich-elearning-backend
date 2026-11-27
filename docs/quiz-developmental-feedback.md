# Chapter quiz — developmental feedback

**Why:** after answering a chapter quiz question, a learner must be told *why* the
answer is right or wrong and pointed to the relevant lesson. A bare "correct /
incorrect" or "try again" is not enough. Evidence is first needed for NEBOSH
Element 1.

## Data

`quizzes.feedback JSONB NULL` (migration `20261124120000_quiz_feedback`, additive).
Everything in it is optional.

```jsonc
{
  // Per answer option — right or wrong.
  "options": {
    "<optionKey>": {
      "text": "<lesson-editor (Tiptap) value>",          // why this option is right/wrong
      "review": { "<courseId>": "<sectionId>" }          // lesson to review, any chapter
    }
  },
  // Whole question: shown with every right / every wrong (or partly right)
  // answer, after the picked options' feedback. The only feedback of
  // ORDERING and MATCHING. The admin form offers "incorrect" for every type
  // and "correct" only for ORDERING / MATCHING.
  "correct":   { "text": "…", "review": { "<courseId>": "<sectionId>" } },
  "incorrect": { "text": "…", "review": { "<courseId>": "<sectionId>" } }
}
```

How `optionKey` is set for each question type, matching how the learner's answer is stored:

| Type | Key |
|---|---|
| Legacy MCQ (`type` null) | option text (same as `answer`) |
| `SINGLE_CHOICE`, `MULTIPLE_CHOICE`, `VISUAL_ACTIVITY` | option `id` |
| `TRUE_FALSE` | `"true"` / `"false"` |
| `FILL_IN_THE_BLANK` | word bank word (matched case-insensitively) |
| `ORDERING`, `MATCHING` | none: they only use `correct` / `incorrect` |

`review` is keyed by **course** because a bank quiz can be shared by several courses,
and the lesson has to be one of the learner's own course. When saving:
- a link to a section of a *different* course is rejected;
- a link to a section that no longer exists (deleted, or its course deleted) is dropped,
  so a stale link never blocks saving the question.

Inline `data:image` content is rejected, the same as for lesson content.

`text` is what the lesson editor saves: a JSON envelope carrying `doc` and `html`.
On save, an empty editor (no words and no media) is dropped. If nothing is left at
all, the column is cleared.

## API

- `POST /quizzes` and `PUT /quizzes/:id` accept `feedback`. Sending `null` clears it;
  omitting it leaves the stored value unchanged.
- `GET /quizzes/:id` (admin) returns the stored `feedback`. The admin list
  `GET /quizzes` leaves it out because it can be large.
- `GET /quizzes/review-lessons/:courseId` (admin) returns the course's live lessons
  in unit › chapter › lesson order:
  `[{ sectionId, title, chapterId, chapterTitle, moduleTitle }]`. It is used by the
  lesson picker.
- `POST /quizzes/checkQuiz` also returns `data.feedback`:
  ```jsonc
  {
    "explanations": [
      { "option": "a) Avoid prosecution" | null,   // null = whole-question block
        "isCorrect": false | null,
        "text": "<rich text>" | null,
        "review": { "sectionId", "title", "chapterId", "chapterTitle", "moduleId" } | null }
    ],
    "selected": ["a) Avoid prosecution"],          // options picked ([] for ordering/matching)
    "answerItems": [                                // the learner's answer, item by item
      { "label": "a) Avoid prosecution", "isCorrect": false }
    ],
    "missed": 0                                     // multi-select: right options not picked
  }
  ```
  - There is one block for each picked option that has feedback, right or wrong.
  - Then the whole-question block for the outcome (`correct` or `incorrect`), if one is
    written. For a wrong answer it covers what option feedback cannot, such as a right
    option the learner missed.
  - `answerItems` marks the learner's **own** answer, never the right one:
    - choice types: each option they picked;
    - ORDERING: their order (`"1. …"`), each position marked right or wrong;
    - MATCHING: each left item with what they matched it to (`"Fire → Mask"`).

    The card lists them when there is more than one item. The results summary always
    lists them.
  - `missed` (multi-select only) is how many right options the learner did not pick. It
    gives the number, never which ones, so a partial answer like "Fuel ✓ Heat ✓" is
    not mistaken for a full one.
  - Option keys match exactly; only a fill-in word ignores case.
  - For a one-answer question, the block's `isCorrect` follows the stored grade.
  - If the answer key was edited after the learner answered (their answer would be
    graded differently now), the per-option blocks would contradict their grade, so
    only the whole-question block for the grade they got is returned, and
    `answerItems` carry `isCorrect: null` (unmarked).
  `review` is resolved for the learner's course, and links to other courses are dropped.
- `GET /quizzes/getAllAssignQuizzes/:chapterId` (learner): each **answered** row
  carries `feedback` (same shape) and `systemScore`, the partial credit in [0, 1]
  (null for legacy), so the summary can show "Partly correct" and score the attempt
  the way the server does. Unanswered rows carry `feedback: null`. The
  feedback explains the answer, so it is never sent before the question is answered.

## Behaviour change: one graded answer per question per attempt

`checkQuiz` no longer overwrites an answer that is already stored. Without this, a
learner who saw the feedback could resubmit and turn a wrong answer into a right one.
It returns the stored result with `alreadyAnswered: true` instead. That also covers
two first answers sent together (a double click, two tabs): the one that loses the
race gets the stored result rather than a unique-constraint error. The learner page
then shows the saved answer and tells the learner it was already answered.
`retakeChapterQuiz` still clears the answers for a new attempt. A row written before a
quiz was converted to a typed quiz (legacy `answer` only) still counts as unanswered.

## Results not recorded after a retake

`GET /quizzes/getChapterQuizzesReport/:chapterId` now also returns
`hasUnrecordedAnswers`: true when an answer was saved after the result was last
recorded. That happens on a retake whose results save failed. When every question is
answered, the learner page records the result again. Re-recording is safe because
the report keeps a pass and the best score; it only adds one to `totalAttempts`.

## Also fixed: VISUAL_ACTIVITY grading

The grader read a visual question's right options only from `options[].isCorrect`
(the assessment shape). The admin quiz form stores them as `correctOptionIds`, so
every visual quiz question built in the form scored 0. It now accepts both shapes
(`visualActivityCorrectIds` in `src/utils/question-grading.ts`), and assessments are
unchanged. Answers already stored keep their old grade; only new answers are affected.

As of 26 Nov 2026 prod had no VISUAL_ACTIVITY quiz questions, so no stored answer was
affected and nothing needed re-grading.

## Versioning

- Feedback lives on the bank quiz, like the question text, so it is not part of the
  version manifest or its fingerprint. Saving feedback never publishes a version.
- Pinned learners get the current feedback for the quizzes their version serves.
- A review lesson is only offered if the learner's own version serves it. The learner
  page checks this against that chapter's learner lesson list before it shows the link.

## Learner flow (frontend)

1. The learner answers and sees a feedback card under the question. The question does
   not jump ahead.
2. If a lesson is set, a "Review" or "Read more" link opens it in a side panel, from
   any chapter. The learner never leaves the quiz, and no lesson progress, time or
   "last seen" is recorded. Activity lessons open their own page; the quiz then
   resumes at the next unanswered question.
3. "Next question" moves on. After the last answer the attempt is recorded right away,
   as before, and "See results" opens the summary. The summary shows each answer with
   its feedback.

Answers are still saved one question at a time. A learner who leaves mid-quiz resumes
at the first unanswered question. Scores and pass/fail are still graded on the server
from the stored answers.

## Rollout

1. Apply the migration to prod (`prisma migrate deploy`; additive, nullable column).
   **Note:** `prisma migrate` uses `DIRECT_DATABASE_URL`. To target any other
   database, override both URLs.
2. Deploy the backend.
3. Deploy the frontend.

Before step 2, the frontend still works: learners see Correct/Incorrect with no
explanation, and the admin form's feedback is silently dropped.
