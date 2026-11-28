# Chapter quiz — developmental feedback

**Why:** after answering a chapter quiz question, a learner must be told *why* the
answer is right or wrong and pointed to the relevant lesson. A bare "correct /
incorrect" or "try again" is not enough. Evidence is first needed for NEBOSH
Element 1.

## The rule: never reveal the right answer before a pass

Learners can retake a chapter quiz, and a retake is pointless if the first attempt
gave the answers away. So, until the learner passes:

- The learner is told about **what they picked**: each pick marked right or wrong,
  and why. Nothing is said about options they did not pick, not even how many right
  ones they missed. (A count told a learner who picked only wrong options that every
  option left was right.) When every pick is right but the answer is incomplete, the
  page says "You missed at least one right option", which they can tell anyway.
- Admin feedback must not name the right answer in anything a learner sees after a
  wrong or partly right answer: the `incorrect` text, a wrong option's text, and on a
  multi-select question a right option's text (shown with partly right answers too)
  must not name the *other* right options. The admin form says so and warns, without
  blocking the save, when a text uses a right answer's exact words (or, for matching,
  both sides of a pair; for ordering, two or more items). It cannot catch paraphrases.
- ORDERING items and MATCHING's right-hand side are sent **scrambled** (fixed per
  question, so they do not reshuffle on reload; with 3+ items never in the right
  order). Before this, ordering items arrived in the right order, because the form
  saves them in that order. This is in `stripCorrectAnswerFields`, so final
  assessments get it too.
- True/False is the exception: "wrong" there always means the other one.
- **Every option ticked is a guess.** On a multi-select question (multiple choice,
  or visual with several answers), marking each pick would hand over the whole key
  to a learner who simply ticks everything. So when every option is ticked and the
  options are not all right (`tickedEveryOption`), the answer scores 0, no pick is
  marked or explained, the reply has `guessed: true`, and the page says it counts as
  a guess. Ticking every option is graded as usual when every option is right.
  Chapter quizzes only: final assessments grade as before.

Once the learner has **passed** (the pass is kept for good) and every question is
answered, `getAllAssignQuizzes` adds `rightAnswer` to each row and the results
summary shows the right answer for each question they missed. A passed quiz cannot be
retaken (`retakeChapterQuiz` refuses; the results page only offered a retake before a
pass anyway), so revealing the answers cannot help a later attempt.

A shared bank quiz is answered separately in each course's chapter. So its right
answer is withheld while the learner can still answer it in a chapter of another
course they are enrolled in and have not passed. (Removed placements count, since a
pinned learner may still be served them.) This does not cover a course the learner
enrols in later.

Known gaps, visible only with browser dev tools: MATCHING's served right-hand items
keep the pair ids, so the ids link each left item to its match; and the per-question
partial score (`systemScore`) can be worked back to how many options are right.
Closing the first means mapping ids on submit, for quizzes and final assessments.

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
  // and "correct" only for ORDERING / MATCHING. "incorrect" must not name
  // the right answer (see the rule above).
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
  `GET /quizzes` leaves it out because it can be large; each row has `hasFeedback`
  instead, and `?hasFeedback=true|false` filters by it (the quiz bank's "Learner
  feedback" filter). The admin chapter list (`getAllAssignQuizzes`) has
  `hasFeedback` too, so a chapter's coverage shows at a glance.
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
      { "label": "a) Avoid prosecution", "isCorrect": false, "key": "a) Avoid prosecution" }
    ]
  }
  ```
  - There is one block for each picked option that has feedback, right or wrong.
  - Then the whole-question block for the outcome (`correct` or `incorrect`), if one is
    written: for a wrong answer, the key point and a lesson to review.
  - `answerItems` marks the learner's **own** answer, never the right one:
    - choice types: each option they picked;
    - ORDERING: their order (`"1. …"`), each position marked right or wrong;
    - MATCHING: each left item with what they matched it to (`"Fire → Mask"`).

    The card lists them when there is more than one item. The results summary always
    lists them. A picked option also has `key` (option id, legacy option text,
    `"true"`/`"false"` or the word), so the page marks that option red or green on the
    question itself, as the legacy view always did. Options not picked are never marked.
  - There is no count of right options missed (an earlier `missed` field was removed:
    see the rule above).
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
  the way the server does. Unanswered rows carry `feedback: null`: feedback is about
  the learner's answer, so it is never sent before the question is answered. After a
  pass (and with every question answered) each row also carries `rightAnswer`, a list
  of labels: the right option(s), word or True/False, the right order (`"1. …"`) or
  the right matches (`"left → right"`). A row whose quiz the learner can still answer
  in another course's chapter they have not passed has no `rightAnswer`.

## Behaviour change: one graded answer per question per attempt

`checkQuiz` no longer overwrites an answer that is already stored. Without this, a
learner who saw the feedback could resubmit and turn a wrong answer into a right one.
It returns the stored result with `alreadyAnswered: true` instead. That also covers
two first answers sent together (a double click, two tabs): the one that loses the
race gets the stored result rather than a unique-constraint error. The learner page
then shows the saved answer and tells the learner it was already answered.
`retakeChapterQuiz` still clears the answers for a new attempt, but only before a pass:
after a pass it returns 400, because the right answers are shown then. A row written
before a quiz was converted to a typed quiz (legacy `answer` only) still counts as
unanswered.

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
(`visualActivityCorrectIds` in `src/utils/question-grading.ts`). The assessment
question form stores `correctOptionIds` too, so new attempts on form-built visual
assessment questions now score correctly as well (they also scored 0 before).
Answers already stored keep their old grade; only new answers are affected.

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
   its feedback. After a pass the page reloads the questions, and the summary also
   shows the right answer for each question the learner missed.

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
