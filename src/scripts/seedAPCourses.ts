/**
 * seedAPCourses.ts
 *
 * One Firestore course document per AP subject (e.g. "AP Biology"),
 * except immutable AP Statistics editions.
 * All units are flattened into sequential lessons; each lesson carries
 * `unitNumber` and `unitName` so the client can group them visually.
 *
 * Usage:
 *   npx ts-node src/scripts/seedAPCourses.ts            # seed new subjects (skip existing)
 *   npx ts-node src/scripts/seedAPCourses.ts --update   # overwrite unversioned subjects only
 *   npx ts-node src/scripts/seedAPCourses.ts --delete   # delete unprotected ap_catalog courses only
 */

import "../config/firebaseConfig";
import { db } from "../config/firebaseConfig";
import admin from "firebase-admin";
import * as fs from "fs";
import * as path from "path";
import planetThemes from "../data/planet_themes.json";
import { AP_EXAMS, APLesson, APUnit } from "../data/apCatalog/index";
import { APExam } from "../data/apCatalog/types";
import { AP_STATISTICS_SUBJECT, AP_STATISTICS_2027_ID, AP_STATISTICS_2027_VERSION, AP_STATISTICS_2027, isStatistics2027 } from "../data/apCatalog/statisticsVersion";

const GENERATED_DIR = path.join(__dirname, "../data/apCatalog/generated");

// ─── Subject tag mapping ──────────────────────────────────────────────────────
// Keys must exactly match the apSubject strings used in unitCatalog.ts and the
// hand-crafted AP_EXAMS entries, since that's what gets stored in Firestore.
const AP_SUBJECT_TAGS: Record<string, string> = {
  // STEM — keys match official College Board names = unitCatalog apSubject values
  "AP Biology":                                    "Science",
  "AP Chemistry":                                  "Science",
  "AP Environmental Science":                      "Science",
  "AP Physics 1: Algebra-Based":                   "Science",
  "AP Physics 2: Algebra-Based":                   "Science",
  "AP Physics C: Mechanics":                       "Science",
  "AP Physics C: Electricity and Magnetism":       "Science",
  // Math
  "AP Calculus AB":                                "Math",
  "AP Calculus BC":                                "Math",
  "AP Precalculus":                                "Math",
  "AP Statistics":                                 "Math",
  // CS
  "AP Computer Science A":                         "CS",
  "AP Computer Science Principles":                "CS",
  // Social Studies
  "AP African American Studies":                   "History",
  "AP Comparative Government and Politics":        "Gov & Politics",
  "AP Human Geography":                            "Geography",
  "AP Macroeconomics":                             "Economics",
  "AP Microeconomics":                             "Economics",
  "AP Psychology":                                 "Social Science",
  "AP United States Government and Politics":      "Gov & Politics",
  "AP United States History":                      "History",
  "AP European History":                           "History",
  "AP World History: Modern":                      "History",
  // Humanities
  "AP Art History":                                "Arts",
  "AP English Language and Composition":           "English",
  "AP English Literature and Composition":         "English",
  "AP Music Theory":                               "Arts",
  "AP Seminar":                                    "Research",
  "AP Research":                                   "Research",
  // Languages
  "AP Chinese Language and Culture":               "Language",
  "AP French Language and Culture":                "Language",
  "AP German Language and Culture":                "Language",
  "AP Italian Language and Culture":               "Language",
  "AP Japanese Language and Culture":              "Language",
  "AP Latin":                                      "Language",
  "AP Spanish Language and Culture":               "Language",
  "AP Spanish Literature and Culture":             "Language",
};

// ─── Load generated JSON exams ────────────────────────────────────────────────

function loadGeneratedExams(): APExam[] {
  if (!fs.existsSync(GENERATED_DIR)) return [];
  return fs
    .readdirSync(GENERATED_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(path.join(GENERATED_DIR, f), "utf8")) as APExam);
}

/**
 * Merge hand-crafted TypeScript exams with AI-generated JSON exams.
 * Hand-crafted entries take precedence when both define the same apSubject.
 */
function getAllExams(): APExam[] {
  const handCrafted = AP_EXAMS.filter(e => e.apSubject !== AP_STATISTICS_SUBJECT);
  const generated   = loadGeneratedExams();
  const handCraftedSubjects = new Set(handCrafted.map((e) => e.apSubject));
  return [
    ...handCrafted,
    ...generated.filter((e) => e.apSubject !== AP_STATISTICS_SUBJECT && !handCraftedSubjects.has(e.apSubject)),
    AP_STATISTICS_2027,
  ];
}

// ─── Planet theming helpers ───────────────────────────────────────────────────

function pickPlanet(usedPlanets: Set<string>): string {
  const all       = planetThemes.planets as string[];
  const available = all.filter((p) => !usedPlanets.has(p));
  const pool      = available.length > 0 ? available : all;
  return pool[Math.floor(Math.random() * pool.length)];
}

function buildPlanetDescription(planetName: string, terms: string[]): string {
  const templates =
    (planetThemes.descriptions as Record<string, string[]>)["StrongReview"] ?? [];
  let template = templates[Math.floor(Math.random() * templates.length)] ?? "";
  template = template.replace("{planet}", planetName);
  template = template.replace("{term1}", terms[0] ?? "");
  template = template.replace("{term2}", terms[1] ?? "");
  template = template.replace("{term3}", terms[2] ?? "");
  return template;
}

// ─── Build one Firestore lesson doc ──────────────────────────────────────────

function buildLessonObject(
  lesson: APLesson,
  lessonNumber: number,
  unit: APUnit,
  usedPlanets: Set<string>
): Record<string, unknown> {
  const planetName = pickPlanet(usedPlanets);
  usedPlanets.add(planetName);

  const terms            = lesson.flashcards.map((fc) => fc.term);
  const planetDescription = buildPlanetDescription(planetName, terms);

  const speakOrWrite =
    lessonNumber % 2 === 0
      ? { speakQuestion: { prompt: "Explain everything you remember about this lesson.", options: terms, lessonType: "speakAll" } }
      : { writeQuestion: { prompt: "Write everything you remember about this lesson.",   options: terms, lessonType: "writeAll" } };

  return {
    lessonNumber,
    // Unit context — lets the client group and label lessons by unit
    unitNumber: unit.unitNumber,
    unitName:   unit.unitName,
    flashcards:     lesson.flashcards,
    multipleChoice: lesson.multipleChoice,
    fillInTheBlank: lesson.fillInTheBlank,
    planetName,
    planetDescription,
    ...speakOrWrite,
  };
}

// ─── Find existing course doc for an apSubject ───────────────────────────────

async function findExistingCourseId(apSubject: string): Promise<string | null> {
  const snap = await db
    .collection("courses")
    .where("courseType", "==", "ap_catalog")
    .where("apSubject", "==", apSubject)
    .limit(1)
    .get();
  return snap.empty ? null : snap.docs[0].id;
}

// ─── Generate a human-readable course description ────────────────────────────

function buildCourseDescription(exam: APExam): string {
  const unitNames = exam.units.map((u) => u.unitName);
  if (unitNames.length <= 3) return `Covers ${unitNames.join(", ")}.`;
  return `Covers ${unitNames.slice(0, 3).join(", ")}, and ${unitNames.length - 3} more unit${unitNames.length - 3 > 1 ? "s" : ""}.`;
}

// ─── Write (create or update) one course per AP subject ──────────────────────

async function writeCourse(exam: APExam, existingId: string | null): Promise<void> {
  const usedPlanets = new Set<string>();
  const lessons: Record<string, Record<string, unknown>> = {};
  let lessonCount = 0;

  // Flatten all units' lessons into sequential lesson1, lesson2, ...
  for (const unit of exam.units) {
    for (const lesson of unit.lessons) {
      lessonCount++;
      lessons[`lesson${lessonCount}`] = buildLessonObject(lesson, lessonCount, unit, usedPlanets);
    }
  }

  const mergedFlashcards = exam.units.flatMap((u) => u.lessons.flatMap((l) => l.flashcards));
  const description      = buildCourseDescription(exam);

  const subjectTag = AP_SUBJECT_TAGS[exam.apSubject] ?? "AP Course";

  const courseData: Record<string, unknown> = {
    title:         exam.apSubject,
    description,
    subject:       exam.apSubject,
    courseType:    "ap_catalog",
    apSubject:     exam.apSubject,
    tags:          [subjectTag],
    createdBy:     "system",
    createdByName: "Lumi",
    visibility:    "Public",
    hasEmbeddings: false,
    mergedFlashcards,
    summary:       "",
    // Stored so the catalog list endpoint doesn't need subcollection counts
    unitCount:     exam.units.length,
    lessonCount,
    updatedAt:     admin.firestore.FieldValue.serverTimestamp(),
  };

  let courseRef: FirebaseFirestore.DocumentReference;

  if (existingId) {
    courseRef = db.collection("courses").doc(existingId);
    await courseRef.update(courseData);
    // Delete existing lessons before rewriting so removed lessons don't linger
    const oldLessons = await courseRef.collection("lessons").get();
    const delBatch   = db.batch();
    oldLessons.docs.forEach((d) => delBatch.delete(d.ref));
    await delBatch.commit();
  } else {
    courseRef = db.collection("courses").doc();
    await courseRef.set({
      ...courseData,
      savedCount: 0,
      createdAt:  admin.firestore.FieldValue.serverTimestamp(),
    });
  }

  // Write all lessons in batches of 500 (Firestore batch limit)
  const lessonEntries = Object.entries(lessons);
  for (let i = 0; i < lessonEntries.length; i += 500) {
    const batch = db.batch();
    lessonEntries.slice(i, i + 500).forEach(([lessonId, lessonData]) => {
      batch.set(courseRef.collection("lessons").doc(lessonId), lessonData);
    });
    await batch.commit();
  }

  // Write unit notes subcollection — one doc per unit
  const unitsWithNotes = exam.units.filter((u) => u.note);
  if (unitsWithNotes.length > 0) {
    if (existingId) {
      // Delete stale note docs before rewriting
      const oldNotes = await courseRef.collection("notes").get();
      const delBatch = db.batch();
      oldNotes.docs.forEach((d) => delBatch.delete(d.ref));
      await delBatch.commit();
    }

    const notesBatch = db.batch();
    for (const unit of unitsWithNotes) {
      notesBatch.set(courseRef.collection("notes").doc(`unit-${unit.unitNumber}`), {
        unitNumber: unit.unitNumber,
        unitName:   unit.unitName,
        content:    unit.note,
        updatedAt:  admin.firestore.FieldValue.serverTimestamp(),
      });
    }
    await notesBatch.commit();
  }

  const noteCount = unitsWithNotes.length;
  const action    = existingId ? "Updated" : "Created";
  console.log(
    `  ✅ ${action} "${exam.apSubject}" (${lessonCount} lessons, ${noteCount} unit notes) → ${courseRef.id}`
  );
}

/**
 * Publish an immutable course edition using a deterministic ID and a single atomic
 * create-only batch. Never overwrite an existing edition or its progress.
 * The existing legacy course and its lesson/notes docs are not read or written.
 */
export async function seedStatistics2027(): Promise<"created" | "exists"> {
  const courseRef = db.collection("courses").doc(AP_STATISTICS_2027_ID);
  const existing = await courseRef.get();
  if (existing.exists) {
    if (!isStatistics2027(existing.id, existing.data()!)) {
      throw new Error("AP Statistics 2027 ID collision or incomplete metadata; refusing to overwrite");
    }
    const [lessons, notes] = await Promise.all([
      courseRef.collection("lessons").get(), courseRef.collection("notes").get(),
    ]);
    const expectedLessons = AP_STATISTICS_2027.units.reduce((sum, unit) => sum + unit.lessons.length, 0);
    const lessonIds = new Set(lessons.docs.map(doc => doc.id));
    const noteIds = new Set(notes.docs.map(doc => doc.id));
    if (lessonIds.size !== expectedLessons ||
        Array.from({ length: expectedLessons }, (_, i) => `lesson${i + 1}`).some(id => !lessonIds.has(id)) ||
        noteIds.size !== AP_STATISTICS_2027.units.length ||
        AP_STATISTICS_2027.units.some(unit => !noteIds.has(`unit-${unit.unitNumber}`))) {
      throw new Error("Existing AP Statistics 2027 edition has unexpected lessons or notes; refusing to overwrite");
    }
    return "exists";
  }

  const exam = AP_STATISTICS_2027;
  const usedPlanets = new Set<string>();
  const lessons = exam.units.flatMap(unit => unit.lessons.map(lesson => ({ lesson, unit })));
  // One atomic write for catalog metadata and all content, below Firestore's 500 operation limit.
  if (1 + lessons.length + exam.units.length > 500) throw new Error("Course edition exceeds batch limit");
  const batch = db.batch();
  const now = admin.firestore.FieldValue.serverTimestamp();
  batch.create(courseRef, {
    title: "AP Statistics (2027)",
    description: "2027 exam edition. " + buildCourseDescription(exam),
    subject: AP_STATISTICS_SUBJECT,
    apSubject: AP_STATISTICS_SUBJECT,
    courseType: "ap_catalog",
    curriculumVersion: AP_STATISTICS_2027_VERSION,
    tags: ["Math"],
    createdBy: "system",
    createdByName: "Lumi",
    visibility: "Public",
    hasEmbeddings: false,
    mergedFlashcards: lessons.flatMap(({ lesson }) => lesson.flashcards),
    summary: "",
    unitCount: exam.units.length,
    lessonCount: lessons.length,
    savedCount: 0,
    createdAt: now,
    updatedAt: now,
  });
  lessons.forEach(({ lesson, unit }, index) => {
    const number = index + 1;
    batch.create(courseRef.collection("lessons").doc(`lesson${number}`),
      buildLessonObject(lesson, number, unit, usedPlanets));
  });
  for (const unit of exam.units) {
    if (!unit.note) throw new Error(`Missing AP Statistics unit note ${unit.unitNumber}`);
    batch.create(courseRef.collection("notes").doc(`unit-${unit.unitNumber}`), {
      unitNumber: unit.unitNumber, unitName: unit.unitName, content: unit.note, updatedAt: now,
    });
  }
  // If concurrent runners race, create preconditions prevent any overwrite.
  // Re-run safely after a collision; don't treat arbitrary failures as success.
  await batch.commit();
  return "created";
}

// ─── Seed ─────────────────────────────────────────────────────────────────────

export async function seed(updateExisting: boolean, subjectFilter?: string): Promise<void> {
  let exams = getAllExams();
  if (subjectFilter) {
    exams = exams.filter(e => e.apSubject.toLowerCase().includes(subjectFilter.toLowerCase()));
    console.log(`🎯 Filtered to ${exams.length} subject(s) matching "${subjectFilter}"\n`);
  }
  console.log(
    updateExisting
      ? `🔄 Seeding AP catalog (update mode)... [${exams.length} subjects]\n`
      : `🌱 Seeding AP catalog (skip mode)...   [${exams.length} subjects]\n`
  );

  for (const exam of exams) {
    if (exam.apSubject === AP_STATISTICS_SUBJECT) {
      const outcome = await seedStatistics2027();
      console.log(`  AP Statistics 2027: ${outcome} (legacy edition untouched)`);
      continue;
    }
    const existingId = await findExistingCourseId(exam.apSubject);

    if (existingId && !updateExisting) {
      console.log(
        `  ⏭  Skipping "${exam.apSubject}" (already seeded — use --update to overwrite)`
      );
      continue;
    }

    await writeCourse(exam, existingId);
  }

  console.log("\n✅ Seed complete.");
}

// ─── Delete all ap_catalog courses ───────────────────────────────────────────

export async function deleteAll(): Promise<void> {
  console.log("🗑  Deleting unprotected ap_catalog courses...\n");

  const snapshot = await db
    .collection("courses")
    .where("courseType", "==", "ap_catalog")
    .get();

  if (snapshot.empty) {
    console.log("  Nothing to delete.");
    process.exit(0);
  }

  let deleted = 0;
  for (const doc of snapshot.docs) {
    const data    = doc.data();
    // Both Statistics editions can have saved users. Never delete them from this bulk tool.
    if (data.apSubject === AP_STATISTICS_SUBJECT || doc.id === AP_STATISTICS_2027_ID) {
      console.log(`  Skipping protected AP Statistics edition ${doc.id}`);
      continue;
    }
    const [lessons, notes] = await Promise.all([
      doc.ref.collection("lessons").get(),
      doc.ref.collection("notes").get(),
    ]);
    const batch = db.batch();
    lessons.docs.forEach((l) => batch.delete(l.ref));
    notes.docs.forEach((n)   => batch.delete(n.ref));
    await batch.commit();
    await doc.ref.delete();
    deleted++;
    console.log(`  🗑  Deleted "${data.title ?? doc.id}" (${lessons.size} lessons, ${notes.size} notes)`);
  }

  console.log(`\n✅ Deleted ${deleted} ap_catalog course(s).`);
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.includes("--delete")) {
    await deleteAll();
  } else {
    const subjectArg = args.find(a => a.startsWith("--subject="));
    const subjectFilter = subjectArg ? subjectArg.replace("--subject=", "") : undefined;
    await seed(args.includes("--update"), subjectFilter);
  }

  process.exit(0);
}

if (require.main === module) {
  main().catch((err) => {
    console.error("❌ Script failed:", err);
    process.exit(1);
  });
}
