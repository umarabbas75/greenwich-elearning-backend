# Lesson activities — developmental feedback (research and proposal)

**Status:** proposal, waiting on the product decisions in section 5. The research was
done on 28 Nov 2026, from the code in both repos and public docs. Re-check the code
before building.

The chapter quiz version is already built and documented in
[quiz-developmental-feedback.md](quiz-developmental-feedback.md). Several of its
pieces are reused below.

The reviewer's action point says feedback must not "just confirm accuracy or prompt
another attempt". Every lesson activity fails that today.

## 1. Inventory

There are six activity kinds. EMBED and AUTO_GRADED_QUESTION are in the enum, but
nothing uses them. SCORM lessons carry their own feedback inside the package, so
they're out of scope.

| Activity | How admins author it | Answer key | Key in the learner's browser? | Feedback now |
|---|---|---|---|---|
| Visual activity (lesson type) | SectionModal: question, image, options ticked correct | `sections.options[].isCorrect` | Yes | "Not quite — adjust your choices and check again." It never says which pick is wrong |
| Ordering (lesson type) | SectionModal: steps typed in the right order | `items` + `config.correctOrder` | Yes. `config` is stripped, but `items` arrive in the right order and the page uses that order as the key (`orderingCorrectOrder`). The screen shuffles them, so this only shows in dev tools | "Not quite — try reordering, then check again." |
| Matching (lesson type) | SectionModal: left/right pairs | `config.pairs` | Yes. Right sides are shuffled but keep their pair's id | Checks once every row is filled; rows turn red/green |
| Match & Learn (lesson type) | SectionModal: items, each with a category | `items[].correctCategory` | Yes | Pop-up: "Not quite right… X of N matched correctly… Reset and give it another try". Wrong items aren't marked, but the footer's live "Correct: X/N" gives away every drop |
| Embedded MCQ (block in a text lesson) | Editor block: question, options, one right answer, optional plain-text explanation | Lesson body (`data-correct`) | Yes | "Not quite", but it **highlights the right option on the first wrong check** (`showCorrect` in EmbeddedMcq.tsx), plus one explanation for both outcomes |
| Flashcards (lesson type or block) | Front/back text or image | None | n/a | Flip only |

Where the code is:
- **Frontend activities:** `src/app/(coursePage)/studentNewCourse/_components/` (LessonOrderingActivity.tsx, VisualActivity.tsx, MatchAndLearnActivity.tsx and siblings).
- **Embedded MCQ:** `src/components/course/tiptap/EmbeddedMcq.tsx` and `src/lib/course/tiptap/nodes/mcq.ts`.
- **Lesson page:** `src/app/(coursePage)/studentNewCourse/[...slug]/page.tsx`.
- **Admin authoring:** `src/app/(dashboard)/course/[courseId]/[moduleId]/[chapterId]/_components/SectionModal.tsx`.
- **Backend pinned lessons:** `loadPinnedCurriculum` in `src/course-version/course-version.manifest.ts`.

Across all of them:
- **Tries and grading:** tries are unlimited. Nothing is graded on the server. The browser checks the answer, and Submit unlocks only on a fully right answer. It then posts plain progress, with no answer attached.
- **Stored:** `section_time_spent.totalAttempts`, for the four standalone types only. `isCorrect` is sent but thrown away, and counting stops at completion. Embedded MCQ and flashcard progress lives only in page state, so a reload resets it.
- **Gating:** a lesson completes only when its activity is solved. A chapter completes only when every lesson does (`isChapterComplete`), and the next chapter stays locked until then (free-roam emails aside). Embedded blocks hold back the text lesson's Next button. **A learner who can't solve an activity is stuck**, with no hint and no way past.
- **After completion:** completed standalone activities reopen with the right answer filled in.
- **Versioning:** lesson content isn't in the version manifest, which holds ids only. The fingerprint hashes structure only, and pinned learners get live section rows by id. So editing feedback won't publish a version, and everyone sees the current text. One catch: `loadPinnedCurriculum` copies a fixed list of fields, so a new column must be added there.

## 2. Practice

- **Storyline 360:** feedback is set per question, or per choice. Per choice works only for choice and hotspot types, so drag-and-drop and sequence questions get one message each. With extra attempts there's a "Try again" layer, the usual place for a hint [A1, A2].
- **Rise 360:** knowledge checks are "ungraded". Feedback can be the same for any response, split correct/incorrect, or set per choice. Retries can be limited, and "When answered incorrectly, reveal all, show selected, or hide all answers" [B1]. Sorting gives instant feedback and sends wrong cards back [B3].
- **H5P:** each option can have a tip (shown before checking) and messages for chosen and not chosen. "Show Solution" is on by default, and so is "Require answer before the solution can be viewed" [C1]. Drag and drop has right/wrong messages per drop zone [C2].
- **Moodle Lesson:** each answer has its own response. The learner can "try it again for no point credit, or continue". At the attempt limit "the next page of the lesson is displayed": it moves on and doesn't reveal [D2].
- **Evidence:** explanations beat bare right/wrong, with an effect size of 0.49 against 0.05. Just showing the right answer scores 0.32 [E2]. "Try again" is the 0.05 kind. From Shute [E1]:
  - elaborated feedback is "an explanation about why a specific response was correct or not and may allow the learner to review part of the instruction";
  - "Do not let learners see answers before trying";
  - "Avoid using progressive hints that always terminate with the correct answer";
  - error flagging "highlights errors in a solution, without giving correct answer";
  - "For low-achieving learners, use correct response and some kind of elaboration feedback."

**Should the quiz rule (never reveal the answer before a pass) carry over? Not as it
stands.** It protects a graded test that can be retaken. Activities are ungraded
practice, and their answers are lesson content anyway. Endless "try again" is the
weakest kind of feedback, and here it's also a dead end. The tools split the same
way: practice tools offer the solution after an attempt, and strict hiding is kept
for graded quizzes. Keep what the evidence supports:
1. No answer before a real attempt: "Show answer" appears only after the first Check.
2. A wrong try explains the learner's own picks, flags the wrong items and links a lesson, without naming the answer.
3. After 2 wrong checks, or when the learner asks, reveal the answer along with the "why".
4. Don't copy chapter-quiz questions into activities, so a reveal can't leak quiz answers.

Answer keys already reach the browser for every type. That's fine for practice.
Checking on the server matters only if results should count.

## 3. Proposal

**Shared pieces (about 3 days in total)**
- **Storage:** a new nullable `sections.feedback` JSONB column, shaped like `quizzes.feedback`. Each option, item or pair gets an entry keyed by id, plus `correct` and `incorrect`, each as `{ text, review }`. A section belongs to one course, so `review` can be a single section id. Reuse the cleaning in `src/quiz/quiz-feedback.ts` (it drops empty editors, `data:` images and dead links). Embedded blocks keep their feedback in node attributes inside the lesson body, so they need no migration.
- **Admin:** export `FeedbackEntryEditor` and `ReviewLessonPicker` from the frontend's QuizFeedbackFields.tsx (both internal today). Put one under each option or item in SectionModal, using `/quizzes/review-lessons/:courseId`. Reuse the `answer-giveaways.ts` warnings on text shown after a wrong answer.
- **Learner:** reuse `AnswerFeedback` (from QuizFeedbackPanel.tsx) and ReviewLessonSheet. A shared hook counts wrong checks and unlocks "Show answer". After a reveal, fill in the answer (as the completed view already does) and enable Submit.
- **Versioning:** no impact for any type. Add the column to `loadPinnedCurriculum`, and hide review links to lessons the learner's version doesn't serve, as quizzes do.

| Activity | Feedback | A wrong try shows | The reveal shows | Effort |
|---|---|---|---|---|
| Visual | Why for each option, correct/incorrect text, lesson | Picks marked right/wrong with their whys, general text, Review link | Right options with their whys | M, 2 d |
| Embedded MCQ | Why for each option (plain text; a rich editor inside a block is awkward), lesson. The current explanation becomes the correct/reveal text | The pick's why and the link; it no longer shows the right option | Right option and explanation | M, 2 d; the editor needs the course id passed in |
| Ordering | Correct/incorrect text, optional "why here" per step | Each position flagged right/wrong, general text, link | Right order with step notes | M, 2 d |
| Matching | Why for each pair, general text | Wrong rows flagged (already done), general text, whys for right rows | Remaining rows filled in with their whys | M, 2 d |
| Match & Learn | Why for each item, general text | Wrong items flagged instead of the pop-up; footer says "Placed X/N" | Items in the right categories with their whys | M–L, 2–3 d; legacy items can share ids, so make ids unique before keying feedback |
| Flashcards | Optional lesson link per card; optional "Got it / Still learning" | n/a | The back of the card is already the answer | S, 1 d |

## 4. Phases

0. Get the product decisions. Build the shared column, editors, feedback card and reveal hook.
1. The types Element 1 uses, starting with Visual activity and the embedded MCQ. They're closest to the quiz's choice types, reuse the most, and this fixes the MCQ's instant reveal.
2. Ordering and Matching.
3. Match & Learn (with the live-count fix), then flashcards if wanted.
4. Optional, 3–4 d: a server endpoint that checks answers, returns feedback, and records first-try-right and revealed. Only needed if results should count as evidence.

## 5. Questions for the product owner

1. Is it OK to reveal answers in activities? After how many wrong checks, and should "Show answer" unlock after the first check?
2. After a reveal, does the lesson complete, or must the learner still enter the answer?
3. Should activity results (right on the first try, revealed) be recorded and reported? That decides whether answers are checked on the server.
4. Which activity types does NEBOSH Element 1 use, and which must be covered for the reviewer?
5. Do all types need feedback per option or item, or is a general message plus a lesson enough for ordering and Match & Learn?
6. Should the embedded MCQ keep revealing the answer straight away?
7. Are flashcards in scope?
8. Who writes the feedback for existing Element 1 activities, and what shows when none is written?

## Sources

- A1 https://www.articulatesupport.com/article/Storyline-360-Choosing-Feedback-and-Branching-Options
- A2 https://www.articulatesupport.com/article/Storyline-360-Choosing-the-Number-of-Attempts-for-Graded-Questions
- B1 https://www.articulatesupport.com/article/Rise-How-to-Use-Knowledge-Check-Blocks
- B3 https://www.articulatesupport.com/article/Rise-How-to-Use-Sorting-Activity-Blocks
- C1 https://raw.githubusercontent.com/h5p/h5p-multi-choice/master/semantics.json
- C2 https://raw.githubusercontent.com/h5p/h5p-drag-question/master/semantics.json
- D2 https://raw.githubusercontent.com/moodle/moodle/MOODLE_405_STABLE/mod/lesson/lang/en/lesson.php
- E1 Shute 2008, "Focus on Formative Feedback": https://myweb.fsu.edu/vshute/pdf/shute%202008_b.pdf
- E2 Van der Kleij, Feskens & Eggen 2015: https://people.acer.org/en/publications/effects-of-feedback-in-a-computer-based-learning-environment-on-s/
