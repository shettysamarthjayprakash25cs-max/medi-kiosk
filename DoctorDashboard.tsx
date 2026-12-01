import { useMemo, useState, type FormEvent } from 'react';
import { doc, serverTimestamp, updateDoc } from 'firebase/firestore';
import {
  Calendar,
  CheckCircle2,
  ClipboardEdit,
  Database,
  ExternalLink,
  FileText,
  History,
  Loader2,
  LogOut,
  MessageSquareText,
  Search,
  UserRound,
} from 'lucide-react';
import { fetchAuthorizedReportBlobUrl } from '../lib/api';
import { seedDummyPatientsForDoctor } from '../lib/demoData';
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
import type {
  AppointmentRecord,
  DoctorPrivate,
  GenderOption,
  IntakeEditEntry,
  IntakeRecord,
  IntakeSummaryData,
  MedicalReportRecord,
  PatientProfile,
} from '../types/medikiosk';
import { PdfPreviewModal } from './PdfPreviewModal';

interface DoctorDashboardProps {
  doctor: DoctorPrivate;
  patients: PatientProfile[];
  intakes: IntakeRecord[];
  reports: MedicalReportRecord[];
  appointments: AppointmentRecord[];
  onBackHome: () => void;
  canSwitchToPatient?: boolean;
  onSwitchToPatient?: () => void;
}

type PatientDetailTab = 'summaries' | 'reports' | 'consultations' | 'demographics';

export function DoctorDashboard({
  doctor,
  patients,
  intakes,
  reports,
  appointments,
  onBackHome,
  canSwitchToPatient,
  onSwitchToPatient,
}: DoctorDashboardProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedPatientId, setSelectedPatientId] = useState<string>(patients[0]?.uid || '');
  const [detailTab, setDetailTab] = useState<PatientDetailTab>('summaries');
  const [activePdf, setActivePdf] = useState<GeneratedPdfResult | null>(null);
  const [isSeeding, setIsSeeding] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Doctor Intake Editor State
  const [editingIntakeId, setEditingIntakeId] = useState<string | null>(null);
  const [draftSummary, setDraftSummary] = useState<IntakeSummaryData | null>(null);
  const [draftDoctorNotes, setDraftDoctorNotes] = useState('');
  const [changeReason, setChangeReason] = useState('');
  const [isSavingIntakeEdit, setIsSavingIntakeEdit] = useState(false);
  const [showOriginalTranscriptId, setShowOriginalTranscriptId] = useState<string | null>(null);

  // Patient Demographics Edit State
  const [editingDemographics, setEditingDemographics] = useState(false);
  const [demoName, setDemoName] = useState('');
  const [demoMobile, setDemoMobile] = useState('');
  const [demoDob, setDemoDob] = useState('');
  const [demoGender, setDemoGender] = useState<GenderOption>('Female');
  const [demoBlood, setDemoBlood] = useState('');
  const [demoEmergency, setDemoEmergency] = useState('');
  const [isSavingDemographics, setIsSavingDemographics] = useState(false);

  // Consultation note state per appointment
  const [consultNotesMap, setConsultNotesMap] = useState<Record<string, string>>({});
  const [savingApptId, setSavingApptId] = useState<string | null>(null);

  const filteredPatients = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return patients;
    return patients.filter(
      (p) =>
        p.fullName.toLowerCase().includes(q) ||
        p.email.toLowerCase().includes(q) ||
        p.mobileNumber.toLowerCase().includes(q)
    );
  }, [patients, searchQuery]);

  const selectedPatient =
    filteredPatients.find((p) => p.uid === selectedPatientId) ||
    patients.find((p) => p.uid === selectedPatientId) ||
    filteredPatients[0] ||
    null;

  const patientIntakes = useMemo(
    () => intakes.filter((i) => i.patientId === selectedPatient?.uid),
    [intakes, selectedPatient]
  );

  const patientReports = useMemo(
    () => reports.filter((r) => r.patientId === selectedPatient?.uid),
    [reports, selectedPatient]
  );

  const patientAppointments = useMemo(
    () => appointments.filter((a) => a.patientId === selectedPatient?.uid),
    [appointments, selectedPatient]
  );

  const handleSeedDemoPatients = async () => {
    setIsSeeding(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const count = await seedDummyPatientsForDoctor(
        doctor.uid,
        doctor.fullName,
        doctor.specialisation
      );
      setNotice(`Loaded ${count} sample patients with Kannada, Hindi, and Telugu intake records.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load dummy patient data.');
    } finally {
      setIsSeeding(false);
    }
  };

  const beginEditIntake = (intake: IntakeRecord) => {
    const base = intake.doctorEditedSummary || intake.aiSummary;
    setEditingIntakeId(intake.id);
    setDraftSummary({ ...base });
    setDraftDoctorNotes(intake.doctorNotes || '');
    setChangeReason('');
    setNotice(null);
    setErrorMsg(null);
  };

  const handleSaveIntakeCorrections = async (intake: IntakeRecord) => {
    if (!draftSummary) return;
    setIsSavingIntakeEdit(true);
    setErrorMsg(null);
    setNotice(null);

    const previousSnapshot = intake.doctorEditedSummary || intake.aiSummary;
    const newHistoryEntry: IntakeEditEntry = {
      editedByUid: doctor.uid,
      editedByName: doctor.fullName,
      editedAt: new Date().toISOString(),
      changeSummary: changeReason.trim() || 'Doctor clinical summary review & update',
      previousSummary: previousSnapshot,
    };

    const nextHistory = [...(intake.editHistory || []), newHistoryEntry].slice(-30);

    try {
      await updateDoc(doc(db, 'intakes', intake.id), {
        doctorEditedSummary: draftSummary,
        editHistory: nextHistory,
        status: 'reviewed',
        reviewedByDoctorId: doctor.uid,
        reviewedByDoctorName: doctor.fullName,
        doctorNotes: draftDoctorNotes.trim().slice(0, 4000),
        updatedAt: serverTimestamp(),
      });
      setEditingIntakeId(null);
      setDraftSummary(null);
      setNotice('Medical summary updated and logged in edit history. Original patient responses remain preserved.');
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `intakes/${intake.id}`);
    } finally {
      setIsSavingIntakeEdit(false);
    }
  };

  const startEditDemographics = (p: PatientProfile) => {
    setDemoName(p.fullName);
    setDemoMobile(p.mobileNumber);
    setDemoDob(p.dateOfBirth);
    setDemoGender(p.gender);
    setDemoBlood(p.bloodGroup);
    setDemoEmergency(p.emergencyContact);
    setEditingDemographics(true);
  };

  const handleSaveDemographics = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedPatient) return;
    setIsSavingDemographics(true);
    setErrorMsg(null);
    try {
      await updateDoc(doc(db, 'patients', selectedPatient.uid), {
        fullName: demoName.trim().slice(0, 120),
        mobileNumber: demoMobile.trim().slice(0, 24),
        dateOfBirth: demoDob.trim().slice(0, 20),
        gender: demoGender,
        bloodGroup: demoBlood.trim().slice(0, 12),
        emergencyContact: demoEmergency.trim().slice(0, 120),
        updatedAt: serverTimestamp(),
      });
      setEditingDemographics(false);
      setNotice('Patient demographic details updated.');
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `patients/${selectedPatient.uid}`);
    } finally {
      setIsSavingDemographics(false);
    }
  };

  const handleCompleteAppointment = async (appt: AppointmentRecord) => {
    setSavingApptId(appt.id);
    setErrorMsg(null);
    const notes = consultNotesMap[appt.id] ?? appt.consultationNotes ?? '';
    try {
      await updateDoc(doc(db, 'appointments', appt.id), {
        status: 'completed',
        consultationNotes: notes.trim().slice(0, 4000),
        updatedAt: serverTimestamp(),
      });
      setNotice('Consultation notes saved and appointment marked completed.');
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `appointments/${appt.id}`);
    } finally {
      setSavingApptId(null);
    }
  };

  const handleOpenOriginalReport = async (serverFileKey: string) => {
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
      setErrorMsg(err instanceof Error ? err.message : 'Original file unavailable on this server.');
    }
  };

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
            Doctor Portal · {doctor.fullName} ({doctor.specialisation})
          </span>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          {canSwitchToPatient && onSwitchToPatient && (
            <button
              type="button"
              onClick={onSwitchToPatient}
              className="px-3 py-1.5 text-xs font-semibold text-blue-800 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 whitespace-nowrap"
            >
              Patient View
            </button>
          )}
          <button
            type="button"
            disabled={isSeeding}
            onClick={handleSeedDemoPatients}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-white border border-slate-300 text-slate-700 text-xs font-semibold rounded-lg hover:bg-slate-50 whitespace-nowrap disabled:opacity-50"
          >
            {isSeeding ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Database className="w-3.5 h-3.5" />}
            <span className="hidden sm:inline">Load Dummy Patients</span>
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
        {/* Authorized Patients Sidebar */}
        <aside className="lg:col-span-4 space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-slate-900">
                Authorized Patients ({patients.length})
              </h2>
              <span className="text-[11px] font-medium text-emerald-700">Verified Doctor</span>
            </div>

            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search name, email, or mobile..."
                className="w-full pl-9 pr-3 py-2 text-xs sm:text-sm rounded-lg border border-slate-300 focus:outline-none focus:border-blue-600"
              />
            </div>

            <div className="space-y-2 max-h-[520px] overflow-y-auto pr-1">
              {filteredPatients.length === 0 ? (
                <div className="py-8 text-center space-y-3">
                  <p className="text-xs text-slate-500">
                    {patients.length === 0
                      ? 'No authorized patients assigned yet.'
                      : 'No patients match your search.'}
                  </p>
                  {patients.length === 0 && (
                    <button
                      type="button"
                      disabled={isSeeding}
                      onClick={handleSeedDemoPatients}
                      className="px-3.5 py-2 bg-blue-700 text-white text-xs font-semibold rounded-lg hover:bg-blue-800"
                    >
                      {isSeeding ? 'Loading...' : 'Load Dummy Patient Cases'}
                    </button>
                  )}
                </div>
              ) : (
                filteredPatients.map((p) => {
                  const isSelected = selectedPatient?.uid === p.uid;
                  const pendingCount = intakes.filter(
                    (i) => i.patientId === p.uid && i.status === 'pending_review'
                  ).length;
                  return (
                    <button
                      key={p.uid}
                      type="button"
                      onClick={() => {
                        setSelectedPatientId(p.uid);
                        setEditingIntakeId(null);
                        setEditingDemographics(false);
                        setNotice(null);
                        setErrorMsg(null);
                      }}
                      className={`w-full text-left p-3.5 rounded-xl border transition-colors ${
                        isSelected
                          ? 'bg-blue-50 border-blue-300'
                          : 'bg-white border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-bold text-slate-900 truncate">
                          {p.fullName}
                        </span>
                        {pendingCount > 0 && (
                          <span className="text-[11px] font-semibold text-amber-800 tabular-nums shrink-0">
                            {pendingCount} Pending
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-slate-500 font-mono mt-0.5 truncate">
                        {p.mobileNumber}
                      </div>
                      <div className="text-xs text-slate-500 truncate mt-0.5">{p.email}</div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </aside>

        {/* Patient Clinical Workspace */}
        <main className="lg:col-span-8 space-y-5">
          {notice && (
            <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-xl text-xs font-medium text-emerald-800">
              {notice}
            </div>
          )}
          {errorMsg && (
            <div className="p-3.5 bg-red-50 border border-red-200 rounded-xl text-xs font-medium text-red-700">
              {errorMsg}
            </div>
          )}

          {!selectedPatient ? (
            <div className="bg-white border border-slate-200 rounded-xl p-12 text-center">
              <UserRound className="w-10 h-10 text-slate-300 mx-auto mb-3" />
              <h3 className="text-base font-bold text-slate-900 mb-1">
                Select an authorized patient
              </h3>
              <p className="text-xs text-slate-500 max-w-md mx-auto">
                Choose a patient on the left or load sample dummy patient cases to inspect multilingual AI summaries, uploaded reports, and edit audit logs.
              </p>
            </div>
          ) : (
            <>
              {/* Patient Header Card */}
              <div className="bg-white border border-slate-200 rounded-xl p-5">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-200">
                  <div>
                    <h1 className="text-xl font-bold text-slate-900">{selectedPatient.fullName}</h1>
                    <div className="text-xs text-slate-500 mt-1">
                      <span className="font-mono">{selectedPatient.mobileNumber}</span> ·{' '}
                      <span>{selectedPatient.email}</span> · Blood{' '}
                      <span>{selectedPatient.bloodGroup || 'N/A'}</span> ·{' '}
                      <span>{selectedPatient.gender}</span>
                    </div>
                  </div>
                  <div className="text-xs text-slate-500">
                    DOB: <span className="font-mono">{selectedPatient.dateOfBirth || 'N/A'}</span>
                  </div>
                </div>

                {/* Workspace Navigation */}
                <div className="flex flex-wrap items-center gap-1.5 pt-4">
                  {[
                    { id: 'summaries', label: `AI Summaries (${patientIntakes.length})`, icon: ClipboardEdit },
                    { id: 'reports', label: `Reports & PDFs (${patientReports.length})`, icon: FileText },
                    { id: 'consultations', label: `Consultations (${patientAppointments.length})`, icon: Calendar },
                    { id: 'demographics', label: 'Patient Details', icon: UserRound },
                  ].map((tab) => {
                    const Icon = tab.icon;
                    const active = detailTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setDetailTab(tab.id as PatientDetailTab)}
                        className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap ${
                          active
                            ? 'bg-blue-700 text-white'
                            : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5" />
                        {tab.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* AI Summaries + Doctor Corrections + Audit History */}
              {detailTab === 'summaries' && (
                <div className="space-y-4">
                  {patientIntakes.length === 0 ? (
                    <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-xs text-slate-500">
                      This patient has not completed an AI intake conversation yet.
                    </div>
                  ) : (
                    patientIntakes.map((intake) => {
                      const activeSummary = intake.doctorEditedSummary || intake.aiSummary;
                      const isEditing = editingIntakeId === intake.id && draftSummary;
                      const showTranscript = showOriginalTranscriptId === intake.id;

                      return (
                        <div
                          key={intake.id}
                          className="bg-white border border-slate-200 rounded-xl p-5 space-y-4"
                        >
                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-200">
                            <div>
                              <div className="text-sm font-bold text-slate-900">
                                Intake Record · {intake.language.toUpperCase()}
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
                                    ? `Reviewed by ${intake.reviewedByDoctorName}`
                                    : 'Needs Doctor Review'}
                                </span>
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                onClick={() =>
                                  setShowOriginalTranscriptId(showTranscript ? null : intake.id)
                                }
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50"
                              >
                                <MessageSquareText className="w-3.5 h-3.5" />
                                {showTranscript ? 'Hide Transcript' : 'Original Responses'}
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  setActivePdf(buildIntakeSummaryPdf(intake, selectedPatient))
                                }
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-blue-800 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100"
                              >
                                <FileText className="w-3.5 h-3.5" />
                                PDF
                              </button>
                              {!isEditing && (
                                <button
                                  type="button"
                                  onClick={() => beginEditIntake(intake)}
                                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-blue-700 rounded-lg hover:bg-blue-800"
                                >
                                  <ClipboardEdit className="w-3.5 h-3.5" />
                                  Edit & Review
                                </button>
                              )}
                            </div>
                          </div>

                          {/* Original Transcript (Immutable) */}
                          {showTranscript && (
                            <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-2.5">
                              <div className="text-xs font-bold text-slate-800">
                                Original Patient Conversation (Immutable Record)
                              </div>
                              <div className="space-y-2 max-h-60 overflow-y-auto">
                                {intake.originalTranscript.map((turn, idx) => (
                                  <div key={idx} className="text-xs">
                                    <span className="font-semibold text-slate-900">
                                      {turn.role === 'user' ? selectedPatient.fullName : 'Medi-Kiosk AI'}:{' '}
                                    </span>
                                    <span className="text-slate-700">{turn.text}</span>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {isEditing && draftSummary ? (
                            <div className="space-y-4">
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                {(
                                  [
                                    ['mainSymptoms', 'Main Symptoms'],
                                    ['symptomDuration', 'Duration of Symptoms'],
                                    ['previousMedicalHistory', 'Previous Medical History'],
                                    ['currentMedications', 'Current Medications'],
                                    ['allergies', 'Allergies'],
                                    ['otherRelevantInfo', 'Other Relevant Info'],
                                  ] as Array<[keyof IntakeSummaryData, string]>
                                ).map(([fieldKey, label]) => (
                                  <div key={fieldKey}>
                                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                                      {label}
                                    </label>
                                    <textarea
                                      rows={2}
                                      value={draftSummary[fieldKey]}
                                      onChange={(e) =>
                                        setDraftSummary((prev) =>
                                          prev ? { ...prev, [fieldKey]: e.target.value } : prev
                                        )
                                      }
                                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs focus:outline-none focus:border-blue-600"
                                    />
                                  </div>
                                ))}
                              </div>

                              <div>
                                <label className="block text-xs font-semibold text-slate-700 mb-1">
                                  Doctor Clinical Review Notes
                                </label>
                                <textarea
                                  rows={2}
                                  value={draftDoctorNotes}
                                  onChange={(e) => setDraftDoctorNotes(e.target.value)}
                                  placeholder="Enter clinical examination notes or follow-up instructions..."
                                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs focus:outline-none focus:border-blue-600"
                                />
                              </div>

                              <div>
                                <label className="block text-xs font-semibold text-slate-700 mb-1">
                                  Edit History Reason (Audit Log)
                                </label>
                                <input
                                  type="text"
                                  value={changeReason}
                                  onChange={(e) => setChangeReason(e.target.value)}
                                  placeholder="e.g. Clarified medication dosage and confirmed allergy history"
                                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs focus:outline-none focus:border-blue-600"
                                />
                              </div>

                              <div className="flex items-center justify-end gap-2.5">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingIntakeId(null);
                                    setDraftSummary(null);
                                  }}
                                  className="px-4 py-2 text-xs font-semibold text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50"
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  disabled={isSavingIntakeEdit}
                                  onClick={() => handleSaveIntakeCorrections(intake)}
                                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-50"
                                >
                                  <CheckCircle2 className="w-3.5 h-3.5" />
                                  {isSavingIntakeEdit ? 'Saving...' : 'Save Corrections & Mark Reviewed'}
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="space-y-3">
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                                {[
                                  ['Main Symptoms', activeSummary.mainSymptoms],
                                  ['Duration', activeSummary.symptomDuration],
                                  ['Previous Medical History', activeSummary.previousMedicalHistory],
                                  ['Current Medications', activeSummary.currentMedications],
                                  ['Allergies', activeSummary.allergies],
                                  ['Other Relevant Info', activeSummary.otherRelevantInfo],
                                ].map(([k, v]) => (
                                  <div key={k} className="bg-slate-50 border border-slate-200 rounded-lg p-3">
                                    <div className="font-semibold text-blue-900 mb-0.5">{k}</div>
                                    <div className="text-slate-700 leading-relaxed">{v}</div>
                                  </div>
                                ))}
                              </div>

                              {intake.doctorNotes && (
                                <div className="bg-blue-50/70 border border-blue-200 rounded-lg p-3 text-xs text-blue-950">
                                  <span className="font-semibold">Doctor Notes: </span>
                                  {intake.doctorNotes}
                                </div>
                              )}

                              {intake.editHistory && intake.editHistory.length > 0 && (
                                <div className="pt-2 border-t border-slate-200">
                                  <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800 mb-2">
                                    <History className="w-3.5 h-3.5 text-blue-700" />
                                    <span>Doctor Edit History ({intake.editHistory.length})</span>
                                  </div>
                                  <div className="space-y-1.5">
                                    {intake.editHistory.map((entry, idx) => (
                                      <div
                                        key={idx}
                                        className="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded-md px-3 py-2"
                                      >
                                        <span className="font-semibold text-slate-900">
                                          {entry.editedByName}
                                        </span>{' '}
                                        · <span className="font-mono">{formatFirestoreDate(entry.editedAt)}</span> —{' '}
                                        {entry.changeSummary}
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              )}

              {/* Uploaded Medical Reports & PDFs */}
              {detailTab === 'reports' && (
                <div className="space-y-4">
                  {patientReports.length === 0 ? (
                    <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-xs text-slate-500">
                      No medical reports uploaded by this patient yet.
                    </div>
                  ) : (
                    patientReports.map((report) => (
                      <div
                        key={report.id}
                        className="bg-white border border-slate-200 rounded-xl p-5 space-y-3"
                      >
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-200">
                          <div>
                            <h3 className="text-sm font-bold text-slate-900">{report.title}</h3>
                            <div className="text-xs text-slate-500 mt-0.5">
                              {report.reportType.replace(/_/g, ' ')} · {report.facilityName || 'Document'} ·{' '}
                              {report.reportDate || formatFirestoreDate(report.createdAt)}
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            {report.serverFileKey && (
                              <button
                                type="button"
                                onClick={() => handleOpenOriginalReport(report.serverFileKey)}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50"
                              >
                                <ExternalLink className="w-3.5 h-3.5" />
                                Original File
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() =>
                                setActivePdf(buildMedicalReportPdf(report, selectedPatient))
                              }
                              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-blue-700 rounded-lg hover:bg-blue-800"
                            >
                              <FileText className="w-3.5 h-3.5" />
                              View / Download PDF
                            </button>
                          </div>
                        </div>

                        {report.vitalsOrLabValues.length > 0 && (
                          <div className="overflow-x-auto">
                            <table className="w-full text-xs text-left">
                              <thead>
                                <tr className="border-b border-slate-200 text-slate-500">
                                  <th className="py-1.5 pr-3 font-medium">Parameter</th>
                                  <th className="py-1.5 pr-3 font-medium">Result</th>
                                  <th className="py-1.5 font-medium">Reference Range</th>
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
                            <span className="font-semibold text-slate-900">Findings: </span>
                            {report.structuredFindings.join(' · ')}
                          </div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              )}

              {/* Consultation History & Appointments */}
              {detailTab === 'consultations' && (
                <div className="space-y-4">
                  {patientAppointments.length === 0 ? (
                    <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-xs text-slate-500">
                      No consultation appointments recorded for this patient.
                    </div>
                  ) : (
                    patientAppointments.map((appt) => (
                      <div
                        key={appt.id}
                        className="bg-white border border-slate-200 rounded-xl p-5 space-y-3"
                      >
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                          <div>
                            <div className="text-sm font-bold text-slate-900">
                              {appt.visitType} · {appt.scheduledDate} ({appt.scheduledTime})
                            </div>
                            <div className="text-xs text-slate-500">
                              Reason: {appt.reason} · Status: {appt.status.toUpperCase()}
                            </div>
                          </div>
                        </div>

                        <div className="space-y-2">
                          <label className="block text-xs font-semibold text-slate-700">
                            Consultation Notes
                          </label>
                          <textarea
                            rows={2}
                            value={consultNotesMap[appt.id] ?? appt.consultationNotes ?? ''}
                            onChange={(e) =>
                              setConsultNotesMap((prev) => ({
                                ...prev,
                                [appt.id]: e.target.value,
                              }))
                            }
                            placeholder="Record consultation summary and follow-up plan..."
                            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs focus:outline-none focus:border-blue-600"
                          />
                          <div className="flex justify-end">
                            <button
                              type="button"
                              disabled={savingApptId === appt.id}
                              onClick={() => handleCompleteAppointment(appt)}
                              className="px-4 py-2 bg-blue-700 text-white text-xs font-semibold rounded-lg hover:bg-blue-800 disabled:opacity-50"
                            >
                              {savingApptId === appt.id
                                ? 'Saving...'
                                : 'Save Consultation Notes & Complete'}
                            </button>
                          </div>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}

              {/* Patient Demographics */}
              {detailTab === 'demographics' && (
                <div className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6">
                  {!editingDemographics ? (
                    <div className="space-y-4">
                      <div className="flex items-center justify-between">
                        <h3 className="text-base font-bold text-slate-900">Patient Details</h3>
                        <button
                          type="button"
                          onClick={() => startEditDemographics(selectedPatient)}
                          className="px-3.5 py-1.5 text-xs font-semibold text-blue-800 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100"
                        >
                          Edit Patient Details
                        </button>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                        <div>
                          <span className="text-slate-500 block">Full Name</span>
                          <span className="font-semibold text-slate-900">{selectedPatient.fullName}</span>
                        </div>
                        <div>
                          <span className="text-slate-500 block">Mobile Number</span>
                          <span className="font-semibold font-mono text-slate-900">
                            {selectedPatient.mobileNumber}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-500 block">Email ID</span>
                          <span className="font-semibold text-slate-900">{selectedPatient.email}</span>
                        </div>
                        <div>
                          <span className="text-slate-500 block">Date of Birth</span>
                          <span className="font-semibold font-mono text-slate-900">
                            {selectedPatient.dateOfBirth || 'Not specified'}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-500 block">Gender & Blood Group</span>
                          <span className="font-semibold text-slate-900">
                            {selectedPatient.gender} · {selectedPatient.bloodGroup || 'Unknown'}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-500 block">Emergency Contact</span>
                          <span className="font-semibold text-slate-900">
                            {selectedPatient.emergencyContact || 'Not specified'}
                          </span>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <form onSubmit={handleSaveDemographics} className="space-y-4">
                      <h3 className="text-base font-bold text-slate-900">Edit Patient Details</h3>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                        <div>
                          <label className="block text-xs font-semibold text-slate-700 mb-1">Full Name</label>
                          <input
                            type="text"
                            required
                            value={demoName}
                            onChange={(e) => setDemoName(e.target.value)}
                            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-semibold text-slate-700 mb-1">Mobile Number</label>
                          <input
                            type="text"
                            required
                            value={demoMobile}
                            onChange={(e) => setDemoMobile(e.target.value)}
                            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-semibold text-slate-700 mb-1">Date of Birth</label>
                          <input
                            type="date"
                            value={demoDob}
                            onChange={(e) => setDemoDob(e.target.value)}
                            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-semibold text-slate-700 mb-1">Gender</label>
                          <select
                            value={demoGender}
                            onChange={(e) => setDemoGender(e.target.value as GenderOption)}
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
                            value={demoBlood}
                            onChange={(e) => setDemoBlood(e.target.value)}
                            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-semibold text-slate-700 mb-1">Emergency Contact</label>
                          <input
                            type="text"
                            value={demoEmergency}
                            onChange={(e) => setDemoEmergency(e.target.value)}
                            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                          />
                        </div>
                      </div>
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setEditingDemographics(false)}
                          className="px-4 py-2 text-xs font-semibold text-slate-700 border border-slate-300 rounded-lg"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          disabled={isSavingDemographics}
                          className="px-4 py-2 bg-blue-700 text-white text-xs font-semibold rounded-lg hover:bg-blue-800"
                        >
                          {isSavingDemographics ? 'Saving...' : 'Save Changes'}
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              )}
            </>
          )}
        </main>
      </div>

      <PdfPreviewModal pdf={activePdf} onClose={() => setActivePdf(null)} />
    </div>
  );
}
