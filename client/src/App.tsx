/**
 * App.tsx — Componente raiz com roteamento.
 * Define as rotas:
 *   /          → Página inicial (selecionar modo)
 *   /broadcast → Modo apresentador
 *   /view/:code → Modo espectador
 */

import React, { Suspense } from 'react';
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import HomePage from './pages/HomePage';
import { SocketProvider } from './services/SocketContext';
import TitleBar from './components/UI/TitleBar';

// Páginas pesadas (WebRTC, áudio, estatísticas) carregam sob demanda: a Home abre com menos JS.
const BroadcastPage = React.lazy(() => import('./pages/BroadcastPage'));
const ViewerPage = React.lazy(() => import('./pages/ViewerPage'));

const App: React.FC = () => {
  return (
    <BrowserRouter>
      {/* SocketProvider garante uma única conexão WebSocket para toda a app */}
      <SocketProvider>
        {/* Barra de título customizada (só no app Electron com frameless window) */}
        <TitleBar />
        <Suspense fallback={null}>
          <Routes>
            <Route path="/"              element={<HomePage />} />
            <Route path="/broadcast"     element={<BroadcastPage />} />
            <Route path="/view/:code"    element={<ViewerPage />} />
          </Routes>
        </Suspense>
      </SocketProvider>
    </BrowserRouter>
  );
};

export default App;
