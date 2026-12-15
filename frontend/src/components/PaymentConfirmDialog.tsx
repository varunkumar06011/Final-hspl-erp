import { useEffect, useState } from 'react';
import {
  Alert, Box, Button, Chip, CircularProgress, DialogActions, DialogContent, DialogTitle, IconButton, List, ListItem,
  ListItemText, Stack, TextField, Typography,
} from '@mui/material';
import CheckIcon from '@mui/icons-material/Check';
import CloseIcon from '@mui/icons-material/Close';
import WhatsAppIcon from '@mui/icons-material/WhatsApp';
import SmsIcon from '@mui/icons-material/Sms';
import { useTranslation } from 'react-i18next';
import api, { extractErrorMessage } from '../config/api';
import { shareOnWhatsApp } from '../utils/whatsappShare';
import { confirmationText, dialNumber, smsText, type PaymentFacts } from '../utils/paymentMessage';
import ResponsiveDialog from './ResponsiveDialog';

interface Recipient { key: string; role: string; name: string; phone: string | null }

type Confirmation = PaymentFacts & { status: string; vendorPhone: string | null; recipients: Recipient[] };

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

/** Phones hand the picture to WhatsApp through the share screen; computers paste it into the chat. */
function canShareFromPhone(file: File): boolean {
  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
  return !!window.matchMedia?.('(pointer: coarse)').matches && !!nav.canShare?.({ files: [file] });
}

async function copyPicture(file: File): Promise<boolean> {
  if (file.type !== 'image/png') return false;
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': file })]);
    return true;
  } catch {
    return false;
  }
}

function download(file: File) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * Tells the vendor and the heads that a payment is done. Several ids (one voucher settling
 * several requests) are sent one after another from the same window.
 */
export default function PaymentConfirmDialog({
  paymentIds,
  onClose,
}: {
  paymentIds: string[];
  /** `sent` is set when at least one message was started. */
  onClose: (sent?: { status: string }) => void;
}) {
  const { t } = useTranslation('payments');
  const [current, setCurrent] = useState(paymentIds[0]);
  const [loaded, setLoaded] = useState<Record<string, { info: Confirmation; file: File | null }>>({});
  const [error, setError] = useState('');
  const [sent, setSent] = useState<Set<string>>(new Set());
  const [pasteHint, setPasteHint] = useState<'copied' | 'downloaded' | null>(null);
  const [extra, setExtra] = useState<Recipient[]>(loadExtra);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');

  const entry = loaded[current];
  const info = entry?.info;
  const file = entry?.file ?? null;
  const onPhone = !!file && canShareFromPhone(file);

  useEffect(() => {
    let gone = false;
    setError('');
    setPasteHint(null);
    (async () => {
      try {
        const { data } = await api.get<Confirmation>(`/payments/${current}/confirmation`);
        // The picture is fetched up front: share and clipboard only work right after a tap.
        let picture: File | null = null;
        try {
          const res = await api.get(`/payments/${current}/confirmation.png`, { responseType: 'blob' });
          picture = new File([res.data as Blob], `${data.paymentCode}-payment-done.png`, { type: 'image/png' });
        } catch {
          const res = await api.get(`/payments/${current}/confirmation.pdf`, { responseType: 'blob' });
          picture = new File([res.data as Blob], `${data.paymentCode}-payment-confirmation.pdf`, { type: 'application/pdf' });
        }
        if (!gone) setLoaded((prev) => ({ ...prev, [current]: { info: data, file: picture } }));
      } catch (err) {
        if (!gone) setError(extractErrorMessage(err));
      }
    })();
    return () => { gone = true; };
  }, [current]);

  const markSent = (key: string) => setSent((prev) => new Set(prev).add(`${current}|${key}`));
  const isSent = (key: string) => sent.has(`${current}|${key}`);

  async function sendToAll() {
    if (!info || !file) return;
    try {
      await navigator.share({ files: [file], text: confirmationText(info, false), title: info.paymentCode });
      markSent('all');
    } catch (err) {
      if ((err as { name?: string })?.name !== 'AbortError') setError(extractErrorMessage(err));
    }
  }

  async function sendOne(r: Recipient) {
    if (!info || !file) return;
    // Copy first: once WhatsApp opens, this window loses focus and may not write the clipboard.
    const copied = await copyPicture(file);
    if (!copied) download(file);
    setPasteHint(copied ? 'copied' : 'downloaded');
    shareOnWhatsApp(confirmationText(info, r.role !== 'VENDOR'), dialNumber(r.phone));
    markSent(r.key);
  }

  function sendSms() {
    if (!info) return;
    const number = dialNumber(info.vendorPhone);
    if (!number) return;
    window.location.href = `sms:+${number}?body=${encodeURIComponent(smsText(info))}`;
    markSent('sms');
  }

  function addPerson() {
    const digits = dialNumber(phone);
    if (!name.trim() || !digits || digits.length < 11) return;
    const next = [...extra.filter((p) => p.key !== `extra:${digits}`), { key: `extra:${digits}`, role: 'OTHER', name: name.trim(), phone: phone.trim() }];
    setExtra(next);
    saveExtra(next);
    setName('');
    setPhone('');
  }

  function removePerson(key: string) {
    const next = extra.filter((p) => p.key !== key);
    setExtra(next);
    saveExtra(next);
  }

  const close = () => onClose(sent.size && info ? { status: info.status } : undefined);
  const recipients = info ? [...info.recipients, ...(onPhone ? [] : extra)] : [];

  return (
    <ResponsiveDialog open onClose={close} maxWidth="xs" fullWidth>
      <DialogTitle>{t('confirmDialogTitle')}</DialogTitle>
      <DialogContent>
        {paymentIds.length > 1 && (
          <Stack direction="row" flexWrap="wrap" gap={1} sx={{ mb: 1.5 }}>
            {paymentIds.map((id, i) => (
              <Chip
                key={id}
                label={loaded[id] ? `${loaded[id].info.paymentCode} · ${loaded[id].info.vendorName}` : t('confirmPaymentN', { n: i + 1 })}
                color={id === current ? 'primary' : 'default'}
                onClick={() => setCurrent(id)}
              />
            ))}
          </Stack>
        )}
        {error && <Alert severity="error" sx={{ mb: 1 }} onClose={() => setError('')}>{error}</Alert>}
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{t(onPhone ? 'confirmDialogHintPhone' : 'confirmDialogHint')}</Typography>
        {!info ? (
          !error && <CircularProgress size={22} />
        ) : (
          <>
            {pasteHint && <Alert severity="info" sx={{ mb: 1 }}>{t(pasteHint === 'copied' ? 'confirmPasteHint' : 'confirmDownloadHint')}</Alert>}
            <List dense disablePadding>
              {recipients.map((r) => (
                <ListItem key={r.key} disableGutters sx={{ gap: 1 }}>
                  <ListItemText
                    primary={r.name}
                    secondary={`${t(`confirmRole${r.role}`, r.role)} · ${r.phone ?? t('confirmNoPhone')}`}
                  />
                  {!onPhone && (
                    <Button
                      size="small"
                      variant={isSent(r.key) ? 'outlined' : 'contained'}
                      color="success"
                      startIcon={isSent(r.key) ? <CheckIcon /> : <WhatsAppIcon />}
                      disabled={!r.phone || !file}
                      onClick={() => { void sendOne(r); }}
                    >
                      {isSent(r.key) ? t('confirmSent') : t('confirmSend')}
                    </Button>
                  )}
                  {!onPhone && r.role === 'OTHER' && (
                    <IconButton size="small" onClick={() => removePerson(r.key)} title={t('confirmRemove')}><CloseIcon fontSize="small" /></IconButton>
                  )}
                </ListItem>
              ))}
            </List>
            {onPhone ? (
              <Button
                fullWidth
                variant="contained"
                color="success"
                sx={{ mt: 1 }}
                startIcon={isSent('all') ? <CheckIcon /> : <WhatsAppIcon />}
                onClick={() => { void sendToAll(); }}
              >
                {t('confirmSendAll')}
              </Button>
            ) : (
              <Box component="form" sx={{ display: 'flex', gap: 1, mt: 1.5, flexWrap: 'wrap' }} onSubmit={(e) => { e.preventDefault(); addPerson(); }}>
                <TextField size="small" label={t('confirmPersonName')} value={name} onChange={(e) => setName(e.target.value)} sx={{ flex: 1, minWidth: 110 }} />
                <TextField size="small" label={t('confirmPersonPhone')} value={phone} onChange={(e) => setPhone(e.target.value)} inputProps={{ inputMode: 'tel' }} sx={{ flex: 1, minWidth: 110 }} />
                <Button type="submit" size="small" disabled={!name.trim() || (dialNumber(phone)?.length ?? 0) < 11}>{t('confirmAddPerson')}</Button>
              </Box>
            )}
            {info.vendorPhone && (
              <Button size="small" startIcon={<SmsIcon />} sx={{ mt: 1 }} onClick={sendSms}>{t('confirmSmsVendor')}</Button>
            )}
          </>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={close}>{t('confirmClose')}</Button>
      </DialogActions>
    </ResponsiveDialog>
  );
}
