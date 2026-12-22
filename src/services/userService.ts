import { admin, db } from "../config/firebaseConfig";
import { checkStreakOnLogin } from "./streakService";

interface UserData {
  uid: string;
  email: string;
  name: string;
  profilePicture: string;
}

interface UserProfileData {
    email?: string;
    name?: string;
    profilePicture?: string;
    timezone?: string;
    hasCompletedOnboarding?: boolean;
    onboardingCourseIds?: string[];
    onboardingCompletedAt?: Date;
  }

export async function createFireStoreUser(uid: string, data: UserProfileData) {
    try {
      const userRef = db.collection("users").doc(uid);
      await db.runTransaction(async tx => {
        const docSnap = await tx.get(userRef);
        if (!docSnap.exists) {
          // Create a new doc for this user if it doesn't exist
          tx.create(userRef, {
            email: data.email || "",
            name: data.name || "",
            emailLower: data.email?.toLowerCase() || "",
            nameLower: data.name?.toLowerCase() || "",
            profilePicture: data.profilePicture || "default",
            timezone: data.timezone || "UTC",
            hasCompletedOnboarding: data.hasCompletedOnboarding ?? false,
            onboardingCourseIds: [],

            // New fields for freemium control
            isPremium: false,
            courseSlotsUsed: 0,
            maxCourseSlots: 2,
  
            // Gamification
            xpCount: 0,
            streakCount: 0,
            createdAt: new Date().toISOString(),
          });
          console.log(`✅ Created user doc for UID: ${uid}`);
        } else {
          console.log(`ℹ️ User doc for UID: ${uid} already exists. No action taken.`);
          // (Optional) You could update any missing fields if needed
        }
      });
    } catch (error) {
      console.error("🔥 Error in ensureUserExists:", error);
      throw error;
    }
  }

  export async function getUserProfile(userId: string): Promise<any> {
    try {
      const userDoc = await db.collection("users").doc(userId).get();
      if (!userDoc.exists) {
        return null;
      }
      return { id: userDoc.id, ...userDoc.data() };
    } catch (error) {
      console.error("Error fetching user profile from Firestore:", error);
      throw error;
    }
  }

  export async function updateFireStoreUser(
    uid: string,
    data: Partial<UserProfileData>
  ): Promise<void> {
    try {
      const userRef = db.collection("users").doc(uid);
      // Build the update payload.
      const updateData: any = {};
  
      if (data.name) {
        updateData.name = data.name;
        updateData.nameLower = data.name.toLowerCase();
      }
      if (data.profilePicture) {
        updateData.profilePicture = data.profilePicture;
      }
      if (data.timezone) {
        updateData.timezone = data.timezone;
      }
      if (data.hasCompletedOnboarding !== undefined) {
        updateData.hasCompletedOnboarding = data.hasCompletedOnboarding;
        if (data.hasCompletedOnboarding) updateData.onboardingCompletedAt = new Date();
      }
      if (data.onboardingCourseIds !== undefined) {
        updateData.onboardingCourseIds = data.onboardingCourseIds;
      }
  
      await userRef.update(updateData);
      console.log(`✅ Updated user doc for UID: ${uid}`);
    } catch (error) {
      console.error("Error updating Firestore user:", error);
      throw error;
    }
  }


  export async function deleteFireStoreUser(uid: string): Promise<void> {
    try {
      // Reference to the main user document
      const userDocRef = db.collection("users").doc(uid);
      const docSnap = await userDocRef.get();
  
      if (!docSnap.exists) {
        console.log(`User doc ${uid} does not exist.`);
        return; // Or throw an error if needed.
      }
  
      // -------------------------------
      // Step 1: Delete Documents in Subcollections
      // -------------------------------
  
      // Example: Delete all documents in the 'savedCourses' subcollection.
      const savedCoursesCollectionRef = userDocRef.collection("savedCourses");
      const savedCoursesSnapshot = await savedCoursesCollectionRef.get();
  
      // Use a batch to delete all documents (up to 500 at a time)
      const batch = db.batch();
      savedCoursesSnapshot.forEach((doc) => {
        batch.delete(doc.ref);
      });
  
      // Commit the batch if there were any documents to delete.
      if (!savedCoursesSnapshot.empty) {
        await batch.commit();
        console.log(`✅ Deleted ${savedCoursesSnapshot.size} savedCourses for UID: ${uid}`);
      } else {
        console.log("ℹ️ No savedCourses to delete for UID:", uid);
      }
  
      // -------------------------------
      // Step 2: Delete the main user document
      // -------------------------------
      await userDocRef.delete();
      console.log(`✅ Deleted user doc for UID: ${uid}`);
    } catch (error) {
      console.error("🔥 Error deleting user profile and subcollections:", error);
      throw error; // Propagate the error to be handled by the controller.
    }
  }


  export async function updateFcmTokenForUser(uid: string, fcmToken: string): Promise<void> {
    try {
      // A device token belongs to whoever is signed in on that device now. Unlink it from
      // previous accounts so the device doesn't receive every account's pushes.
      const holders = await db.collection("users").where("fcmToken", "==", fcmToken).get();
      const batch = db.batch();
      holders.docs
        .filter((doc) => doc.id !== uid)
        .forEach((doc) => batch.update(doc.ref, { fcmToken: admin.firestore.FieldValue.delete() }));
      batch.update(db.collection("users").doc(uid), { fcmToken });
      await batch.commit();
      console.log(`✅ FCM token updated for user ${uid}`);
    } catch (error) {
      console.error("❌ Error updating FCM token:", error);
      throw error;
    }
  }

  /** Called on sign-out. Only clears the token if it is still this device's token. */
  export async function removeFcmTokenForUser(uid: string, fcmToken: string): Promise<void> {
    const userRef = db.collection("users").doc(uid);
    const snap = await userRef.get();
    if (snap.exists && snap.get("fcmToken") === fcmToken) {
      await userRef.update({ fcmToken: admin.firestore.FieldValue.delete() });
    }
  }

