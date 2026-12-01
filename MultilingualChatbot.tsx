import { useEffect, useRef, useState } from 'react';
import { doc, serverTimestamp, setDoc } from 'firebase/firestore';
import {
  CheckCircle2,
  Circle,
  FileText,
  Loader2,
  Mic,
  Send,
  ShieldAlert,
  Square,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  generateIntakeSummary,
  sendIntakeChatTurn,
  transcribeVoiceAudio,
} from '../lib/api';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import { buildIntakeSummaryPdf, type GeneratedPdfResult } from '../lib/pdfGenerator';
import {
  SUPPORTED_LANGUAGES,
  type ChatTurn,
  type DoctorPublic,
  type IntakeChecklist,
  type IntakeRecord,
  type IntakeSummaryData,
  type LanguageCode,
  type PatientProfile,
} from '../types/medikiosk';

interface MultilingualChatbotProps {
  patient: PatientProfile;
  verifiedDoctors: DoctorPublic[];
  onIntakeSaved: (intake: IntakeRecord) => void;
  onPreviewPdf: (pdf: GeneratedPdfResult) => void;
}

export function MultilingualChatbot({
  patient,
  verifiedDoctors,
  onIntakeSaved,
  onPreviewPdf,
}: MultilingualChatbotProps) {
  const initialLang = SUPPORTED_LANGUAGES.find((l) => l.code === patient.preferredLanguage)
    ? patient.preferredLanguage
    : 'en';

  const [language, setLanguage] = useState<LanguageCode>(initialLang);
  const currentLangMeta =
    SUPPORTED_LANGUAGES.find((l) => l.code === language) || SUPPORTED_LANGUAGES[0];

  const [messages, setMessages] = useState<ChatTurn[]>([
    {
      role: 'assistant',
      text: currentLangMeta.greeting,
      timestamp: new Date().toISOString(),
    },
  ]);
  const [inputText, setInputText] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [voiceReadout, setVoiceReadout] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [checklist, setChecklist] = useState<IntakeChecklist>({
    symptoms: false,
    duration: false,
    history: false,
    medications: false,
    allergies: false,
  });
  const [isIntakeComplete, setIsIntakeComplete] = useState(false);

  const [isSummarizing, setIsSummarizing] = useState(false);
  const [generatedSummary, setGeneratedSummary] = useState<IntakeSummaryData | null>(null);
  const [selectedDoctorIds, setSelectedDoctorIds] = useState<string[]>(
    patient.authorizedDoctorIds || []
  );
  const [isSavingIntake, setIsSavingIntake] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);

  useEffect(() => {
    setSelectedDoctorIds(patient.authorizedDoctorIds || []);
  }, [patient.authorizedDoctorIds]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, generatedSummary]);

  const speakText = (text: string, langCode: LanguageCode) => {
    if (!voiceReadout || typeof window === 'undefined' || !('speechSynthesis' in window)) {
      return;
    }
    try {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      const locale =
        SUPPORTED_LANGUAGES.find((l) => l.code === langCode)?.speechLocale || 'en-IN';
      utterance.lang = locale;
      window.speechSynthesis.speak(utterance);
    } catch {
      // Ignore speech synthesis failures on unsupported devices
    }
  };

  const handleLanguageChange = (newLang: LanguageCode) => {
    setLanguage(newLang);
    setErrorMsg(null);
    const meta = SUPPORTED_LANGUAGES.find((l) => l.code === newLang) || SUPPORTED_LANGUAGES[0];
    if (messages.length <= 1) {
      setMessages([
        {
          role: 'assistant',
          text: meta.greeting,
          timestamp: new Date().toISOString(),
        },
      ]);
    } else {
      const switchNotice: ChatTurn = {
        role: 'assistant',
        text: meta.greeting,
        timestamp: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, switchNotice]);
    }
  };

  const handleSendMessage = async (overrideText?: string) => {
    const trimmed = (overrideText ?? inputText).trim();
    if (!trimmed || isSending) return;

    setErrorMsg(null);
    setSavedNotice(null);
    const userTurn: ChatTurn = {
      role: 'user',
      text: trimmed,
      timestamp: new Date().toISOString(),
    };

    const nextMessages = [...messages, userTurn];
    setMessages(nextMessages);
    if (!overrideText) setInputText('');
    setIsSending(true);

    try {
      const result = await sendIntakeChatTurn({
        language,
        messages: nextMessages.map((m) => ({ role: m.role, text: m.text })),
        patientName: patient.fullName,
      });

      const assistantTurn: ChatTurn = {
        role: 'assistant',
        text: result.reply,
        timestamp: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, assistantTurn]);
      setChecklist(result.collectedChecklist);
      setIsIntakeComplete(result.isIntakeComplete);
      speakText(result.reply, language);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to get response from Medi-Kiosk AI.');
    } finally {
      setIsSending(false);
    }
  };

  const startVoiceRecording = async () => {
    setErrorMsg(null);
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setErrorMsg('Microphone capture is not supported in this browser.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const preferredMime = MediaRecorder.isTypeSupported('audio/webm')
        ? 'audio/webm'
        : MediaRecorder.isTypeSupported('audio/mp4')
        ? 'audio/mp4'
        : '';

      const recorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream);

      audioChunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      recorder.onstop = async () => {
        stream.getTracks().forEach((track) => track.stop());
        const blob = new Blob(audioChunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        });
        if (blob.size < 200) {
          setIsTranscribing(false);
          return;
        }
        setIsTranscribing(true);
        try {
          const base64 = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => {
              const result = typeof reader.result === 'string' ? reader.result : '';
              const b64 = result.split(',')[1] || '';
              resolve(b64);
            };
            reader.onerror = () => reject(new Error('Failed to read recorded audio.'));
            reader.readAsDataURL(blob);
          });

          const { transcript } = await transcribeVoiceAudio({
            audioBase64: base64,
            mimeType: blob.type || 'audio/webm',
            language,
          });

          if (transcript) {
            setInputText((prev) => (prev ? `${prev} ${transcript}` : transcript));
          } else {
            setErrorMsg('Could not hear speech clearly. Please try speaking again.');
          }
        } catch (err) {
          setErrorMsg(err instanceof Error ? err.message : 'Voice transcription failed.');
        } finally {
          setIsTranscribing(false);
        }
      };

      mediaRecorderRef.current = recorder;
      recorder.start();
      setIsRecording(true);
    } catch {
      setErrorMsg('Microphone permission was denied. Please enable mic access in your browser.');
    }
  };

  const stopVoiceRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    setIsRecording(false);
  };

  const handleGenerateSummary = async () => {
    setErrorMsg(null);
    setIsSummarizing(true);
    try {
      const { summary } = await generateIntakeSummary({
        language,
        messages: messages.map((m) => ({ role: m.role, text: m.text })),
        patientProfile: {
          fullName: patient.fullName,
          dateOfBirth: patient.dateOfBirth,
          gender: patient.gender,
          bloodGroup: patient.bloodGroup,
          mobileNumber: patient.mobileNumber,
        },
      });
      setGeneratedSummary(summary);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to generate AI medical summary.');
    } finally {
      setIsSummarizing(false);
    }
  };

  const toggleDoctorSelection = (doctorId: string) => {
    setSelectedDoctorIds((prev) =>
      prev.includes(doctorId)
        ? prev.filter((id) => id !== doctorId)
        : prev.length < 10
        ? [...prev, doctorId]
        : prev
    );
  };

  const handleSaveIntakeRecord = async () => {
    if (!generatedSummary || isSavingIntake) return;
    setIsSavingIntake(true);
    setErrorMsg(null);

    const intakeId = `intake_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const mergedDoctorIds = Array.from(
      new Set([...(patient.authorizedDoctorIds || []), ...selectedDoctorIds])
    ).slice(0, 10);

    const payload = {
      id: intakeId,
      patientId: patient.uid,
      patientName: patient.fullName,
      language,
      authorizedDoctorIds: mergedDoctorIds,
      originalTranscript: messages.slice(0, 60),
      aiSummary: generatedSummary,
      doctorEditedSummary: null,
      editHistory: [],
      status: 'pending_review' as const,
      reviewedByDoctorId: '',
      reviewedByDoctorName: '',
      doctorNotes: '',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    try {
      await setDoc(doc(db, 'intakes', intakeId), payload);
      const localRecord: IntakeRecord = {
        ...payload,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      onIntakeSaved(localRecord);
      setSavedNotice('Medical intake summary saved securely and shared with selected doctors.');
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `intakes/${intakeId}`);
    } finally {
      setIsSavingIntake(false);
    }
  };

  const handleResetChat = () => {
    setMessages([
      {
        role: 'assistant',
        text: currentLangMeta.greeting,
        timestamp: new Date().toISOString(),
      },
    ]);
    setChecklist({
      symptoms: false,
      duration: false,
      history: false,
      medications: false,
      allergies: false,
    });
    setIsIntakeComplete(false);
    setGeneratedSummary(null);
    setSavedNotice(null);
    setErrorMsg(null);
  };

  const hasUserMessages = messages.some((m) => m.role === 'user');

  return (
    <div className="space-y-6">
      {/* Language Selector & Progress Header */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-bold text-slate-900">Multilingual AI Intake Assistant</h2>
          <p className="text-xs sm:text-sm text-slate-600 mt-0.5">
            Speak or type in your preferred language. Gemini organizes your symptoms for your doctor without making a diagnosis.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
            {SUPPORTED_LANGUAGES.map((lang) => (
              <button
                key={lang.code}
                type="button"
                onClick={() => handleLanguageChange(lang.code)}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
                  language === lang.code
                    ? 'bg-blue-700 text-white shadow-xs'
                    : 'text-slate-700 hover:text-slate-900'
                }`}
              >
                {lang.nativeName}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => {
              const next = !voiceReadout;
              setVoiceReadout(next);
              if (!next && 'speechSynthesis' in window) {
                window.speechSynthesis.cancel();
              }
            }}
            title={voiceReadout ? 'Mute voice readout' : 'Read AI replies aloud'}
            className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap ${
              voiceReadout
                ? 'bg-blue-50 border-blue-200 text-blue-800'
                : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
            }`}
          >
            {voiceReadout ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
            <span className="hidden sm:inline">{voiceReadout ? 'Voice On' : 'Voice Off'}</span>
          </button>
        </div>
      </div>

      {/* Checklist Bar */}
      <div className="bg-white border border-slate-200 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs">
          {[
            { key: 'symptoms', label: 'Symptoms' },
            { key: 'duration', label: 'Duration' },
            { key: 'history', label: 'Past History' },
            { key: 'medications', label: 'Medicines' },
            { key: 'allergies', label: 'Allergies' },
          ].map((item) => {
            const done = checklist[item.key as keyof IntakeChecklist];
            return (
              <span
                key={item.key}
                className={`inline-flex items-center gap-1.5 font-medium ${
                  done ? 'text-emerald-700' : 'text-slate-500'
                }`}
              >
                {done ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                ) : (
                  <Circle className="w-4 h-4 text-slate-300 shrink-0" />
                )}
                {item.label}
              </span>
            );
          })}
        </div>

        <div className="flex items-center gap-2">
          {hasUserMessages && (
            <button
              type="button"
              onClick={handleResetChat}
              className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
            >
              New Session
            </button>
          )}
          <button
            type="button"
            disabled={!hasUserMessages || isSummarizing}
            onClick={handleGenerateSummary}
            className={`inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap disabled:opacity-50 ${
              isIntakeComplete
                ? 'bg-blue-700 text-white hover:bg-blue-800'
                : 'bg-blue-50 text-blue-800 border border-blue-200 hover:bg-blue-100'
            }`}
          >
            {isSummarizing ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <FileText className="w-3.5 h-3.5" />
            )}
            {isSummarizing ? 'Organizing Summary...' : 'Generate Medical Summary'}
          </button>
        </div>
      </div>

      {/* Chat Thread */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden flex flex-col">
        <div className="h-[360px] sm:h-[400px] overflow-y-auto p-4 sm:p-6 space-y-4 bg-slate-50/60">
          {messages.map((turn, idx) => {
            const isUser = turn.role === 'user';
            return (
              <div key={idx} className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}>
                <div
                  className={`max-w-[85%] sm:max-w-[75%] rounded-2xl px-4 py-3 text-sm leading-relaxed ${
                    isUser
                      ? 'bg-blue-700 text-white rounded-br-xs'
                      : 'bg-white border border-slate-200 text-slate-800 rounded-bl-xs'
                  }`}
                >
                  <div className="text-[11px] font-medium opacity-75 mb-1">
                    {isUser ? patient.fullName : 'Medi-Kiosk Assistant'}
                  </div>
                  <p className="whitespace-pre-wrap">{turn.text}</p>
                </div>
              </div>
            );
          })}

          {isSending && (
            <div className="flex justify-start">
              <div className="bg-white border border-slate-200 rounded-2xl rounded-bl-xs px-4 py-3 text-xs text-slate-500 flex items-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin text-blue-700" />
                <span>Thinking in {currentLangMeta.name}...</span>
              </div>
            </div>
          )}
          <div ref={chatEndRef} />
        </div>

        {errorMsg && (
          <div className="px-4 py-2.5 bg-red-50 border-t border-red-200 text-xs text-red-700 font-medium">
            {errorMsg}
          </div>
        )}

        {/* Composer */}
        <div className="p-3 sm:p-4 bg-white border-t border-slate-200 flex items-end gap-2.5">
          <button
            type="button"
            onClick={isRecording ? stopVoiceRecording : startVoiceRecording}
            disabled={isTranscribing || isSending}
            aria-label={isRecording ? 'Stop voice recording' : 'Start voice recording'}
            className={`min-h-[44px] min-w-[44px] px-3 rounded-xl flex items-center justify-center gap-1.5 text-xs font-semibold transition-colors shrink-0 ${
              isRecording
                ? 'bg-red-600 text-white hover:bg-red-700'
                : 'bg-blue-50 text-blue-800 border border-blue-200 hover:bg-blue-100'
            } disabled:opacity-50`}
          >
            {isTranscribing ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : isRecording ? (
              <>
                <Square className="w-3.5 h-3.5 fill-current" />
                <span className="hidden sm:inline">Stop</span>
              </>
            ) : (
              <>
                <Mic className="w-4 h-4" />
                <span className="hidden sm:inline">Speak</span>
              </>
            )}
          </button>

          <textarea
            rows={1}
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSendMessage();
              }
            }}
            placeholder={
              isRecording
                ? 'Listening... tap Stop when finished speaking.'
                : isTranscribing
                ? 'Transcribing your voice...'
                : currentLangMeta.placeholder
            }
            className="flex-1 resize-none rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-600/15 min-h-[44px] max-h-28"
          />

          <button
            type="button"
            disabled={!inputText.trim() || isSending || isRecording || isTranscribing}
            onClick={() => handleSendMessage()}
            aria-label="Send message"
            className="min-h-[44px] px-4 bg-blue-700 text-white rounded-xl hover:bg-blue-800 transition-colors flex items-center justify-center gap-1.5 text-xs font-semibold disabled:opacity-45 shrink-0"
          >
            <Send className="w-4 h-4" />
            <span className="hidden sm:inline">Send</span>
          </button>
        </div>
      </div>

      {/* Generated Structured Medical Summary */}
      {generatedSummary && (
        <div className="bg-white border border-blue-200 rounded-xl p-5 sm:p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-200">
            <div>
              <h3 className="text-base font-bold text-slate-900">
                Organized AI Medical History Summary
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Review your summary before saving. A verified doctor will review these records.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                const tempRecord: IntakeRecord = {
                  id: 'preview',
                  patientId: patient.uid,
                  patientName: patient.fullName,
                  language,
                  authorizedDoctorIds: selectedDoctorIds,
                  originalTranscript: messages,
                  aiSummary: generatedSummary,
                  doctorEditedSummary: null,
                  editHistory: [],
                  status: 'pending_review',
                  reviewedByDoctorId: '',
                  reviewedByDoctorName: '',
                  doctorNotes: '',
                  createdAt: new Date().toISOString(),
                };
                onPreviewPdf(buildIntakeSummaryPdf(tempRecord, patient));
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-blue-800 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 transition-colors whitespace-nowrap self-start"
            >
              <FileText className="w-3.5 h-3.5" />
              Preview PDF
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-sm">
            {[
              ['Patient Details', generatedSummary.patientDetails],
              ['Main Symptoms', generatedSummary.mainSymptoms],
              ['Duration of Symptoms', generatedSummary.symptomDuration],
              ['Previous Medical History', generatedSummary.previousMedicalHistory],
              ['Current Medications', generatedSummary.currentMedications],
              ['Allergies', generatedSummary.allergies],
              ['Other Relevant Information', generatedSummary.otherRelevantInfo],
              ['Clinical Intake Notes', generatedSummary.clinicalNotes],
            ].map(([label, val]) => (
              <div key={label} className="bg-slate-50 border border-slate-200 rounded-lg p-3.5">
                <div className="text-xs font-semibold text-blue-900 mb-1">{label}</div>
                <p className="text-slate-700 text-xs sm:text-sm leading-relaxed">{val}</p>
              </div>
            ))}
          </div>

          <div className="flex items-start gap-2.5 bg-amber-50 border border-amber-200 rounded-lg p-3.5 text-xs text-amber-900">
            <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
            <span>{generatedSummary.disclaimer}</span>
          </div>

          {verifiedDoctors.length > 0 && (
            <div>
              <div className="text-xs font-semibold text-slate-800 mb-2">
                Share with Authorized Verified Doctors (optional):
              </div>
              <div className="flex flex-wrap gap-2">
                {verifiedDoctors.map((docItem) => {
                  const selected = selectedDoctorIds.includes(docItem.uid);
                  return (
                    <button
                      key={docItem.uid}
                      type="button"
                      onClick={() => toggleDoctorSelection(docItem.uid)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                        selected
                          ? 'bg-blue-700 text-white border-blue-700'
                          : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                      }`}
                    >
                      {docItem.fullName} · {docItem.specialisation}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {savedNotice && (
            <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs font-medium text-emerald-800">
              {savedNotice}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-3 pt-2">
            <button
              type="button"
              disabled={isSavingIntake || Boolean(savedNotice)}
              onClick={handleSaveIntakeRecord}
              className="px-5 py-2.5 bg-blue-700 text-white text-sm font-semibold rounded-xl hover:bg-blue-800 transition-colors disabled:opacity-50"
            >
              {isSavingIntake
                ? 'Saving Summary...'
                : savedNotice
                ? 'Saved to Medical History'
                : 'Save Summary to Medical Record'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
