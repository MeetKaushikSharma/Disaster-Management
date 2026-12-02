import { useState } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import { useAuthStore } from './store/authStore';
import Layout from './components/Layout';
import LoginPage from './pages/LoginPage';
import DashboardPage from './pages/DashboardPage';
import EventsPage from './pages/EventsPage';
import NewEventPage from './pages/NewEventPage';
import GuidesPage from './pages/GuidesPage';
import LogsPage from './pages/LogsPage';
import AiAnomalyHubPage from './pages/AiAnomalyHubPage';
import SituationalAwarenessPage from './pages/SituationalAwarenessPage';
import HeatMapPage from './pages/HeatMapPage';

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated());

  if (!isAuthenticated) return <Navigate to="/login" replace />;

  return <>{children}</>;
}

export default function App() {
  const [introFinished, setIntroFinished] = useState(() => {
    try {
      return sessionStorage.getItem('raksasetu_intro_seen') === '1';
    } catch {
      return false;
    }
  });

  const completeIntro = () => {
    try {
      sessionStorage.setItem('raksasetu_intro_seen', '1');
    } catch {
      // ignore storage errors
    }
    setIntroFinished(true);
  };

  /*
   * Show the intro video first on initial session load, with a Skip button
   * and error fallback so operators are never blocked.
   */
  if (!introFinished) {
    return (
      <div
        style={{
          position: 'fixed',
          inset: 0,
          width: '100vw',
          height: '100vh',
          background: '#000',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden',
          zIndex: 999999,
        }}
      >
        <video
          autoPlay
          muted
          playsInline
          onEnded={completeIntro}
          onError={completeIntro}
          style={{
            width: '100%',
            height: '100%',
            objectFit: 'cover',
          }}
        >
          <source src="/intro-video.mp4" type="video/mp4" />
        </video>
        <button
          type="button"
          onClick={completeIntro}
          style={{
            position: 'fixed',
            bottom: 24,
            right: 24,
            padding: '10px 18px',
            borderRadius: 999,
            border: '1px solid rgba(255,255,255,0.35)',
            background: 'rgba(15,23,42,0.75)',
            color: '#fff',
            fontWeight: 600,
            fontSize: 13,
            cursor: 'pointer',
            backdropFilter: 'blur(8px)',
          }}
        >
          Skip Intro →
        </button>
      </div>
    );
  }

  /*
   * Existing application routing.
   * Nothing else has been changed.
   */
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />

      <Route
        path="/"
        element={
          <ProtectedRoute>
            <Layout />
          </ProtectedRoute>
        }
      >
        <Route
          index
          element={<Navigate to="/dashboard" replace />}
        />

        <Route
          path="dashboard"
          element={<DashboardPage />}
        />

        <Route
          path="ai-hub"
          element={<AiAnomalyHubPage />}
        />

        <Route
          path="heatmap"
          element={<HeatMapPage />}
        />

        <Route
          path="situational-awareness"
          element={<SituationalAwarenessPage />}
        />

        <Route
          path="events"
          element={<EventsPage />}
        />

        <Route
          path="events/new"
          element={<NewEventPage />}
        />

        <Route
          path="guides"
          element={<GuidesPage />}
        />

        <Route
          path="logs"
          element={<LogsPage />}
        />
      </Route>

      <Route
        path="*"
        element={<Navigate to="/dashboard" replace />}
      />
    </Routes>
  );
}