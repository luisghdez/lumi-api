# AP Statistics 2027 edition

## Scope
College Board's revised framework applies in 2026–27. Sources:
- [Revisions](https://apcentral.collegeboard.org/courses/ap-statistics/future-revisions)
- [Course and exam description (effective fall 2026), course at a glance pp. 15–17](https://apcentral.collegeboard.org/sites/default/files/pdf/ap-statistics-course-and-exam-description.pdf)

The May 2027 exam uses 42 multiple-choice questions (four choices) and four free-response questions. Lumi's existing learning interactions (flashcards, MCQ, fill-in, alternating speak/write and unit notes) are unchanged; this is curriculum alignment, not a new full-length Bluebook exam simulator.

The checked-in `src/data/apCatalog/ap-statistics-2027.json` is curated, uses original questions/examples and adapted existing in-repo learning material, and is separate from the legacy nine-unit JSON. It contains 27 lessons, 135 flashcards, 54 MCQs, 54 fill-in questions, five unit notes; all questions offer four options and are structurally validated in the test. The removed topics are not tested. The content map below documents scope (topic numbers follow the framework; labels are summaries).

| 2027 unit | Lumi lesson IDs | Framework coverage |
| --- | --- | --- |
| One-variable data and collection | lesson1–lesson6 | 1.1–1.4: questions, variable types, categorical tables/displays; 1.5–1.9: quantitative graphs, summaries, comparisons; 1.10–1.13: data collection, sampling, bias, experimental design |
| Probability and distributions | lesson7–lesson12 | 2.1–2.2: two-way tables and conditional proportions; 2.3–2.7: simulation, probability, exclusivity, conditional and independent events; 2.8–2.10: random variables, parameters, binomial; 2.11–2.12: Normal and sampling distributions/CLT |
| Categorical inference | lesson13–lesson19 | 3.1–3.2: estimators and sampling proportions; 3.3–3.8: intervals, tests, p-values and errors; 3.9–3.13: two-proportion sampling, intervals/tests; 3.14–3.15: chi-square homogeneity and independence |
| Quantitative inference | lesson20–lesson24 | 4.1–4.5: sampling means, intervals and tests; paired differences; 4.6–4.10: independent means and inference |
| Regression | lesson25–lesson27 | 5.1–5.5: scatterplots, correlation, linear model, residuals, least squares |

## Integration with activation analytics (#28)
Use the shared transactional enrollment path from #28 rather than a separate AP-only path. The course version and tags are preserved with each new enrollment; retrying the same save or completion cannot double-increment the saved count, emit a second activation event or award XP twice. Legacy and new progress remain separate by course ID, but the first-lesson milestone is learner-level. Existing users who already completed a legacy lesson do not count as newly activated when joining the 2027 version.

## Safe rollout
1. Merge/deploy this backend before seeding. The existing AP catalog endpoint keeps serving legacy AP Statistics until the new edition is present. The client uses the returned course ID and unit count, so no app model/schema change is required for selecting the new version. Native UI still needs a staging smoke test.
2. Review content and verify the target Firebase project explicitly. From source using the normal Firebase credential setup for **staging first**, run:
   ```sh
   npx ts-node src/scripts/seedAPCourses.ts --subject="AP Statistics"
   ```
   Do not use `--delete` or `--update` for the rollout. The command creates only the new deterministic ID `ap-statistics-2027`, version 2027, with 33 create-only writes (course, lessons, notes) in one atomic batch. Repeated runs leave the existing edition untouched; unexpected collisions fail closed. Legacy course IDs and their lesson/notes/progress docs are never changed by this seed. The bulk-delete path now skips all AP Statistics editions. The current generation outline uses the updated five units; the generic generated Stats JSON (including `--force` generation output) is intentionally not used for publishing this curated version.
3. Verify using a staging test user:
   - Catalog exposes one AP Statistics row with five units and 27 lessons, new ID. The general/featured browse pages label legacy and 2027 editions separately (no pagination changes).
   - Existing saved old course resolves its original content and completions; opening it again doesn't reset progress. Save the new version and verify clean independent progress, five notes, lesson playback and completion; reopen it and verify progress is still present.
   - Confirm no new legacy or unrelated course writes, and no duplicate saved counts.
4. Only after approval and the same checks in staging, run the targeted command against the verified production project. No automatic seed on deploy. If activation must be rolled back after enrollments, revert the catalog selection to legacy in a forward fix while retaining both course IDs and progress. Do not delete the version or reuse its lesson IDs. Any future materially changed edition requires a new course ID and version selection rule.

## Repeatable local test
Use a fresh, disposable Firestore emulator (official Firestore emulator 1.20.2, Java 21); no production credentials. Start it on the loopback interface; use a separate isolated project from the activation emulator suite:
```sh
java -jar cloud-firestore-emulator-v1.20.2.jar --host 127.0.0.1 --port 8687 \
  --project_id demo-lumi-apstats --single_project_mode true --single_project_mode_error true
npm ci
npx tsc --noEmit
FIRESTORE_EMULATOR_HOST=127.0.0.1:8687 node --test tests/ap-statistics-2027.test.cjs
```
The test uses synthetic token verification and actual Firebase Admin SDK against the emulator, the actual seeder, Fastify routes and saved-course transactions. It refuses a non-loopback host or a nonempty courses collection. It also exercises atomic failure on an orphan document, reseed/update/bulk-delete protection, retry/concurrent enrollment, old and new progress, notes and generic listings. It does not test production Firebase indexes/credentials, actual iPhone UI or a deployed build.
