import { useEffect, useState } from 'react';
import {
  Alert, Box, Button, Checkbox, Chip, CircularProgress, DialogActions, DialogContent, DialogTitle, IconButton, List,
  ListItem, ListItemButton, ListItemIcon, ListItemText, Stack, TextField, Typography,
} from '@mui/material';
import CheckIcon from '@mui/icons-material/Check';
import CloseIcon from '@mui/icons-material/Close';
import SendIcon from '@mui/icons-material/Send';
import WhatsAppIcon from '@mui/icons-material/WhatsApp';
import { useTranslation } from 'react-i18next';
import api, { extractErrorMessage } from '../config/api';
import { shareOnWhatsApp } from '../utils/whatsappShare';
import ResponsiveDialog from './ResponsiveDialog';

interface Recipient { key: string; role: string; name: string; phone: string | null; checked?: boolean; message?: string }

interface Confirmation {
  paymentCode: string;
  vendorName: string;
  status: string;
  autoSend: boolean;
  message: string;
  staffMessage: string;
  recipients: Recipient[];
}

interface SendResult { key: string; name: string; ok: boolean; error?: string }

const EXTRA_KEY = 'paymentShareExtra';

/** People added by hand, remembered on this device (storage can be blocked, e.g. iOS WebKit). */
function loadExtra(): Recipient[] {
  try {
    const list = JSON.parse(localStorage.getItem(EXTRA_KEY) ?? '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function saveExtra(list: Recipient[]) {
  try {
    localStorage.setItem(EXTRA_KEY, JSON.stringify(list));
  } catch {
    /* kept for this window only */
  }
}

/** Digits only, with the India code added to a bare 10-digit number. */
function dialNumber(raw: string | null | undefined): string | undefined {
  const digits = (raw ?? '').replace(/\D/g, '');
  if (!digits) return undefined;
  return digits.length === 10 ? `91${digits}` : digits;
}

/**
 * Tells the vendor and the right heads that a payment is done. The vendor is ticked already; tick
 * anyone else and press Send. Several ids (one voucher settling several requests) are sent one
 * after another from the same window.
 */
export default function PaymentConfirmDialog({
  paymentIds,
  onClose,
}: {
  paymentIds: string[];
  /** `sent` is set when at least one message was sent. */
  onClose: (sent?: { status: string }) => void;
}) {
  const { t } = useTranslation('payments');
  const [current, setCurrent] = useState(paymentIds[0]);
  const [loaded, setLoaded] = useState<Record<string, Confirmation>>({});
  const [picked, setPicked] = useState<Record<string, Set<string>>>({});
  const [error, setError] = useState('');
  const [done, setDone] = useState<Set<string>>(new Set());
  const [failed, setFailed] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const [extra, setExtra] = useState<Recipient[]>(loadExtra);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');

  const info = loaded[current];

  useEffect(() => {
    let gone = false;
    setError('');
    if (loaded[current]) return;
    (async () => {
      try {
        const { data } = await api.get<Confirmation>(`/payments/${current}/confirmation`);
        if (gone) return;
        setLoaded((prev) => ({ ...prev, [current]: data }));
        setPicked((prev) => ({ ...prev, [current]: new Set(data.recipients.filter((r) => r.checked && r.phone && r.role !== 'LEAD').map((r) => r.key)) }));
      } catch (err) {
        if (!gone) setError(extractErrorMessage(err));
      }
    })();
    return () => { gone = true; };
  }, [current]);

  const chosen = picked[current] ?? new Set<string>();
  const wasSent = (key: string) => done.has(`${current}|${key}`);
  const toggle = (key: string) => setPicked((prev) => {
    const next = new Set(prev[current] ?? []);
    if (next.has(key)) next.delete(key); else next.add(key);
    return { ...prev, [current]: next };
  });

  async function send() {
    if (!info) return;
    const keys = [...chosen].filter((k) => !k.startsWith('extra:') && !wasSent(k));
    const extras = extra.filter((p) => chosen.has(p.key) && !wasSent(p.key));
    setSending(true);
    setError('');
    try {
      const { data } = await api.post<{ results: SendResult[] }>(`/payments/${current}/confirmation/send`, {
        keys,
        extra: extras.map((p) => ({ name: p.name, phone: p.phone })),
      });
      const okKeys = data.results.filter((r) => r.ok).map((r) => r.key);
      setDone((prev) => new Set([...prev, ...okKeys.map((k) => `${current}|${k}`)]));
      setFailed(Object.fromEntries(data.results.filter((r) => !r.ok).map((r) => [`${current}|${r.key}`, r.error ?? t('confirmFailed')])));
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setSending(false);
    }
  }

  // Fallback while automatic sending is not switched on: open that person's chat with the text ready.
  function openChat(r: Recipient) {
    if (!info) return;
    shareOnWhatsApp(r.message ?? info.staffMessage, dialNumber(r.phone));
    setDone((prev) => new Set(prev).add(`${current}|${r.key}`));
  }

  function addPerson() {
    const digits = dialNumber(phone);
    if (!name.trim() || !digits || digits.length < 11) return;
    const key = `extra:${digits}`;
    const next = [...extra.filter((p) => p.key !== key), { key, role: 'OTHER', name: name.trim(), phone: phone.trim() }];
    setExtra(next);
    saveExtra(next);
    setPicked((prev) => ({ ...prev, [current]: new Set([...(prev[current] ?? []), key]) }));
    setName('');
    setPhone('');
  }

  function removePerson(key: string) {
    const next = extra.filter((p) => p.key !== key);
    setExtra(next);
    saveExtra(next);
  }

  const close = () => onClose(done.size && info ? { status: info.status } : undefined);
  const recipients: Recipient[] = info ? [...info.recipients, ...extra.map((p) => ({ ...p, message: info.staffMessage }))] : [];
  const waiting = [...chosen].filter((k) => !wasSent(k)).length;

  return (
    <ResponsiveDialog open onClose={close} maxWidth="xs" fullWidth>
      <DialogTitle>{t('confirmDialogTitle')}</DialogTitle>
      <DialogContent>
        {paymentIds.length > 1 && (
          <Stack direction="row" flexWrap="wrap" gap={1} sx={{ mb: 1.5 }}>
            {paymentIds.map((id, i) => (
              <Chip
                key={id}
                label={loaded[id] ? `${loaded[id].paymentCode} · ${loaded[id].vendorName}` : t('confirmPaymentN', { n: i + 1 })}
                color={id === current ? 'primary' : 'default'}
                onClick={() => setCurrent(id)}
              />
            ))}
          </Stack>
        )}
        {error && <Alert severity="error" sx={{ mb: 1 }} onClose={() => setError('')}>{error}</Alert>}
        {!info ? (
          !error && <CircularProgress size={22} />
        ) : (
          <>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{t(info.autoSend ? 'confirmHintAuto' : 'confirmHintManual')}</Typography>
            <Box sx={{ whiteSpace: 'pre-line', fontSize: 13, p: 1.25, mb: 1, borderRadius: 1, bgcolor: 'action.hover' }}>{info.message}</Box>
            <List dense disablePadding>
              {recipients.map((r) => {
                const sentNow = wasSent(r.key);
                const problem = failed[`${current}|${r.key}`];
                return (
                  <ListItem
                    key={r.key}
                    disableGutters
                    disablePadding
                    secondaryAction={
                      !info.autoSend ? (
                        <Button size="small" color="success" variant={sentNow ? 'outlined' : 'contained'} disabled={!r.phone}
                          startIcon={sentNow ? <CheckIcon /> : <WhatsAppIcon />} onClick={() => openChat(r)}>
                          {sentNow ? t('confirmSent') : t('confirmSend')}
                        </Button>
                      ) : r.role === 'OTHER' ? (
                        <IconButton size="small" onClick={() => removePerson(r.key)} title={t('confirmRemove')}><CloseIcon fontSize="small" /></IconButton>
                      ) : r.role === 'LEAD' ? (
                        <Chip size="small" color="success" variant="outlined" label={t('confirmAutoSent')} />
                      ) : sentNow ? (
                        <Chip size="small" color="success" icon={<CheckIcon />} label={t('confirmSent')} />
                      ) : undefined
                    }
                  >
                    <ListItemButton dense disabled={!r.phone || sentNow || !info.autoSend || r.role === 'LEAD'} onClick={() => toggle(r.key)}>
                      {info.autoSend && (
                        <ListItemIcon sx={{ minWidth: 36 }}>
                          <Checkbox edge="start" size="small" checked={chosen.has(r.key) || sentNow || r.role === 'LEAD'} disabled={!r.phone || sentNow || r.role === 'LEAD'} tabIndex={-1} disableRipple />
                        </ListItemIcon>
                      )}
                      <ListItemText
                        primary={r.name}
                        secondary={problem ?? `${t(`confirmRole${r.role}`, r.role)} · ${r.phone ?? t('confirmNoPhone')}`}
                        secondaryTypographyProps={{ color: problem ? 'error' : undefined }}
                      />
                    </ListItemButton>
                  </ListItem>
                );
              })}
            </List>
            <Box component="form" sx={{ display: 'flex', gap: 1, mt: 1.5, flexWrap: 'wrap' }} onSubmit={(e) => { e.preventDefault(); addPerson(); }}>
              <TextField size="small" label={t('confirmPersonName')} value={name} onChange={(e) => setName(e.target.value)} sx={{ flex: 1, minWidth: 110 }} />
              <TextField size="small" label={t('confirmPersonPhone')} value={phone} onChange={(e) => setPhone(e.target.value)} inputProps={{ inputMode: 'tel' }} sx={{ flex: 1, minWidth: 110 }} />
              <Button type="submit" size="small" disabled={!name.trim() || (dialNumber(phone)?.length ?? 0) < 11}>{t('confirmAddPerson')}</Button>
            </Box>
          </>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={close}>{t('confirmClose')}</Button>
        {info?.autoSend && (
          <Button
            variant="contained"
            color="success"
            startIcon={sending ? <CircularProgress size={16} color="inherit" /> : <SendIcon />}
            disabled={sending || waiting === 0}
            onClick={() => { void send(); }}
          >
            {t('confirmSendSelected', { count: waiting })}
          </Button>
        )}
      </DialogActions>
    </ResponsiveDialog>
  );
}
