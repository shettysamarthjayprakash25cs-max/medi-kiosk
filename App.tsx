import { useEffect, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  onSnapshot,
  query,
  where,
} from 'firebase/firestore';
import { Loader2 } from 'lucide-react';
import { AuthPortal } from './components/AuthPortal';
import { DoctorDashboard } from './components/DoctorDashboard';
import { ErrorBoundary } from './components/ErrorBoundary';
import { HomePage } from './components/HomePage';
import { PatientDashboard } from './components/PatientDashboard';
import {
  auth,
  BOOTSTRAPPED_ADMIN_EMAIL,
  db,
  handleFirestoreError,
  OperationType,
  testFirestoreConnection,
} from './lib/firebase';
import type {
  AppointmentRecord,
  DoctorPrivate,
  DoctorPublic,
  IntakeRecord,
  MedicalReportRecord,
  PatientProfile,
} from './types/medikiosk';

type AppView = 'home' | 'auth' | 'patient_dashboard' | 'doctor_dashboard';

function MediKioskApp() {
  const [authReady, setAuthReady] = useState(false);
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [view, setView] = useState<AppView>('home');
  const [authInitialRole, setAuthInitialRole] = useState<'patient' | 'doctor'>('patient');

  const [patientProfile, setPatientProfile] = useState<PatientProfile | null>(null);
  const [doctorProfile, setDoctorProfile] = useState<DoctorPrivate | null>(null);
  const [verifiedDoctors, setVerifiedDoctors] = useState<DoctorPublic[]>([]);
  const [allDoctorsAdmin, setAllDoctorsAdmin] = useState<DoctorPrivate[]>([]);
  const [isLoadingProfile, setIsLoadingProfile] = useState(false);

  // Patient-scoped collections
  const [myIntakes, setMyIntakes] = useState<IntakeRecord[]>([]);
  const [myReports, setMyReports] = useState<MedicalReportRecord[]>([]);
  const [myAppointments, setMyAppointments] = useState<AppointmentRecord[]>([]);

  // Doctor-scoped collections (authorized patients)
  const [docPatients, setDocPatients] = useState<PatientProfile[]>([]);
  const [docIntakes, setDocIntakes] = useState<IntakeRecord[]>([]);
  const [docReports, setDocReports] = useState<MedicalReportRecord[]>([]);
  const [docAppointments, setDocAppointments] = useState<AppointmentRecord[]>([]);

  useEffect(() => {
    testFirestoreConnection();
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setAuthUser(user);
      setAuthReady(true);
      if (!user) {
        setPatientProfile(null);
        setDoctorProfile(null);
        setMyIntakes([]);
        setMyReports([]);
        setMyAppointments([]);
        setDocPatients([]);
        setDocIntakes([]);
        setDocReports([]);
        setDocAppointments([]);
        setAllDoctorsAdmin([]);
      }
    });
    return () => unsubscribe();
  }, []);

  // Load user's Patient / Doctor profiles & verified doctor directory once authenticated
  useEffect(() => {
    if (!authReady || !authUser) return;

    let cancelled = false;
    setIsLoadingProfile(true);

    const loadProfiles = async () => {
      try {
        const pSnap = await getDoc(doc(db, 'patients', authUser.uid));
        if (!cancelled) {
          setPatientProfile(pSnap.exists() ? (pSnap.data() as PatientProfile) : null);
        }
      } catch (error) {
        handleFirestoreError(error, OperationType.GET, `patients/${authUser.uid}`);
      }

      try {
        const dSnap = await getDoc(doc(db, 'doctors', authUser.uid));
        if (!cancelled) {
          setDoctorProfile(dSnap.exists() ? (dSnap.data() as DoctorPrivate) : null);
        }
      } catch (error) {
        handleFirestoreError(error, OperationType.GET, `doctors/${authUser.uid}`);
      }

      if (!cancelled) {
        setIsLoadingProfile(false);
      }
    };

    loadProfiles();

    const unsubVerifiedDocs = onSnapshot(
      query(collection(db, 'doctors_public'), where('verificationStatus', '==', 'verified')),
      (snap) => {
        setVerifiedDoctors(snap.docs.map((d) => d.data() as DoctorPublic));
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'doctors_public')
    );

    const unsubOwnDoc = onSnapshot(
      doc(db, 'doctors', authUser.uid),
      (snap) => {
        setDoctorProfile(snap.exists() ? (snap.data() as DoctorPrivate) : null);
      },
      (error) => handleFirestoreError(error, OperationType.GET, `doctors/${authUser.uid}`)
    );

    let unsubAdminDocs = () => {};
    if (
      authUser.emailVerified &&
      authUser.email?.toLowerCase() === BOOTSTRAPPED_ADMIN_EMAIL.toLowerCase()
    ) {
      unsubAdminDocs = onSnapshot(
        collection(db, 'doctors'),
        (snap) => {
          setAllDoctorsAdmin(snap.docs.map((d) => d.data() as DoctorPrivate));
        },
        (error) => handleFirestoreError(error, OperationType.LIST, 'doctors')
      );
    }

    return () => {
      cancelled = true;
      unsubVerifiedDocs();
      unsubOwnDoc();
      unsubAdminDocs();
    };
  }, [authReady, authUser]);

  // Subscribe to patient's own intakes, reports, appointments
  useEffect(() => {
    if (!authReady || !authUser || !patientProfile) return;

    const unsubIntakes = onSnapshot(
      query(collection(db, 'intakes'), where('patientId', '==', authUser.uid)),
      (snap) => setMyIntakes(snap.docs.map((d) => d.data() as IntakeRecord)),
      (error) => handleFirestoreError(error, OperationType.LIST, 'intakes')
    );

    const unsubReports = onSnapshot(
      query(collection(db, 'reports'), where('patientId', '==', authUser.uid)),
      (snap) => setMyReports(snap.docs.map((d) => d.data() as MedicalReportRecord)),
      (error) => handleFirestoreError(error, OperationType.LIST, 'reports')
    );

    const unsubAppts = onSnapshot(
      query(collection(db, 'appointments'), where('patientId', '==', authUser.uid)),
      (snap) => setMyAppointments(snap.docs.map((d) => d.data() as AppointmentRecord)),
      (error) => handleFirestoreError(error, OperationType.LIST, 'appointments')
    );

    return () => {
      unsubIntakes();
      unsubReports();
      unsubAppts();
    };
  }, [authReady, authUser, patientProfile]);

  // Subscribe to verified doctor's authorized patients & records
  useEffect(() => {
    if (!authReady || !authUser || doctorProfile?.verificationStatus !== 'verified') {
      return;
    }

    const unsubPatients = onSnapshot(
      query(collection(db, 'patients'), where('authorizedDoctorIds', 'array-contains', authUser.uid)),
      (snap) => setDocPatients(snap.docs.map((d) => d.data() as PatientProfile)),
      (error) => handleFirestoreError(error, OperationType.LIST, 'patients')
    );

    const unsubIntakes = onSnapshot(
      query(collection(db, 'intakes'), where('authorizedDoctorIds', 'array-contains', authUser.uid)),
      (snap) => setDocIntakes(snap.docs.map((d) => d.data() as IntakeRecord)),
      (error) => handleFirestoreError(error, OperationType.LIST, 'intakes')
    );

    const unsubReports = onSnapshot(
      query(collection(db, 'reports'), where('authorizedDoctorIds', 'array-contains', authUser.uid)),
      (snap) => setDocReports(snap.docs.map((d) => d.data() as MedicalReportRecord)),
      (error) => handleFirestoreError(error, OperationType.LIST, 'reports')
    );

    const unsubAppts = onSnapshot(
      query(collection(db, 'appointments'), where('authorizedDoctorIds', 'array-contains', authUser.uid)),
      (snap) => setDocAppointments(snap.docs.map((d) => d.data() as AppointmentRecord)),
      (error) => handleFirestoreError(error, OperationType.LIST, 'appointments')
    );

    return () => {
      unsubPatients();
      unsubIntakes();
      unsubReports();
      unsubAppts();
    };
  }, [authReady, authUser, doctorProfile?.verificationStatus]);

  const handleSelectRoleFromHome = (role: 'patient' | 'doctor') => {
    setAuthInitialRole(role);
    if (authUser && role === 'patient' && patientProfile) {
      setView('patient_dashboard');
      return;
    }
    if (
      authUser &&
      role === 'doctor' &&
      doctorProfile?.verificationStatus === 'verified'
    ) {
      setView('doctor_dashboard');
      return;
    }
    setView('auth');
  };

  if (!authReady || (authUser && isLoadingProfile && view !== 'home')) {
    return (
      <div className="min-h-screen bg-slate-50 flex flex-col items-center justify-center p-6">
        <Loader2 className="w-8 h-8 text-blue-700 animate-spin mb-3" />
        <p className="text-sm font-medium text-slate-600">Loading Medi-Kiosk...</p>
      </div>
    );
  }

  if (view === 'patient_dashboard' && patientProfile) {
    return (
      <PatientDashboard
        patient={patientProfile}
        intakes={myIntakes}
        reports={myReports}
        appointments={myAppointments}
        verifiedDoctors={verifiedDoctors}
        onProfileUpdated={(updated) => setPatientProfile(updated)}
        onIntakeAdded={(intake) =>
          setMyIntakes((prev) => (prev.some((i) => i.id === intake.id) ? prev : [intake, ...prev]))
        }
        onReportAdded={(report) =>
          setMyReports((prev) => (prev.some((r) => r.id === report.id) ? prev : [report, ...prev]))
        }
        onAppointmentAdded={(appt) =>
          setMyAppointments((prev) => (prev.some((a) => a.id === appt.id) ? prev : [appt, ...prev]))
        }
        onAppointmentUpdated={(apptId, patch) =>
          setMyAppointments((prev) =>
            prev.map((a) => (a.id === apptId ? { ...a, ...patch } : a))
          )
        }
        onBackHome={() => setView('home')}
        canSwitchToDoctor={doctorProfile?.verificationStatus === 'verified'}
        onSwitchToDoctor={() => setView('doctor_dashboard')}
      />
    );
  }

  if (view === 'doctor_dashboard' && doctorProfile?.verificationStatus === 'verified') {
    return (
      <DoctorDashboard
        doctor={doctorProfile}
        patients={docPatients}
        intakes={docIntakes}
        reports={docReports}
        appointments={docAppointments}
        onBackHome={() => setView('home')}
        canSwitchToPatient={Boolean(patientProfile)}
        onSwitchToPatient={() => setView('patient_dashboard')}
      />
    );
  }

  if (view === 'auth') {
    return (
      <AuthPortal
        initialMode={authInitialRole}
        authUser={authUser}
        existingPatient={patientProfile}
        existingDoctor={doctorProfile}
        allDoctorsForAdmin={allDoctorsAdmin}
        onBackHome={() => setView('home')}
        onPatientRegistered={(profile) => {
          setPatientProfile(profile);
          setView('patient_dashboard');
        }}
        onDoctorRegistered={(docProf) => {
          setDoctorProfile(docProf);
        }}
        onOpenDoctorDashboard={() => setView('doctor_dashboard')}
        onOpenPatientDashboard={() => setView('patient_dashboard')}
      />
    );
  }

  const currentRoleLabel =
    doctorProfile?.verificationStatus === 'verified'
      ? 'Doctor Portal'
      : patientProfile
      ? 'Patient Portal'
      : 'Portal';

  return (
    <HomePage
      onSelectRole={handleSelectRoleFromHome}
      isAuthenticated={Boolean(authUser && (patientProfile || doctorProfile?.verificationStatus === 'verified'))}
      currentRoleLabel={currentRoleLabel}
      onContinueToPortal={() => {
        if (doctorProfile?.verificationStatus === 'verified') {
          setView('doctor_dashboard');
        } else if (patientProfile) {
          setView('patient_dashboard');
        } else {
          setView('auth');
        }
      }}
    />
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <MediKioskApp />
    </ErrorBoundary>
  );
}
