import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@/assets/app.css';
import { Gate } from '@/ui/Gate';
import { ToastProvider } from '@/ui/kit';
import { Panel } from './Panel';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ToastProvider>
      <Gate compact>
        <Panel />
      </Gate>
    </ToastProvider>
  </StrictMode>,
);
