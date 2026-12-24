/* How the command-line tools reach Firestore: the emulator when
   FIRESTORE_EMULATOR_HOST is set, otherwise the project named in the
   environment, with the credentials of whoever is running the command. */

import { applicationDefault, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { FirestoreStore } from "../firestoreStore";

export async function openStore() {
  const emulator = process.env.FIRESTORE_EMULATOR_HOST;
  const projectId = process.env.DJCF_PROJECT_ID ?? process.env.GOOGLE_CLOUD_PROJECT ?? (emulator ? "demo-djcf" : undefined);
  if (!projectId) throw new Error("Set DJCF_PROJECT_ID to your Firebase project id.");
  if (!getApps().length) initializeApp(emulator ? { projectId } : { credential: applicationDefault(), projectId });
  return { store: new FirestoreStore(getFirestore()), where: emulator ? `Emulator at ${emulator}` : `LIVE project ${projectId}` };
}
