import { useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  Collapse,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  Stack,
  Switch,
  TextField,
  Typography,
} from '@mui/material';
import { Add as AddIcon } from '@mui/icons-material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { INVESTOR_SESSION_MINUTES, INVESTOR_SIGN_INS_PER_DAY, UserRole } from '@hospital-erp/shared';
import api, { extractErrorMessage } from '../config/api';
import { dateLocale } from '../i18n';
import { useAuthStore } from '../stores/authStore';
import { formatPhone } from '../utils/phone';
import ResponsiveDialog from './ResponsiveDialog';
import { useToast } from './ToastProvider';

interface Investor {
  id: string;
  name: string;
  phone: string;
  isActive: boolean;
  usedToday: number;
  allowedToday: number;
  signIns: { id: string; at: string; device: string | null; active: boolean }[];
}

const QUERY_KEY = ['/module-access/investors'];

/** "Chrome · Android" from a User-Agent; null when it names nothing known. */
function deviceName(ua: string | null): string | null {
  if (!ua) return null;
  const system = /iPhone|iPad/.exec(ua)?.[0] ?? (/Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : null);
  const browser = /Edg/.test(ua) ? 'Edge' : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Safari/.test(ua) ? 'Safari' : null;
  return [browser, system].filter(Boolean).join(' · ') || null;
}

const when = (iso: string) => new Date(iso).toLocaleString(dateLocale(), { dateStyle: 'medium', timeStyle: 'short' });

/** Super admins: the investor logins, how often each signed in today, and one more sign-in when needed. */
export default function InvestorLoginsPanel({ onModules }: { onModules: (userId: string) => void }) {
  const { t } = useTranslation('access');
  const toast = useToast();
  const queryClient = useQueryClient();
  const projectId = useAuthStore((s) => s.user?.projectId);
  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');

  const { data, isLoading, error } = useQuery<{ data: Investor[] }>({
    queryKey: QUERY_KEY,
    queryFn: async () => (await api.get('/module-access/investors')).data,
    refetchInterval: 60_000,
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    void queryClient.invalidateQueries({ queryKey: ['/module-access/users'] });
  };

  const extra = useMutation({
    mutationFn: async (i: Investor) => api.post(`/module-access/investors/${i.id}/extra-sign-in`),
    onSuccess: (_res, i) => toast.success(t('invExtraDone', { name: i.name })),
    onError: (err) => toast.error(extractErrorMessage(err)),
    onSettled: refresh,
  });
  const setActive = useMutation({
    mutationFn: async (v: { id: string; isActive: boolean }) => api.patch(`/auth/users/${v.id}`, { isActive: v.isActive }),
    onError: (err) => toast.error(extractErrorMessage(err)),
    onSettled: refresh,
  });
  const create = useMutation({
    mutationFn: async (v: { name: string; phone: string }) =>
      api.post('/auth/users', { ...v, role: UserRole.INVESTOR, projectId }),
    onSuccess: (_res, v) => {
      toast.success(t('invAdded', { name: v.name }));
      setAdding(false);
      setName('');
      setPhone('');
    },
    onSettled: refresh,
  });

  const investors = data?.data ?? [];
  const validPhone = phone.replace(/\D/g, '').length >= 10;

  return (
    <Stack spacing={2}>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center', justifyContent: 'space-between' }}>
        <Box sx={{ flex: 1, minWidth: 240 }}>
          <Typography variant="h6">{t('invTitle')}</Typography>
          <Typography variant="body2" color="text.secondary">
            {t('invIntro', { count: INVESTOR_SIGN_INS_PER_DAY, minutes: INVESTOR_SESSION_MINUTES })}
          </Typography>
        </Box>
        <Button variant="contained" startIcon={<AddIcon />} onClick={() => { create.reset(); setAdding(true); }}>{t('invAdd')}</Button>
      </Box>

      {error && <Alert severity="error">{extractErrorMessage(error)}</Alert>}
      {isLoading && <Box sx={{ textAlign: 'center', py: 4 }}><CircularProgress /></Box>}
      {!isLoading && !error && investors.length === 0 && <Typography color="text.secondary">{t('invNone')}</Typography>}

      {investors.map((i) => {
        const last = i.signIns[0];
        return (
          <Card key={i.id}>
            <CardContent>
              <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 2, alignItems: 'center' }}>
                <Box sx={{ flex: 1, minWidth: 180 }}>
                  <Typography fontWeight={600}>{i.name}</Typography>
                  <Typography variant="body2" color="text.secondary">{i.phone}</Typography>
                </Box>
                <Box sx={{ minWidth: 170 }}>
                  <Typography variant="caption" color="text.secondary">{t('invToday')}</Typography>
                  <Typography variant="body2" color={i.usedToday >= i.allowedToday ? 'error' : undefined}>
                    {t('invUsed', { used: i.usedToday, allowed: i.allowedToday })}
                  </Typography>
                </Box>
                <Box sx={{ minWidth: 170 }}>
                  <Typography variant="caption" color="text.secondary">{t('invLast')}</Typography>
                  <Typography variant="body2">{last ? when(last.at) : t('invNever')}</Typography>
                </Box>
                {last?.active && i.isActive && <Chip size="small" color="success" label={t('invActive')} />}
              </Box>
              <Stack direction="row" flexWrap="wrap" useFlexGap spacing={1} alignItems="center" sx={{ mt: 1.5 }}>
                <Button size="small" variant="outlined" disabled={extra.isPending || !i.isActive} onClick={() => extra.mutate(i)}>{t('invExtra')}</Button>
                <Button size="small" variant="outlined" onClick={() => onModules(i.id)}>{t('invModules')}</Button>
                <Button size="small" disabled={!last} aria-expanded={openId === i.id} onClick={() => setOpenId(openId === i.id ? null : i.id)}>{t('invHistory')}</Button>
                <FormControlLabel
                  sx={{ ml: 0.5 }}
                  control={<Switch size="small" checked={i.isActive} disabled={setActive.isPending} onChange={(e) => setActive.mutate({ id: i.id, isActive: e.target.checked })} />}
                  label={<Typography variant="body2">{t('invLoginOn')}</Typography>}
                />
              </Stack>
              <Collapse in={openId === i.id} unmountOnExit>
                <Stack spacing={0.5} sx={{ mt: 1.5 }}>
                  {i.signIns.map((s) => (
                    <Typography key={s.id} variant="body2" color="text.secondary">
                      {when(s.at)} · {deviceName(s.device) ?? t('invUnknownDevice')}
                    </Typography>
                  ))}
                </Stack>
              </Collapse>
            </CardContent>
          </Card>
        );
      })}

      <ResponsiveDialog open={adding} onClose={() => setAdding(false)} fullWidth maxWidth="xs">
        <DialogTitle>{t('invAdd')}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            {create.error && <Alert severity="error">{extractErrorMessage(create.error)}</Alert>}
            <TextField label={t('invName')} value={name} onChange={(e) => setName(e.target.value)} autoFocus />
            <TextField label={t('invPhone')} value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" />
            <Typography variant="body2" color="text.secondary">{t('invAddHint')}</Typography>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setAdding(false)}>{t('cancel')}</Button>
          <Button
            variant="contained"
            disabled={!name.trim() || !validPhone || create.isPending}
            onClick={() => create.mutate({ name: name.trim(), phone: formatPhone(phone) })}
          >
            {t('invAdd')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>
    </Stack>
  );
}
