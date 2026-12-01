import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { GoogleGenAI, Type } from '@google/genai';
import { importX509, jwtVerify } from 'jose';

const PORT = Number(process.env.PORT) || 3000;
const UPLOADS_ROOT = path.resolve(process.cwd(), 'uploads');
fs.mkdirSync(UPLOADS_ROOT, { recursive: true });

interface FirebaseAppletConfig {
  projectId: string;
}

function loadFirebaseProjectId(): string {
  const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  const raw = fs.readFileSync(configPath, 'utf-8');
  const parsed = JSON.parse(raw) as FirebaseAppletConfig;
  if (!parsed.projectId) {
    throw new Error('Missing projectId in firebase-applet-config.json');
  }
  return parsed.projectId;
}

const FIREBASE_PROJECT_ID = loadFirebaseProjectId();

// Cached Google x509 public certs for Firebase ID Token verification
let certCache: { certs: Record<string, string>; expiresAt: number } | null = null;

async function getFirebasePublicCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (certCache && now < certCache.expiresAt) {
    return certCache.certs;
  }
  const resp = await fetch(
    'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'
  );
  if (!resp.ok) {
    throw new Error(`Failed to fetch Firebase public keys: ${resp.status}`);
  }
  const cacheControl = resp.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/);
  const maxAgeMs = maxAgeMatch ? Number(maxAgeMatch[1]) * 1000 : 3600 * 1000;
  const certs = (await resp.json()) as Record<string, string>;
  certCache = { certs, expiresAt: now + maxAgeMs };
  return certs;
}

interface AuthenticatedUser {
  uid: string;
  email: string;
  emailVerified: boolean;
}

interface AuthenticatedRequest extends Request {
  authUser?: AuthenticatedUser;
}

async function verifyFirebaseBearerToken(authHeader: string | undefined): Promise<AuthenticatedUser> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new Error('Missing Bearer token');
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    throw new Error('Empty Bearer token');
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed JWT');
  }
  const headerJson = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf-8')) as {
    kid?: string;
    alg?: string;
  };
  if (!headerJson.kid) {
    throw new Error('Missing token kid header');
  }

  const certs = await getFirebasePublicCerts();
  const certPem = certs[headerJson.kid];
  if (!certPem) {
    throw new Error('Unknown token signing key');
  }

  const publicKey = await importX509(certPem, 'RS256');
  const { payload } = await jwtVerify(token, publicKey, {
    issuer: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`,
    audience: FIREBASE_PROJECT_ID,
  });

  const uid = typeof payload.sub === 'string' ? payload.sub : '';
  const email = typeof payload.email === 'string' ? payload.email : '';
  const emailVerified = payload.email_verified === true;
  if (!uid) {
    throw new Error('Invalid user token');
  }
  return { uid, email, emailVerified };
}

async function requireFirebaseAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    req.authUser = await verifyFirebaseBearerToken(req.headers.authorization);
    next();
  } catch (err) {
    res.status(401).json({
      error: err instanceof Error ? err.message : 'Authentication required',
    });
  }
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

const LANGUAGE_LABELS: Record<string, string> = {
  en: 'English',
  kn: 'Kannada (ಕನ್ನಡ)',
  hi: 'Hindi (हिन्दी)',
  te: 'Telugu (తెలుగు)',
};

const app = express();
app.use(express.json({ limit: '16mb' }));

app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', service: 'medi-kiosk-api' });
});

// 1. Multilingual Voice Transcription via Gemini
app.post('/api/ai/transcribe', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { audioBase64, mimeType, language } = req.body as {
      audioBase64?: string;
      mimeType?: string;
      language?: string;
    };

    if (!audioBase64 || typeof audioBase64 !== 'string') {
      res.status(400).json({ error: 'Audio payload is required.' });
      return;
    }

    const safeLang = LANGUAGE_LABELS[language || 'en'] || 'English';
    const safeMime = typeof mimeType === 'string' && mimeType.startsWith('audio/')
      ? mimeType.split(';')[0]
      : 'audio/webm';

    const ai = getGeminiClient();
    const response = await ai.models.generateContent({
      model: 'gemini-3.5-transcribe',
      contents: {
        parts: [
          {
            inlineData: {
              mimeType: safeMime,
              data: audioBase64,
            },
          },
          {
            text: `Transcribe this patient voice message accurately. Preferred language context: ${safeLang}. Return ONLY the transcribed spoken text without commentary or quotes.`,
          },
        ],
      },
    });

    const text = (response.text || '').trim();
    res.json({ transcript: text });
  } catch (error) {
    console.error('Transcription error:', error);
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to transcribe audio.',
    });
  }
});

// 2. Multilingual Clinical Intake Chatbot
app.post('/api/ai/chat', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { language, messages, patientName } = req.body as {
      language?: string;
      messages?: Array<{ role: 'user' | 'assistant'; text: string }>;
      patientName?: string;
    };

    if (!Array.isArray(messages)) {
      res.status(400).json({ error: 'Messages array is required.' });
      return;
    }

    const langCode = language && LANGUAGE_LABELS[language] ? language : 'en';
    const langName = LANGUAGE_LABELS[langCode];
    const safePatientName = typeof patientName === 'string' && patientName.trim() ? patientName.trim() : 'Patient';

    const conversationText = messages
      .slice(-24)
      .map((m) => `${m.role === 'user' ? 'Patient' : 'Medi-Kiosk Assistant'}: ${String(m.text || '').slice(0, 1500)}`)
      .join('\n');

    const ai = getGeminiClient();
    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: conversationText
        ? `Conversation so far:\n${conversationText}\n\nGenerate the next caring intake question or response for ${safePatientName} in ${langName}.`
        : `Start a warm patient intake greeting for ${safePatientName} in ${langName} and ask what symptoms or health concern brought them in today.`,
      config: {
        systemInstruction: `You are Medi-Kiosk, a calm, empathetic, multilingual clinical intake assistant.
Primary response language: ${langName}. Always reply in ${langName} (using natural native script for Kannada, Hindi, or Telugu, or clear English for English). You can understand mixed/colloquial input (such as Kanglish, Hinglish, or Tenglish) naturally.

Your goal is to collect a complete pre-consultation intake history by asking 1 to 2 clear, concise questions per turn:
1. Current main symptoms (location, severity, character)
2. Duration (how many days/weeks they have experienced these symptoms)
3. Previous medical conditions / surgeries / chronic illnesses
4. Current medications and supplements
5. Allergies (medicines, food, environmental)
6. Relevant follow-up context (triggers, fever readings, appetite/sleep impact)

CRITICAL RULES:
- NEVER diagnose any medical condition or disease.
- NEVER prescribe, suggest, or recommend any medication or dosage.
- Remind gently if asked for medical advice that a verified Medi-Kiosk physician will review their summary.
- Keep responses warm, respectful, and concise (2-4 sentences).
- Evaluate the conversation honestly to populate the collectedChecklist booleans and set isIntakeComplete=true once symptoms, duration, history, medications, and allergies have all been addressed.`,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            reply: {
              type: Type.STRING,
              description: `Assistant reply strictly written in ${langName}.`,
            },
            isIntakeComplete: {
              type: Type.BOOLEAN,
              description: 'True only when symptoms, duration, previous history, medications, and allergies have been discussed.',
            },
            collectedChecklist: {
              type: Type.OBJECT,
              properties: {
                symptoms: { type: Type.BOOLEAN },
                duration: { type: Type.BOOLEAN },
                history: { type: Type.BOOLEAN },
                medications: { type: Type.BOOLEAN },
                allergies: { type: Type.BOOLEAN },
              },
              required: ['symptoms', 'duration', 'history', 'medications', 'allergies'],
            },
          },
          required: ['reply', 'isIntakeComplete', 'collectedChecklist'],
        },
      },
    });

    const parsed = JSON.parse((response.text || '{}').trim());
    res.json(parsed);
  } catch (error) {
    console.error('AI chat error:', error);
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to process intake conversation.',
    });
  }
});

// 3. AI Medical History Summary Generation (Doctor-Ready Structured Output)
app.post('/api/ai/summarize', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { language, messages, patientProfile } = req.body as {
      language?: string;
      messages?: Array<{ role: 'user' | 'assistant'; text: string }>;
      patientProfile?: {
        fullName?: string;
        dateOfBirth?: string;
        gender?: string;
        bloodGroup?: string;
        mobileNumber?: string;
      };
    };

    if (!Array.isArray(messages) || messages.length === 0) {
      res.status(400).json({ error: 'Conversation messages are required to generate a summary.' });
      return;
    }

    const langName = LANGUAGE_LABELS[language || 'en'] || 'English';
    const transcriptText = messages
      .map((m) => `${m.role === 'user' ? 'Patient' : 'Assistant'}: ${String(m.text || '')}`)
      .join('\n');

    const profileLine = patientProfile
      ? `Name: ${patientProfile.fullName || 'Unknown'}, DOB: ${patientProfile.dateOfBirth || 'Not provided'}, Gender: ${patientProfile.gender || 'Not provided'}, Blood Group: ${patientProfile.bloodGroup || 'Not specified'}, Mobile: ${patientProfile.mobileNumber || 'Not provided'}`
      : 'Not provided';

    const ai = getGeminiClient();
    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: `Patient Registration Profile:\n${profileLine}\n\nIntake Language: ${langName}\n\nConversation Transcript:\n${transcriptText}\n\nOrganize this patient intake into a clear, clinical English summary for the reviewing doctor.`,
      config: {
        systemInstruction: `You are a clinical medical scribe organizing a multilingual patient intake transcript into a structured English summary for a physician.
CRITICAL SAFETY RULES:
- Do NOT diagnose any disease or condition.
- Do NOT prescribe or recommend any medications.
- Do NOT invent, assume, or fabricate any facts not explicitly stated by the patient or in the patient registration profile. If something was not mentioned, write "None reported" or "Not specified".
- Translate patient statements accurately into clear, objective clinical English.`,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            patientDetails: { type: Type.STRING },
            mainSymptoms: { type: Type.STRING },
            symptomDuration: { type: Type.STRING },
            previousMedicalHistory: { type: Type.STRING },
            currentMedications: { type: Type.STRING },
            allergies: { type: Type.STRING },
            otherRelevantInfo: { type: Type.STRING },
            clinicalNotes: { type: Type.STRING },
            disclaimer: { type: Type.STRING },
          },
          required: [
            'patientDetails',
            'mainSymptoms',
            'symptomDuration',
            'previousMedicalHistory',
            'currentMedications',
            'allergies',
            'otherRelevantInfo',
            'clinicalNotes',
            'disclaimer',
          ],
        },
      },
    });

    const summary = JSON.parse((response.text || '{}').trim());
    summary.disclaimer =
      'AI-organized patient intake summary based solely on patient responses. Not a medical diagnosis or prescription. Requires physician review.';
    res.json({ summary });
  } catch (error) {
    console.error('Summary generation error:', error);
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to generate AI medical summary.',
    });
  }
});

// 4. Camera / Document OCR + Structured Medical Report Extraction
app.post('/api/reports/ocr', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const authUser = req.authUser!;
    const { fileBase64, mimeType, fileName } = req.body as {
      fileBase64?: string;
      mimeType?: string;
      fileName?: string;
    };

    if (!fileBase64 || typeof fileBase64 !== 'string') {
      res.status(400).json({ error: 'Uploaded image or PDF data is required.' });
      return;
    }

    const allowedMimes: Record<string, string> = {
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'application/pdf': 'pdf',
    };
    const normalizedMime = (mimeType || '').toLowerCase().split(';')[0].trim();
    const ext = allowedMimes[normalizedMime];
    if (!ext) {
      res.status(400).json({ error: 'Unsupported file format. Please upload JPG, PNG, WebP, or PDF.' });
      return;
    }

    const buffer = Buffer.from(fileBase64, 'base64');
    if (buffer.length > 10 * 1024 * 1024) {
      res.status(400).json({ error: 'File exceeds the 10MB upload limit.' });
      return;
    }

    // Store original file securely confined to user directory
    const safeUid = authUser.uid.replace(/[^a-zA-Z0-9_-]/g, '');
    const userDir = path.resolve(UPLOADS_ROOT, safeUid);
    if (!userDir.startsWith(UPLOADS_ROOT + path.sep)) {
      res.status(400).json({ error: 'Invalid user storage path.' });
      return;
    }
    fs.mkdirSync(userDir, { recursive: true });

    const randomKey = `${Date.now()}_${crypto.randomBytes(12).toString('hex')}.${ext}`;
    const targetPath = path.resolve(userDir, randomKey);
    if (!targetPath.startsWith(userDir + path.sep)) {
      res.status(400).json({ error: 'Invalid file destination.' });
      return;
    }
    fs.writeFileSync(targetPath, buffer);

    const serverFileKey = `${safeUid}/${randomKey}`;

    const ai = getGeminiClient();
    const geminiMime = normalizedMime === 'image/jpg' ? 'image/jpeg' : normalizedMime;
    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: {
        parts: [
          {
            inlineData: {
              mimeType: geminiMime,
              data: fileBase64,
            },
          },
          {
            text: `Perform strict medical OCR and structured data extraction on this uploaded document (${fileName || 'medical_report'}).
CRITICAL INSTRUCTIONS:
- Extract ONLY information that is actually visible and legible in the document.
- DO NOT invent, guess, or fabricate missing dates, test results, reference ranges, or medications.
- If a field is not present or illegible, leave it empty ("") or omit it from arrays.`,
          },
        ],
      },
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            reportType: {
              type: Type.STRING,
              description: 'Must be one of: lab_report, prescription, discharge_summary, imaging, other',
            },
            reportDate: { type: Type.STRING },
            facilityName: { type: Type.STRING },
            rawExtractedText: { type: Type.STRING },
            structuredFindings: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            medicationsMentioned: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            vitalsOrLabValues: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  label: { type: Type.STRING },
                  value: { type: Type.STRING },
                  unit: { type: Type.STRING },
                  referenceRange: { type: Type.STRING },
                },
                required: ['label', 'value', 'unit', 'referenceRange'],
              },
            },
          },
          required: [
            'title',
            'reportType',
            'reportDate',
            'facilityName',
            'rawExtractedText',
            'structuredFindings',
            'medicationsMentioned',
            'vitalsOrLabValues',
          ],
        },
      },
    });

    const extracted = JSON.parse((response.text || '{}').trim());
    const validTypes = ['lab_report', 'prescription', 'discharge_summary', 'imaging', 'other'];
    if (!validTypes.includes(extracted.reportType)) {
      extracted.reportType = 'other';
    }

    res.json({
      serverFileKey,
      extracted,
    });
  } catch (error) {
    console.error('OCR extraction error:', error);
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to extract medical report data.',
    });
  }
});

// 5. Secure Download / View of Original Uploaded Report File
app.get('/api/reports/file/:uid/:fileName', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
  try {
    const { uid, fileName } = req.params;
    if (!uid || !fileName || !/^[a-zA-Z0-9_-]+$/.test(uid) || !/^[a-zA-Z0-9_.-]+$/.test(fileName)) {
      res.status(400).json({ error: 'Invalid file reference.' });
      return;
    }

    const resolvedPath = path.resolve(UPLOADS_ROOT, uid, fileName);
    if (!resolvedPath.startsWith(UPLOADS_ROOT + path.sep)) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    if (!fs.existsSync(resolvedPath)) {
      res.status(404).json({ error: 'Original file not found on this server instance.' });
      return;
    }

    res.sendFile(resolvedPath);
  } catch (error) {
    console.error('File retrieval error:', error);
    res.status(500).json({ error: 'Failed to retrieve file.' });
  }
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer } = await import('vite');
    const vite = await createServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR !== 'true',
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Medi-Kiosk server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
