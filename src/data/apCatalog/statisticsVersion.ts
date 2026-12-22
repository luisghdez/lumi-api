import type { DocumentData } from "firebase-admin/firestore";
import { APExam } from "./types";
import content from "./ap-statistics-2027.json";

export const AP_STATISTICS_SUBJECT = "AP Statistics";
export const AP_STATISTICS_2027_ID = "ap-statistics-2027";
export const AP_STATISTICS_2027_VERSION = 2027;
export const AP_STATISTICS_2027: APExam = content as APExam;

/** Only the explicitly seeded, complete immutable edition supersedes the legacy catalog row. */
export function isStatistics2027(id: string, data: DocumentData): boolean {
  return id === AP_STATISTICS_2027_ID &&
    data.courseType === "ap_catalog" &&
    data.apSubject === AP_STATISTICS_SUBJECT &&
    data.curriculumVersion === AP_STATISTICS_2027_VERSION &&
    data.unitCount === AP_STATISTICS_2027.units.length &&
    data.lessonCount === AP_STATISTICS_2027.units.reduce((sum, unit) => sum + unit.lessons.length, 0);
}

/** Display label only; do not mutate archived course docs or saved progress. */
export function statisticsTitle(id: string, data: DocumentData): string | undefined {
  if (data.courseType !== "ap_catalog" || data.apSubject !== AP_STATISTICS_SUBJECT) return undefined;
  return isStatistics2027(id, data) ? "AP Statistics (2027)" : "AP Statistics (Legacy)";
}
