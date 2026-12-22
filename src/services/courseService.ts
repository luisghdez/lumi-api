import { admin, db } from "../config/firebaseConfig";
import { AP_STATISTICS_SUBJECT, AP_STATISTICS_2027_ID, isStatistics2027, statisticsTitle } from "../data/apCatalog/statisticsVersion";

export interface LessonData {
  [key: string]: any;
}

export interface Flashcard {
  term: string;
  definition: string;
}

export type CourseType = "standard" | "ap_catalog";

export interface CourseMeta {
  title: string;
  description: string;
  createdBy: string;
  createdByName?: string;
  hasEmbeddings?: boolean;
  visibility?: string;
  // AP catalog fields — only present when courseType === "ap_catalog"
  courseType?: CourseType;
  apSubject?: string;
}

export interface CourseContent {
  lessons: Record<string, LessonData>;
  mergedFlashcards: Flashcard[];
  summary: string;
}

export interface SavedCourse {
  id: string;
  hasEmbeddings: boolean;
  totalLessons: number;
  completedLessons: number;
  savedCount: number;
  createdBy?: string;
  createdByName?: string;
  [key: string]: any;
}

export interface PaginatedCoursesResponse {
  courses: SavedCourse[];
  totalCount: number;
  hasNextPage: boolean;
}

export interface AllCourse {
  id: string;
  hasEmbeddings: boolean;
  lessonCount: number;
  savedCount: number;
  createdBy?: string;
  createdByName?: string;
  [key: string]: any;
}

export interface PaginatedAllCoursesResponse {
  courses: AllCourse[];
  totalCount: number;
  hasNextPage: boolean;
}

/**
 * Creates an empty course document in Firestore and returns its new ID.
 * Only metadata fields are written here; lessons & flashcards come later.
 */
export async function createCourseMeta(meta: CourseMeta): Promise<string> {
  try {
    // System-created courses (e.g. AP catalog) skip the user lookup
    let createdByName = meta.createdByName || "Unknown User";
    if (meta.createdBy !== "system") {
      try {
        const userDoc = await db.collection("users").doc(meta.createdBy).get();
        if (userDoc.exists) {
          const userData = userDoc.data();
          createdByName = userData?.name || userData?.displayName || "Unknown User";
        }
      } catch (userError) {
        console.warn(`⚠️ Could not fetch user name for ${meta.createdBy}:`, userError);
      }
    }

    const courseRef = db.collection("courses").doc();

    const courseDoc: Record<string, unknown> = {
      title:         meta.title,
      description:   meta.description,
      createdBy:     meta.createdBy,
      createdByName: createdByName,
      hasEmbeddings: meta.hasEmbeddings || false,
      visibility:    meta.visibility || "Private",
      courseType:    meta.courseType || "standard",
      createdAt:     admin.firestore.FieldValue.serverTimestamp(),
    };

    // Write AP-specific fields only when present
    if (meta.courseType === "ap_catalog") {
      if (meta.apSubject !== undefined) courseDoc.apSubject = meta.apSubject;
    }

    await courseRef.set(courseDoc);
    console.log(`📖 Reserved Course ID: ${courseRef.id} (created by: ${createdByName})`);
    return courseRef.id;
  } catch (error) {
    console.error("❌ createCourseMeta failed:", error);
    throw new Error("Failed to create course metadata");
  }
}

/**
 * Populates the already-reserved course with lessons & flashcards.
 * Uses a batch write to ensure atomicity of sub-collection writes.
 */
export async function updateCourseContent(
  courseId: string,
  content: CourseContent
): Promise<void> {
  try {
    const courseRef  = db.collection("courses").doc(courseId);
    const lessonsRef = courseRef.collection("lessons");
    const batch      = db.batch();

    // 1️⃣ write mergedFlashcards array on the root document
    batch.update(courseRef, {
      mergedFlashcards: content.mergedFlashcards,
      updatedAt:        admin.firestore.FieldValue.serverTimestamp(),
      summary:          content.summary,
    });

    // 2️⃣ write each lesson into the sub-collection
    for (const [lessonId, lessonData] of Object.entries(content.lessons)) {
      const lessonDoc = lessonsRef.doc(lessonId);
      batch.set(lessonDoc, lessonData);
    }

    await batch.commit();
    console.log(`✅ Course ${courseId} content updated (lessons + flashcards).`);
  } catch (error) {
    console.error("❌ updateCourseContent failed:", error);
    throw new Error("Failed to update course content");
  }
}

  export const getUserCoursesFromFirebase = async (userId: string) => {
    try {
      const coursesRef = db.collection("courses").where("createdBy", "==", userId);
      const snapshot = await coursesRef.get();
  
      if (snapshot.empty) {
        console.log("No courses found for this user.");
        return [];
      }
  
      const courses = snapshot.docs.map((doc) => {
        const data = doc.data();
        return {
          id: doc.id,
          ...data,
          hasEmbeddings: data.hasEmbeddings || false,
        };
      });
  
      return courses;
    } catch (error) {
      console.error("Error retrieving courses:", error);
      throw new Error("Failed to fetch courses.");
    }
  };

  export const getUsersSavedCoursesFromFirebase = async (
    userId: string, 
    page: number = 1, 
    limit: number = 10,
    subject?: string
  ): Promise<PaginatedCoursesResponse> => {
    try {
      // Build query based on whether subject filter is provided
      let totalSnapshot;
      let paginatedQuery;
      
      if (subject && subject.trim()) {
        // Query with subject filter
        totalSnapshot = await db
          .collection("users")
          .doc(userId)
          .collection("savedCourses")
          .where("subject", "==", subject.trim())
          .orderBy("lastAttempt", "desc")
          .get();
      } else {
        // Query without subject filter
        totalSnapshot = await db
          .collection("users")
          .doc(userId)
          .collection("savedCourses")
          .orderBy("lastAttempt", "desc")
          .get();
      }

      const totalCount = totalSnapshot.size;

      if (totalCount === 0) {
        console.log(subject ? `No saved courses found for subject: ${subject}` : "No saved courses found for this user.");
        return {
          courses: [],
          totalCount: 0,
          hasNextPage: false
        };
      }

      // Calculate offset
      const offset = (page - 1) * limit;

      // Get paginated results
      if (subject && subject.trim()) {
        // Paginated query with subject filter
        paginatedQuery = db
          .collection("users")
          .doc(userId)
          .collection("savedCourses")
          .where("subject", "==", subject.trim())
          .orderBy("lastAttempt", "desc")
          .offset(offset)
          .limit(limit);
      } else {
        // Paginated query without subject filter
        paginatedQuery = db
          .collection("users")
          .doc(userId)
          .collection("savedCourses")
          .orderBy("lastAttempt", "desc")
          .offset(offset)
          .limit(limit);
      }

      const snapshot = await paginatedQuery.get();
      
      // Fetch savedCount from original course documents in parallel
      const courses = await Promise.all(
        snapshot.docs.map(async (doc) => {
          const data = doc.data();
    
          // Safely extract lessons. Adjust the path below if your Firestore structure differs.
          const lessons = data?.progress?.lessons || {};
    
          // If `lessons` is an object where each key is a lesson,
          // and each lesson has a structure like { completed: boolean }:
          const totalLessons = Object.keys(lessons).length;
          const completedLessons = Object.values(lessons).filter(
            (lesson: any) => lesson.completed
          ).length;

          // Fetch savedCount, createdBy, and createdByName from the original course document
          let savedCount = 0;
          let createdBy = undefined;
          let createdByName = undefined;
          let tags: string[] | undefined = undefined;
          try {
            const courseRef = db.collection("courses").doc(data.courseId || doc.id);
            const courseSnapshot = await courseRef.get();
            if (courseSnapshot.exists) {
              const courseData = courseSnapshot.data();
              savedCount = courseData?.savedCount || 0;
              createdBy = courseData?.createdBy;
              createdByName = courseData?.createdByName;
              // Always use tags from the live course document so existing saved
              // course docs (written before tags were added) show the right tag.
              if (Array.isArray(courseData?.tags)) {
                tags = courseData!.tags as string[];
              }
            }
          } catch (error) {
            console.error(`Error fetching course data for ${data.courseId || doc.id}:`, error);
          }
    
          return {
            id: doc.id,
            ...data,
            hasEmbeddings: data.hasEmbeddings || false,
            totalLessons,
            completedLessons,
            savedCount,
            createdBy,
            createdByName,
            // Override with live course doc tags (covers pre-existing saved docs)
            ...(tags !== undefined && { tags }),
          };
        })
      );

      // Calculate if there are more pages
      const hasNextPage = offset + limit < totalCount;
  
      return {
        courses,
        totalCount,
        hasNextPage
      };
    } catch (error) {
      console.error("Error retrieving saved courses:", error);
      throw new Error("Failed to fetch saved courses.");
    }
  }; 

  // Featured courses: Top 20 most saved courses
  export const getFeaturedCoursesFromFirebase = async () => {
    try {
      // Query for top 20 courses ordered by savedCount (most saved first)
      // Note: Ensure you have a Firestore index on savedCount in descending order
      const snapshot = await db
        .collection("courses")
        .orderBy("savedCount", "desc")
        .limit(20)
        .get();
  
      if (snapshot.empty) {
        console.log("No featured courses found.");
        return [];
      }
  
      // Convert snapshots to a usable array with lesson count
      const coursesWithLessonCount = await Promise.all(
        snapshot.docs.map(async (doc) => {
          const data = doc.data();
          
          // Get lesson count by querying the lessons subcollection
          const lessonsSnapshot = await doc.ref.collection("lessons").get();
          const lessonCount = lessonsSnapshot.size;

          return {
            id: doc.id,
            ...data,
            ...(statisticsTitle(doc.id, data) ? { title: statisticsTitle(doc.id, data) } : {}),
            hasEmbeddings: data.hasEmbeddings || false,
            lessonCount,
            savedCount: data.savedCount || 0,
          };
        })
      );

      return coursesWithLessonCount;
    } catch (error) {
      console.error("Error retrieving courses:", error);
      throw new Error("Failed to fetch courses.");
    }
  };

  // Get all courses from any users with optional subject filtering and pagination
  export const getAllCoursesFromFirebase = async (subject?: string, page: number = 1, limit: number = 10): Promise<PaginatedAllCoursesResponse> => {
    try {
      // Build query based on whether subject filter is provided
      let query;
      
      if (subject && subject.trim()) {
        // Query with subject filter
        query = db
          .collection("courses")
          .where("subject", "==", subject.trim())
          .orderBy("createdAt", "desc");
      } else {
        // Query without subject filter
        query = db
          .collection("courses")
          .orderBy("createdAt", "desc");
      }

      // Get total count for pagination metadata
      const totalSnapshot = await query.get();
      const totalCount = totalSnapshot.size;

      if (totalCount === 0) {
        console.log(subject ? `No courses found for subject: ${subject}` : "No courses found.");
        return {
          courses: [],
          totalCount: 0,
          hasNextPage: false
        };
      }

      // Calculate offset
      const offset = (page - 1) * limit;

      // Get paginated results
      const paginatedQuery = query
        .offset(offset)
        .limit(limit);

      const snapshot = await paginatedQuery.get();

      // Convert snapshots to a usable array with lesson count
      const coursesWithLessonCount = await Promise.all(
        snapshot.docs.map(async (doc) => {
          const data = doc.data();
          
          // Get lesson count by querying the lessons subcollection
          const lessonsSnapshot = await doc.ref.collection("lessons").get();
          const lessonCount = lessonsSnapshot.size;

          return {
            id: doc.id,
            ...data,
            ...(statisticsTitle(doc.id, data) ? { title: statisticsTitle(doc.id, data) } : {}),
            hasEmbeddings: data.hasEmbeddings || false,
            lessonCount,
            savedCount: data.savedCount || 0,
          };
        })
      );

      // Calculate if there are more pages
      const hasNextPage = offset + limit < totalCount;

      return {
        courses: coursesWithLessonCount,
        totalCount,
        hasNextPage
      };
    } catch (error) {
      console.error("Error retrieving all courses:", error);
      throw new Error("Failed to fetch all courses.");
    }
  };
  
  export async function getCourseTitleById(courseId: string): Promise<string | null> {
    try {
      const courseDoc = await db.collection("courses").doc(courseId).get();
      if (!courseDoc.exists) {
        return null;
      }
      const data = courseDoc.data();
      return (data && (data as any).title) || null;
    } catch (error) {
      console.error("Error retrieving course title:", error);
      throw new Error("Failed to fetch course title.");
    }
  }


  export const getLessonsWithProgressFromFirebase = async (
    userId: string,
    courseId: string
  ) => {
    try {
      // 1. Retrieve the lessons from the original course
      const lessonsRef = db
        .collection("courses")
        .doc(courseId)
        .collection("lessons")
        .orderBy("lessonNumber", "asc");
      const lessonsSnapshot = await lessonsRef.get();
  
      // 2. Retrieve the saved course document from the user's subcollection
      const savedCourseRef = db
        .collection("users")
        .doc(userId)
        .collection("savedCourses")
        .doc(courseId);

        await savedCourseRef.set(
          {
            lastAttempt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        
      const savedCourseSnapshot = await savedCourseRef.get();
  
      // Get the progress object (if exists) or default to an empty object.
      const progress = savedCourseSnapshot.exists
        ? savedCourseSnapshot.data()?.progress?.lessons || {}
        : {};
  
      if (lessonsSnapshot.empty) {
        console.log(`No lessons found for course: ${courseId}`);
        return { lessons: [], mergedFlashcards: [] };
      }
  
      // 3. Map over each lesson and merge the completed status from saved progress.
      const lessons = lessonsSnapshot.docs.map((doc) => {
        const lessonData = doc.data();
        const lessonProgress = progress[doc.id];
        return {
          id: doc.id,
          ...lessonData,
          completed: lessonProgress ? lessonProgress.completed : false,
        };
      });
  
      // 4. Retrieve the course document to get the merged flashcards and summary.
      const courseDoc = await db.collection("courses").doc(courseId).get();
      const courseData = courseDoc.exists ? courseDoc.data() : {};
      const mergedFlashcards = courseData?.mergedFlashcards || [];
      const summary = courseData?.summary || '';
  
      return { lessons, mergedFlashcards, summary };
    } catch (error) {
      console.error("Error retrieving lessons with progress:", error);
      throw new Error("Failed to fetch lessons with progress.");
    }
  };

  export const getCourseUploadedFiles = async (courseId: string) => {
    try {
      const courseDoc = await db.collection("courses").doc(courseId).get();
      
      if (!courseDoc.exists) {
        throw new Error("Course not found");
      }
      
      const courseData = courseDoc.data();
      return courseData?.uploadedFiles || [];
      
    } catch (error) {
      console.error("Error retrieving uploaded files:", error);
      throw new Error("Failed to fetch uploaded files.");
    }
  };

  export const updateCourseEmbeddingsStatus = async (courseId: string, hasEmbeddings: boolean) => {
    try {
      const courseRef = db.collection("courses").doc(courseId);
      await courseRef.update({
        hasEmbeddings,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      console.log(`✅ Updated embeddings status for course ${courseId}: ${hasEmbeddings}`);
    } catch (error) {
      console.error("❌ Failed to update embeddings status:", error);
      throw new Error("Failed to update embeddings status");
    }
  };

  export const checkCourseHasEmbeddings = async (courseId: string): Promise<boolean> => {
    try {
      const courseDoc = await db.collection("courses").doc(courseId).get();
      
      if (!courseDoc.exists) {
        return false;
      }
      
      const courseData = courseDoc.data();
      return courseData?.hasEmbeddings || false;
      
    } catch (error) {
      console.error("Error checking embeddings status:", error);
      return false;
    }
  };

  export const getCourseById = async (courseId: string) => {
    try {
      const courseDoc = await db.collection("courses").doc(courseId).get();
      
      if (!courseDoc.exists) {
        return null;
      }
      
      const courseData = courseDoc.data();
      
      // Get lesson count by querying the lessons subcollection
      const lessonsSnapshot = await courseDoc.ref.collection("lessons").get();
      const lessonCount = lessonsSnapshot.size;
      
      return {
        id: courseDoc.id,
        title: courseData?.title || "",
        tags: courseData?.tags || [],
        subject: courseData?.subject || "Other",
        hasEmbeddings: courseData?.hasEmbeddings || false,
        savedCount: courseData?.savedCount || 0,
        lessonCount,
        totalLessons: lessonCount,
        createdByName: courseData?.createdByName || "Unknown User",
        createdById: courseData?.createdBy || "",
        createdBy: courseData?.createdBy || ""
      };
      
    } catch (error) {
      console.error("Error retrieving course by ID:", error);
      throw new Error("Failed to fetch course details.");
    }
  };

// ─── AP Unit Notes ─────────────────────────────────────────────────────────────

export interface APUnitNote {
  unitNumber: number;
  unitName: string;
  content: string;
}

/**
 * Fetches a single unit note from courses/{courseId}/notes/unit-{unitNumber}.
 * Returns null if the note doesn't exist yet.
 */
export const getAPUnitNote = async (
  courseId: string,
  unitNumber: number
): Promise<APUnitNote | null> => {
  try {
    const doc = await db
      .collection("courses")
      .doc(courseId)
      .collection("notes")
      .doc(`unit-${unitNumber}`)
      .get();

    if (!doc.exists) return null;

    const d = doc.data()!;
    return {
      unitNumber: d.unitNumber ?? unitNumber,
      unitName:   d.unitName   ?? "",
      content:    d.content    ?? d.note ?? "",
    };
  } catch (error) {
    console.error(`Error fetching unit note ${unitNumber} for course ${courseId}:`, error);
    throw new Error("Failed to fetch unit note.");
  }
};

// ─── AP Catalog ────────────────────────────────────────────────────────────────

export interface APCatalogCourse {
  id: string;
  title: string;
  description: string;
  apSubject: string;
  courseType: "ap_catalog";
  unitCount: number;
  lessonCount: number;
  savedCount: number;
  curriculumVersion?: number;
}

/**
 * Returns all AP catalog courses ordered alphabetically by apSubject.
 * Uses the composite Firestore index on (courseType ASC, apSubject ASC).
 */
export const getAPCatalogCourses = async (): Promise<APCatalogCourse[]> => {
  try {
    const snapshot = await db
      .collection("courses")
      .where("courseType", "==", "ap_catalog")
      .orderBy("apSubject", "asc")
      .get();

    // Keep legacy rows available by ID (saved courses, progress, direct links).
    // Only supersede Statistics in the discovery catalog once the complete edition exists.
    const currentStatistics = snapshot.docs.find(doc => isStatistics2027(doc.id, doc.data()));
    return snapshot.docs.filter(doc => {
      const data = doc.data();
      // Never advertise a reserved edition ID whose metadata is invalid.
      if (doc.id === AP_STATISTICS_2027_ID) return !!currentStatistics;
      return !currentStatistics || data.apSubject !== AP_STATISTICS_SUBJECT;
    }).map((doc) => {
      const d = doc.data();
      return {
        id:          doc.id,
        title:       statisticsTitle(doc.id, d) ?? d.title ?? d.apSubject ?? "",
        description: d.apSubject === AP_STATISTICS_SUBJECT && !isStatistics2027(doc.id, d)
          ? "Legacy curriculum (pre-2027). " + (d.description ?? "")
          : d.description ?? "",
        apSubject:   d.apSubject    ?? "",
        courseType:  "ap_catalog"   as const,
        unitCount:   d.unitCount    ?? 0,
        lessonCount: d.lessonCount  ?? 0,
        savedCount:  d.savedCount   ?? 0,
        ...(isStatistics2027(doc.id, d) ? { curriculumVersion: d.curriculumVersion as number } : {}),
      };
    });
  } catch (error) {
    console.error("Error fetching AP catalog courses:", error);
    throw new Error("Failed to fetch AP catalog courses.");
  }
};
