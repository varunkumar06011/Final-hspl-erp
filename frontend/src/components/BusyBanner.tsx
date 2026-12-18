import { useEffect, useState } from 'react';
import { Alert, Slide } from '@mui/material';
import { useTranslation } from 'react-i18next';
import { useNetworkStore } from '../stores/networkStore';

/** Shown while the server asked the app to wait (too many requests). Goes away by itself. */
export default function BusyBanner() {
  const { t } = useTranslation('misc');
  const busyUntil = useNetworkStore((s) => s.busyUntil);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    if (busyUntil <= Date.now()) return undefined;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [busyUntil]);

  const seconds = Math.max(0, Math.ceil((busyUntil - now) / 1000));
  const open = seconds > 0;
  return (
    <Slide direction="down" in={open} mountOnEnter unmountOnExit>
      <Alert
        severity="info"
        sx={{
          position: 'fixed',
          top: 'calc(16px + env(safe-area-inset-top))',
          left: '50%',
          transform: 'translateX(-50%)',
          zIndex: 2000,
          maxWidth: { xs: 'calc(100vw - 32px)', sm: 480 },
          boxShadow: 3,
        }}
      >
        {t('busy.message', { seconds })}
      </Alert>
    </Slide>
  );
}
