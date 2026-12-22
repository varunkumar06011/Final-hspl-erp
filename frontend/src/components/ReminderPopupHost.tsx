import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, Typography } from '@mui/material';
import { NotificationsActive as BellIcon } from '@mui/icons-material';
import { keyframes } from '@mui/system';
import { useTranslation } from 'react-i18next';
import { SocketEvents, type ReminderPayload } from '@hospital-erp/shared';
import api from '../config/api';
import { useAuthStore } from '../stores/authStore';
import { getSocket } from '../hooks/usePresence';
import { armReminderSound, isReminderSoundOn, ringUntilStopped, soundReady } from '../utils/reminderSound';

const shake = keyframes`0%,100%{transform:rotate(0)}20%{transform:rotate(-18deg)}40%{transform:rotate(16deg)}60%{transform:rotate(-12deg)}80%{transform:rotate(8deg)}`;

function pendingFor(since: string | null, t: (k: string, o?: Record<string, unknown>) => string): string | null {
  if (!since) return null;
  const mins = Math.max(0, Math.floor((Date.now() - Date.parse(since)) / 60000));
  if (mins < 60) return t('pendingMinutes', { n: Math.max(1, mins) });
  if (mins < 48 * 60) return t('pendingHours', { n: Math.floor(mins / 60) });
  return t('pendingDays', { n: Math.floor(mins / 1440) });
}

/**
 * Mounted once in the app shell. Shows a prominent card with a ringing sound when someone
 * sends this user a reminder (live over the socket), and again on sign-in for reminders that
 * arrived while the app was closed. Acknowledge / Dismiss / View request all answer it on the server.
 */
export default function ReminderPopupHost() {
  const { t } = useTranslation('reminders');
  const { t: tu } = useTranslation('mywork');
  const navigate = useNavigate();
  const userId = useAuthStore((s) => s.user?.id);
  const [queue, setQueue] = useState<ReminderPayload[]>([]);
  const [soundBlocked, setSoundBlocked] = useState(false);
  const seen = useRef(new Set<string>());

  const add = useCallback((items: ReminderPayload[]) => {
    const fresh = items.filter((i) => !seen.current.has(i.id));
    if (fresh.length === 0) return;
    fresh.forEach((i) => seen.current.add(i.id));
    setQueue((q) => [...q, ...fresh]);
  }, []);

  useEffect(() => armReminderSound(), []);

  // Reminders that arrived while the app was closed or the user was signed out.
  const inbox = useQuery<{ data: ReminderPayload[] }>({
    queryKey: ['/reminders/inbox'],
    queryFn: async () => (await api.get('/reminders/inbox')).data,
    enabled: !!userId,
    staleTime: 0,
    refetchOnWindowFocus: 'always',
  });
  useEffect(() => {
    if (inbox.data?.data) add([...inbox.data.data].reverse());
  }, [inbox.data, add]);

  // Live reminders.
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    let off: (() => void) | undefined;
    void getSocket().then((s) => {
      if (cancelled || !s) return;
      const on = (p: ReminderPayload) => add([p]);
      s.on(SocketEvents.REMINDER_RECEIVED, on);
      off = () => s.off(SocketEvents.REMINDER_RECEIVED, on);
    });
    return () => {
      cancelled = true;
      off?.();
    };
  }, [userId, add]);

  const current = queue[0];

  // Ring while a reminder is on screen; the card itself is the fallback when sound is blocked.
  useEffect(() => {
    if (!current) return;
    setSoundBlocked(false);
    const stop = ringUntilStopped();
    // Until the page has been touched the browser keeps audio locked: say so on the card.
    const check = setTimeout(() => setSoundBlocked(isReminderSoundOn() && !soundReady()), 400);
    return () => {
      stop();
      clearTimeout(check);
    };
  }, [current?.id]);

  // Show a system notification too when the tab is hidden and permission was granted.
  useEffect(() => {
    if (!current || !document.hidden || !('Notification' in window) || Notification.permission !== 'granted') return;
    try {
      new Notification(t('title', { sender: current.senderName }), { body: `${tu(`universal.modules.${current.module}`)} ${current.number}`, tag: current.id });
    } catch {
      /* some browsers only allow notifications from a service worker */
    }
  }, [current?.id]);

  if (!current) return null;

  const next = () => setQueue((q) => q.slice(1));
  const answer = (how: 'acknowledge' | 'dismiss') => {
    void api.post(`/reminders/${current.id}/${how}`).catch(() => undefined);
    next();
  };
  const view = () => {
    void api.post(`/reminders/${current.id}/acknowledge`).catch(() => undefined);
    next();
    navigate(current.path);
  };
  const waiting = pendingFor(current.pendingSince, t);

  return (
    <Dialog open maxWidth="xs" fullWidth onClose={() => answer('dismiss')} PaperProps={{ sx: { border: 3, borderColor: 'warning.main' } }}>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
        <BellIcon color="warning" sx={{ fontSize: 36, animation: `${shake} 1s ease-in-out infinite`, transformOrigin: 'top center' }} />
        {t('title', { sender: current.senderName })}
      </DialogTitle>
      <DialogContent>
        <Stack spacing={0.75}>
          <Typography><b>{tu(`universal.modules.${current.module}`)}</b> · {current.number}</Typography>
          <Typography>{t('action')}: <b>{tu(`universal.actions.${current.action}`)}</b></Typography>
          {waiting && <Typography color="text.secondary">{t('pendingFor', { time: waiting })}</Typography>}
          {queue.length > 1 && <Typography variant="caption" color="text.secondary">{t('more', { n: queue.length - 1 })}</Typography>}
          {soundBlocked && <Alert severity="info" sx={{ mt: 1 }}>{t('soundBlocked')}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ flexWrap: 'wrap', gap: 0.5, px: 3, pb: 2 }}>
        <Box sx={{ flex: 1 }} />
        <Button onClick={() => answer('dismiss')}>{t('dismiss')}</Button>
        <Button onClick={() => answer('acknowledge')}>{t('acknowledge')}</Button>
        <Button variant="contained" color="warning" onClick={view}>{t('view')}</Button>
      </DialogActions>
    </Dialog>
  );
}
