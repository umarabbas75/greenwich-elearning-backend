-- Developmental feedback for chapter quiz questions (why an answer is right or
-- wrong, plus the lesson to review). Additive and nullable: existing quizzes
-- keep working unchanged and the previous release simply never reads it.
ALTER TABLE "quizzes" ADD COLUMN "feedback" JSONB;
