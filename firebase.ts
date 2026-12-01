import { initializeApp } from 'firebase/app';
import {
  createUserWithEmailAndPassword,
  getAuth,
  GoogleAuthProvider,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
  type Timestamp,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);

export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export const FIREBASE_PROJECT_ID = firebaseConfig.projectId;
export const BOOTSTRAPPED_ADMIN_EMAIL = 'shettysamarthjayprakash.25cs@saividya.ac.in';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testFirestoreConnection(): Promise<boolean> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration: client is offline.');
      return false;
    }
    return true;
  }
}

export function normalizeAuthIdentifier(identifier: string): {
  authEmail: string;
  isMobile: boolean;
  displayValue: string;
} {
  const trimmed = identifier.trim();
  if (trimmed.includes('@')) {
    return {
      authEmail: trimmed.toLowerCase(),
      isMobile: false,
      displayValue: trimmed.toLowerCase(),
    };
  }
  const digits = trimmed.replace(/\D/g, '');
  const normalizedDigits = digits.length >= 10 ? digits.slice(-10) : digits;
  return {
    authEmail: `phone_${normalizedDigits}@mobile.medikiosk.app`,
    isMobile: true,
    displayValue: trimmed,
  };
}

export async function signInWithEmailOrMobile(
  identifier: string,
  password: string
): Promise<User> {
  const { authEmail } = normalizeAuthIdentifier(identifier);
  const cred = await signInWithEmailAndPassword(auth, authEmail, password);
  return cred.user;
}

export async function registerWithEmailOrMobile(
  identifier: string,
  password: string
): Promise<User> {
  const { authEmail } = normalizeAuthIdentifier(identifier);
  const cred = await createUserWithEmailAndPassword(auth, authEmail, password);
  return cred.user;
}

export async function signInWithGoogle(): Promise<User> {
  const result = await signInWithPopup(auth, googleProvider);
  return result.user;
}

export async function logoutUser(): Promise<void> {
  await signOut(auth);
}

export async function getFreshIdToken(): Promise<string> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('You must be signed in to perform this action.');
  }
  return user.getIdToken();
}

export function formatFirestoreDate(val: unknown): string {
  if (!val) return 'Just now';
  if (typeof val === 'string') {
    const parsed = new Date(val);
    return Number.isNaN(parsed.getTime()) ? val : parsed.toLocaleString();
  }
  if (typeof val === 'object' && val !== null && 'toDate' in val) {
    const ts = val as Timestamp;
    return ts.toDate().toLocaleString();
  }
  return 'Just now';
}
