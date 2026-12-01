import { useState, type FormEvent } from 'react';
import {
  doc,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import {
  Calendar,
  Camera,
  Check,
  ExternalLink,
  FileText,
  History,
  LogOut,
  MessageSquareHeart,
  Plus,
  ShieldCheck,
  UserCog,
} from 'lucide-react';
import { fetchAuthorizedReportBlobUrl } from '../lib/api';
import {
  db,
  formatFirestoreDate,
  handleFirestoreError,
  logoutUser,
  OperationType,
} from '../lib/firebase';
import {
  buildIntakeSummaryPdf,
  buildMedicalReportPdf,
  type GeneratedPdfResult,
} from '../lib/pdfGenerator';
import {
  SUPPORTED_LANGUAGES,
  type AppointmentRecord,
  type DoctorPublic,
  type GenderOption,
  type IntakeRecord,
  type LanguageCode,
  type MedicalReportRecord,
  type PatientProfile,
  type VisitType,
} from '../types/medikiosk';
import { MultilingualChatbot } from './MultilingualChatbot';
import { PdfPreviewModal } from './PdfPreviewModal';
import { ReportScannerModal } from './ReportScannerModal';

interface PatientDashboardProps {
  patient: PatientProfile;
  intakes: IntakeRecord[];
  reports: MedicalReportRecord[];
  appointments: AppointmentRecord[];
  verifiedDoctors: DoctorPublic[];
  onProfileUpdated: (updated: PatientProfile) => void;
  onIntakeAdded: (intake: IntakeRecord) => void;
  onReportAdded: (report: MedicalReportRecord) => void;
  onAppointmentAdded: (appt: AppointmentRecord) => void;
  onAppointmentUpdated: (apptId: string, patch: Partial<AppointmentRecord>) => void;
  onBackHome: () => void;
  canSwitchToDoctor?: boolean;
  onSwitchToDoctor?: () => void;
}

type PatientTab = 'chatbot' | 'history' | 'reports' | 'appointments' | 'profile';

export function PatientDashboard({
  patient,
  intakes,
  reports,
  appointments,
  verifiedDoctors,
  onProfileUpdated,
  onIntakeAdded,
  onReportAdded,
  onAppointmentAdded,
  onAppointmentUpdated,
  onBackHome,
  canSwitchToDoctor,
  onSwitchToDoctor,
}: PatientDashboardProps) {
  const [activeTab, setActiveTab] = useState<PatientTab>('chatbot');
  const [scannerOpen, setScannerOpen] = useState(false);
  const [activePdf, setActivePdf] = useState<GeneratedPdfResult | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Profile editing state
  const [editName, setEditName] = useState(patient.fullName);
  const [editMobile, setEditMobile] = useState(patient.mobileNumber);
  const [editDob, setEditDob] = useState(patient.dateOfBirth);
  const [editGender, setEditGender] = useState<GenderOption>(patient.gender);
  const [editBlood, setEditBlood] = useState(patient.bloodGroup);
  const [editEmergency, setEditEmergency] = useState(patient.emergencyContact);
  const [editLang, setEditLang] = useState<LanguageCode>(patient.preferredLanguage);
  const [isSavingProfile, setIsSavingProfile] = useState(false);

  // Appointment booking state
  const [selectedDoctorId, setSelectedDoctorId] = useState(verifiedDoctors[0]?.uid || '');
  const [apptDate, setApptDate] = useState('2026-12-03');
  const [apptTime, setApptTime] = useState('10:30 AM');
  const [visitType, setVisitType] = useState<VisitType>('In-Person Kiosk');
  const [apptReason, setApptReason] = useState('');
  const [isBooking, setIsBooking] = useState(false);

  const syncDoctorAuthorizationAcrossRecords = async (nextAuthorizedIds: string[]) => {
    const batch = writeBatch(db);
    batch.update(doc(db, 'patients', patient.uid), {
      authorizedDoctorIds: nextAuthorizedIds,
      updatedAt: serverTimestamp(),
    });
    for (const intake of intakes) {
      batch.update(doc(db, 'intakes', intake.id), {
        authorizedDoctorIds: nextAuthorizedIds,
        updatedAt: serverTimestamp(),
      });
    }
    for (const report of reports) {
      batch.update(doc(db, 'reports', report.id), {
        authorizedDoctorIds: nextAuthorizedIds,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
    onProfileUpdated({ ...patient, authorizedDoctorIds: nextAuthorizedIds });
  };

  const handleToggleDoctorAccess = async (doctorId: string) => {
    setErrorMsg(null);
    const current = patient.authorizedDoctorIds || [];
    const next = current.includes(doctorId)
      ? current.filter((id) => id !== doctorId)
      : current.length < 10
      ? [...current, doctorId]
      : current;

    try {
      await syncDoctorAuthorizationAcrossRecords(next);
      setActionNotice('Doctor access permissions updated across your medical history and reports.');
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `patients/${patient.uid}`);
    }
  };

  const handleSaveProfile = async (e: FormEvent) => {
    e.preventDefault();
    setIsSavingProfile(true);
    setErrorMsg(null);
    setActionNotice(null);

    const patch = {
      fullName: editName.trim().slice(0, 120),
      mobileNumber: editMobile.trim().slice(0, 24),
      dateOfBirth: editDob.trim().slice(0, 20),
      gender: editGender,
      bloodGroup: editBlood.trim().slice(0, 12),
      emergencyContact: editEmergency.trim().slice(0, 120),
      preferredLanguage: editLang,
    };

    try {
      await updateDoc(doc(db, 'patients', patient.uid), {
        ...patch,
        updatedAt: serverTimestamp(),
      });
      onProfileUpdated({ ...patient, ...patch });
      setActionNotice('Personal details updated securely.');
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `patients/${patient.uid}`);
    } finally {
      setIsSavingProfile(false);
    }
  };

  const handleBookAppointment = async (e: FormEvent) => {
    e.preventDefault();
    const chosenDoc = verifiedDoctors.find((d) => d.uid === selectedDoctorId) || verifiedDoctors[0];
    if (!chosenDoc) {
      setErrorMsg('No verified doctors are available yet. Ask your clinic admin to verify a doctor account.');
      return;
    }

    setIsBooking(true);
    setErrorMsg(null);
    setActionNotice(null);

    const apptId = `appt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const nextAuthorizedIds = Array.from(
      new Set([...(patient.authorizedDoctorIds || []), chosenDoc.uid])
    ).slice(0, 10);

    const newAppt: AppointmentRecord = {
      id: apptId,
      patientId: patient.uid,
      patientName: patient.fullName,
      doctorId: chosenDoc.uid,
      doctorName: chosenDoc.fullName,
      doctorSpecialisation: chosenDoc.specialisation,
      authorizedDoctorIds: [chosenDoc.uid],
      scheduledDate: apptDate,
      scheduledTime: apptTime,
      visitType,
      reason: apptReason.trim().slice(0, 400) || 'General medical consultation',
      status: 'scheduled',
      consultationNotes: '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    try {
      if (!patient.authorizedDoctorIds.includes(chosenDoc.uid)) {
        await syncDoctorAuthorizationAcrossRecords(nextAuthorizedIds);
      }
      await setDoc(doc(db, 'appointments', apptId), {
        ...newAppt,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      onAppointmentAdded(newAppt);
      setApptReason('');
      setActionNotice(`Appointment booked with ${chosenDoc.fullName}, who is now authorized to review your records.`);
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `appointments/${apptId}`);
    } finally {
      setIsBooking(false);
    }
  };

  const handleCancelAppointment = async (apptId: string) => {
    try {
      await updateDoc(doc(db, 'appointments', apptId), {
        status: 'cancelled',
        updatedAt: serverTimestamp(),
      });
      onAppointmentUpdated(apptId, { status: 'cancelled' });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `appointments/${apptId}`);
    }
  };

  const handleOpenOriginalFile = async (serverFileKey: string) => {
    try {
      const url = await fetchAuthorizedReportBlobUrl(serverFileKey);
      const link = document.createElement('a');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Original file unavailable.');
    }
  };

  const navItems: Array<{ id: PatientTab; label: string; icon: typeof MessageSquareHeart }> = [
    { id: 'chatbot', label: 'AI Chatbot', icon: MessageSquareHeart },
    { id: 'history', label: 'Medical History', icon: History },
    { id: 'reports', label: 'Reports & PDFs', icon: Camera },
    { id: 'appointments', label: 'Appointments', icon: Calendar },
    { id: 'profile', label: 'Profile & Access', icon: UserCog },
  ];

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 bg-white border-b border-slate-200 px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onBackHome}
            className="flex items-center gap-2 font-bold text-blue-900 whitespace-nowrap shrink-0"
          >
            <img
              src="/src/assets/images/logo_medikiosk_emblem_1796125139593.jpg"
              alt="Medi-Kiosk"
              referrerPolicy="no-referrer"
              className="w-7 h-7 rounded-lg object-cover border border-slate-200"
            />
            <span>Medi-Kiosk</span>
          </button>
          <span className="hidden sm:inline text-slate-300">/</span>
          <span className="hidden sm:inline text-xs font-medium text-slate-600 truncate">
            Patient Portal · {patient.fullName}
          </span>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          {canSwitchToDoctor && onSwitchToDoctor && (
            <button
              type="button"
              onClick={onSwitchToDoctor}
              className="px-3 py-1.5 text-xs font-semibold text-blue-800 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 whitespace-nowrap"
            >
              Doctor View
            </button>
          )}
          <button
            type="button"
            onClick={() => setScannerOpen(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-blue-700 text-white text-xs font-semibold rounded-lg hover:bg-blue-800 whitespace-nowrap"
          >
            <Camera className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Scan Report</span>
          </button>
          <button
            type="button"
            onClick={() => logoutUser()}
            aria-label="Sign out"
            className="p-2 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-100"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </header>

      <div className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Sidebar (Desktop) & Horizontal Tabs (Mobile) */}
        <aside className="lg:col-span-3 space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl p-4">
            <div className="text-sm font-bold text-slate-900 truncate">{patient.fullName}</div>
            <div className="text-xs text-slate-500 mt-0.5 font-mono">{patient.mobileNumber}</div>
            <div className="text-xs text-slate-500 mt-1">
              {patient.gender} · Blood {patient.bloodGroup || 'N/A'} ·{' '}
              {SUPPORTED_LANGUAGES.find((l) => l.code === patient.preferredLanguage)?.name}
            </div>
            <div className="grid grid-cols-3 gap-2 mt-4 pt-3 border-t border-slate-200 text-center">
              <div>
                <div className="text-base font-bold text-blue-800 tabular-nums">{intakes.length}</div>
                <div className="text-[11px] text-slate-500">Intakes</div>
              </div>
              <div>
                <div className="text-base font-bold text-blue-800 tabular-nums">{reports.length}</div>
                <div className="text-[11px] text-slate-500">Reports</div>
              </div>
              <div>
                <div className="text-base font-bold text-blue-800 tabular-nums">{appointments.length}</div>
                <div className="text-[11px] text-slate-500">Visits</div>
              </div>
            </div>
          </div>

          <nav className="flex lg:flex-col gap-1.5 overflow-x-auto pb-1 lg:pb-0">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setActiveTab(item.id);
                    setActionNotice(null);
                    setErrorMsg(null);
                  }}
                  className={`flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl text-xs sm:text-sm font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-blue-700 text-white'
                      : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </aside>

        {/* Main Content Viewport */}
        <main className="lg:col-span-9 space-y-5">
          {actionNotice && (
            <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-xl text-xs font-medium text-emerald-800">
              {actionNotice}
            </div>
          )}
          {errorMsg && (
            <div className="p-3.5 bg-red-50 border border-red-200 rounded-xl text-xs font-medium text-red-700">
              {errorMsg}
            </div>
          )}

          {activeTab === 'chatbot' && (
            <MultilingualChatbot
              patient={patient}
              verifiedDoctors={verifiedDoctors}
              onIntakeSaved={onIntakeAdded}
              onPreviewPdf={setActivePdf}
            />
          )}

          {activeTab === 'history' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-lg font-bold text-slate-900">Medical History & AI Summaries</h2>
                  <p className="text-xs text-slate-500">
                    Structured clinical intake records saved from your multilingual conversations.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTab('chatbot')}
                  className="px-3.5 py-2 bg-blue-700 text-white text-xs font-semibold rounded-lg hover:bg-blue-800 whitespace-nowrap"
                >
                  New AI Intake
                </button>
              </div>

              {intakes.length === 0 ? (
                <div className="bg-white border border-slate-200 rounded-xl p-10 text-center">
                  <p className="text-sm font-medium text-slate-700 mb-2">
                    No intake summaries recorded yet.
                  </p>
                  <p className="text-xs text-slate-500 mb-5">
                    Start a conversation with the Multilingual AI Chatbot to generate your first medical summary.
                  </p>
                  <button
                    type="button"
                    onClick={() => setActiveTab('chatbot')}
                    className="px-4 py-2.5 bg-blue-700 text-white text-xs font-semibold rounded-lg hover:bg-blue-800"
                  >
                    Start Intake Chat
                  </button>
                </div>
              ) : (
                intakes.map((intake) => {
                  const summary = intake.doctorEditedSummary || intake.aiSummary;
                  return (
                    <div
                      key={intake.id}
                      className="bg-white border border-slate-200 rounded-xl p-5 space-y-4"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-200">
                        <div>
                          <div className="text-sm font-bold text-slate-900">
                            Intake Summary · {intake.language.toUpperCase()}
                          </div>
                          <div className="text-xs text-slate-500 mt-0.5">
                            {formatFirestoreDate(intake.createdAt)} ·{' '}
                            <span
                              className={
                                intake.status === 'reviewed'
                                  ? 'text-emerald-700 font-semibold'
                                  : 'text-amber-700 font-semibold'
                              }
                            >
                              {intake.status === 'reviewed'
                                ? `Reviewed by ${intake.reviewedByDoctorName || 'Doctor'}`
                                : 'Pending Doctor Review'}
                            </span>
                          </div>
                        </div>

                        <button
                          type="button"
                          onClick={() => setActivePdf(buildIntakeSummaryPdf(intake, patient))}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-blue-800 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 whitespace-nowrap self-start"
                        >
                          <FileText className="w-3.5 h-3.5" />
                          Preview / Download PDF
                        </button>
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                        <div>
                          <span className="font-semibold text-slate-800">Main Symptoms: </span>
                          <span className="text-slate-600">{summary.mainSymptoms}</span>
                        </div>
                        <div>
                          <span className="font-semibold text-slate-800">Duration: </span>
                          <span className="text-slate-600">{summary.symptomDuration}</span>
                        </div>
                        <div>
                          <span className="font-semibold text-slate-800">Previous History: </span>
                          <span className="text-slate-600">{summary.previousMedicalHistory}</span>
                        </div>
                        <div>
                          <span className="font-semibold text-slate-800">Medications & Allergies: </span>
                          <span className="text-slate-600">
                            {summary.currentMedications} · Allergies: {summary.allergies}
                          </span>
                        </div>
                      </div>

                      {intake.doctorNotes && (
                        <div className="bg-blue-50/70 border border-blue-200 rounded-lg p-3 text-xs text-blue-950">
                          <span className="font-semibold">Doctor Review Notes: </span>
                          {intake.doctorNotes}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}

          {activeTab === 'reports' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h2 className="text-lg font-bold text-slate-900">
                    Uploaded Reports & Generated PDFs
                  </h2>
                  <p className="text-xs text-slate-500">
                    Photograph paper reports or upload PDFs/images, verify extracted data, and export clean PDFs.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setScannerOpen(true)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-blue-700 text-white text-xs font-semibold rounded-lg hover:bg-blue-800 whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add Report
                </button>
              </div>

              {reports.length === 0 ? (
                <div className="bg-white border border-slate-200 rounded-xl p-10 text-center">
                  <p className="text-sm font-medium text-slate-700 mb-2">
                    No medical reports uploaded yet.
                  </p>
                  <p className="text-xs text-slate-500 mb-5">
                    Use your phone camera or upload an existing lab report or prescription.
                  </p>
                  <button
                    type="button"
                    onClick={() => setScannerOpen(true)}
                    className="inline-flex items-center gap-2 px-4 py-2.5 bg-blue-700 text-white text-xs font-semibold rounded-lg hover:bg-blue-800"
                  >
                    <Camera className="w-4 h-4" />
                    Scan or Upload Report
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-4">
                  {reports.map((report) => (
                    <div
                      key={report.id}
                      className="bg-white border border-slate-200 rounded-xl p-5 space-y-3"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-200">
                        <div>
                          <h3 className="text-sm font-bold text-slate-900">{report.title}</h3>
                          <div className="text-xs text-slate-500 mt-0.5">
                            {report.reportType.replace(/_/g, ' ')} ·{' '}
                            {report.facilityName || 'Clinic Document'} ·{' '}
                            {report.reportDate || formatFirestoreDate(report.createdAt)}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          {report.serverFileKey && (
                            <button
                              type="button"
                              onClick={() => handleOpenOriginalFile(report.serverFileKey)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                              Original File
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setActivePdf(buildMedicalReportPdf(report, patient))}
                            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-blue-700 rounded-lg hover:bg-blue-800"
                          >
                            <FileText className="w-3.5 h-3.5" />
                            Preview & Download PDF
                          </button>
                        </div>
                      </div>

                      {report.vitalsOrLabValues.length > 0 && (
                        <div className="overflow-x-auto">
                          <table className="w-full text-xs text-left">
                            <thead>
                              <tr className="border-b border-slate-200 text-slate-500">
                                <th className="py-1.5 pr-3 font-medium">Parameter</th>
                                <th className="py-1.5 pr-3 font-medium">Value</th>
                                <th className="py-1.5 font-medium">Reference</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                              {report.vitalsOrLabValues.map((v, i) => (
                                <tr key={i}>
                                  <td className="py-1.5 pr-3 font-medium text-slate-800">{v.label}</td>
                                  <td className="py-1.5 pr-3 font-mono tabular-nums text-blue-800">
                                    {v.value} {v.unit}
                                  </td>
                                  <td className="py-1.5 font-mono text-slate-500">{v.referenceRange}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}

                      {report.structuredFindings.length > 0 && (
                        <div className="text-xs text-slate-700">
                          <span className="font-semibold text-slate-900">Key Findings: </span>
                          {report.structuredFindings.join(' · ')}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeTab === 'appointments' && (
            <div className="space-y-6">
              <div className="bg-white border border-slate-200 rounded-xl p-5">
                <h2 className="text-base font-bold text-slate-900 mb-1">Book an Appointment</h2>
                <p className="text-xs text-slate-500 mb-4">
                  Booking an appointment automatically authorizes that verified doctor to view your intake summaries and uploaded reports.
                </p>

                {verifiedDoctors.length === 0 ? (
                  <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-600">
                    No verified doctors available yet. Once a doctor registers and is verified by the clinic administrator, they will appear here.
                  </div>
                ) : (
                  <form onSubmit={handleBookAppointment} className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Select Verified Doctor
                      </label>
                      <select
                        value={selectedDoctorId}
                        onChange={(e) => setSelectedDoctorId(e.target.value)}
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm bg-white"
                      >
                        {verifiedDoctors.map((d) => (
                          <option key={d.uid} value={d.uid}>
                            {d.fullName} ({d.specialisation})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Visit Type
                      </label>
                      <select
                        value={visitType}
                        onChange={(e) => setVisitType(e.target.value as VisitType)}
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm bg-white"
                      >
                        <option value="In-Person Kiosk">In-Person Kiosk</option>
                        <option value="Follow-up">Follow-up</option>
                        <option value="Teleconsultation">Teleconsultation</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Date
                      </label>
                      <input
                        type="date"
                        required
                        value={apptDate}
                        onChange={(e) => setApptDate(e.target.value)}
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Preferred Time
                      </label>
                      <input
                        type="text"
                        required
                        value={apptTime}
                        onChange={(e) => setApptTime(e.target.value)}
                        placeholder="10:30 AM"
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Reason for Visit
                      </label>
                      <input
                        type="text"
                        value={apptReason}
                        onChange={(e) => setApptReason(e.target.value)}
                        placeholder="e.g. Follow-up on fever & blood test results"
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                      />
                    </div>
                    <div className="sm:col-span-2 flex justify-end">
                      <button
                        type="submit"
                        disabled={isBooking}
                        className="px-5 py-2.5 bg-blue-700 text-white text-xs font-semibold rounded-xl hover:bg-blue-800 disabled:opacity-50"
                      >
                        {isBooking ? 'Scheduling...' : 'Confirm Appointment'}
                      </button>
                    </div>
                  </form>
                )}
              </div>

              <div className="space-y-3">
                <h3 className="text-sm font-bold text-slate-900">Your Scheduled & Past Visits</h3>
                {appointments.length === 0 ? (
                  <div className="bg-white border border-slate-200 rounded-xl p-6 text-xs text-slate-500">
                    No appointments scheduled yet.
                  </div>
                ) : (
                  appointments.map((appt) => (
                    <div
                      key={appt.id}
                      className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="space-y-1">
                        <div className="text-sm font-bold text-slate-900">
                          {appt.doctorName} · {appt.doctorSpecialisation}
                        </div>
                        <div className="text-xs text-slate-600 font-mono">
                          {appt.scheduledDate} at {appt.scheduledTime} · {appt.visitType} ·{' '}
                          <span className="font-sans font-semibold uppercase">{appt.status}</span>
                        </div>
                        <div className="text-xs text-slate-500">{appt.reason}</div>
                        {appt.consultationNotes && (
                          <div className="text-xs text-blue-900 bg-blue-50 border border-blue-200 rounded-lg p-2 mt-1">
                            <strong>Consultation Notes:</strong> {appt.consultationNotes}
                          </div>
                        )}
                      </div>

                      {appt.status === 'scheduled' && (
                        <button
                          type="button"
                          onClick={() => handleCancelAppointment(appt.id)}
                          className="px-3 py-1.5 text-xs font-semibold text-red-700 border border-red-200 rounded-lg hover:bg-red-50 self-start sm:self-center whitespace-nowrap"
                        >
                          Cancel Visit
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {activeTab === 'profile' && (
            <div className="space-y-6">
              <form
                onSubmit={handleSaveProfile}
                className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4"
              >
                <div>
                  <h2 className="text-base font-bold text-slate-900">Update Personal Details</h2>
                  <p className="text-xs text-slate-500">
                    Consent recorded on {formatFirestoreDate(patient.consentTimestamp)}.
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">Full Name</label>
                    <input
                      type="text"
                      required
                      value={editName}
                      onChange={(e) => setEditName(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">Mobile Number</label>
                    <input
                      type="tel"
                      required
                      value={editMobile}
                      onChange={(e) => setEditMobile(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">Date of Birth</label>
                    <input
                      type="date"
                      value={editDob}
                      onChange={(e) => setEditDob(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">Gender</label>
                    <select
                      value={editGender}
                      onChange={(e) => setEditGender(e.target.value as GenderOption)}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm bg-white"
                    >
                      <option value="Female">Female</option>
                      <option value="Male">Male</option>
                      <option value="Other">Other</option>
                      <option value="Prefer not to say">Prefer not to say</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">Blood Group</label>
                    <input
                      type="text"
                      value={editBlood}
                      onChange={(e) => setEditBlood(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">Preferred Language</label>
                    <select
                      value={editLang}
                      onChange={(e) => setEditLang(e.target.value as LanguageCode)}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm bg-white"
                    >
                      <option value="en">English</option>
                      <option value="kn">ಕನ್ನಡ (Kannada)</option>
                      <option value="hi">हिन्दी (Hindi)</option>
                      <option value="te">తెలుగు (Telugu)</option>
                    </select>
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Emergency Contact
                    </label>
                    <input
                      type="text"
                      value={editEmergency}
                      onChange={(e) => setEditEmergency(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                </div>

                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={isSavingProfile}
                    className="inline-flex items-center gap-1.5 px-5 py-2.5 bg-blue-700 text-white text-xs font-semibold rounded-xl hover:bg-blue-800 disabled:opacity-50"
                  >
                    <Check className="w-4 h-4" />
                    {isSavingProfile ? 'Saving...' : 'Save Personal Details'}
                  </button>
                </div>
              </form>

              <div className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-3">
                <div className="flex items-center gap-2 text-sm font-bold text-slate-900">
                  <ShieldCheck className="w-4 h-4 text-blue-700" />
                  <span>Doctor Access Permissions</span>
                </div>
                <p className="text-xs text-slate-500">
                  Only verified doctors you explicitly authorize below can view your profile, intake summaries, and medical reports.
                </p>

                {verifiedDoctors.length === 0 ? (
                  <p className="text-xs text-slate-500">No verified doctors currently listed.</p>
                ) : (
                  <div className="space-y-2">
                    {verifiedDoctors.map((docItem) => {
                      const authorized = (patient.authorizedDoctorIds || []).includes(docItem.uid);
                      return (
                        <div
                          key={docItem.uid}
                          className="p-3 border border-slate-200 rounded-lg flex items-center justify-between gap-3"
                        >
                          <div className="text-xs">
                            <div className="font-bold text-slate-900">{docItem.fullName}</div>
                            <div className="text-slate-500">
                              {docItem.qualification} · {docItem.specialisation}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleToggleDoctorAccess(docItem.uid)}
                            className={`px-3.5 py-1.5 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap ${
                              authorized
                                ? 'bg-emerald-700 text-white hover:bg-emerald-800'
                                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                            }`}
                          >
                            {authorized ? 'Authorized' : 'Grant Access'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </main>
      </div>

      <ReportScannerModal
        isOpen={scannerOpen}
        onClose={() => setScannerOpen(false)}
        patient={patient}
        onReportSaved={onReportAdded}
        onPreviewPdf={setActivePdf}
      />

      <PdfPreviewModal pdf={activePdf} onClose={() => setActivePdf(null)} />
    </div>
  );
}
