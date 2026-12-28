import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Box, Button, Chip, CircularProgress, Collapse, Dialog, DialogActions, DialogContent, DialogTitle, Link, Paper, Stack, TextField, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import api from '../../config/api';
import AttachmentUpload from '../AttachmentUpload';
import CommentsButton from '../CommentsButton';
import { useToast } from '../ToastProvider';
import { apiError, fmtPlanDate } from '../../utils/sitePlan';
import { invalidatePlanQueries } from './SiteWorkEntry';

interface Quote {
  id: string;
  vendorName: string;
  phone: string | null;
  contactPerson: string | null;
  email: string | null;
  price: number | null;
  leadWeeks: number | null;
  notes: string | null;
  finalized: boolean;
  finalizedByName: string | null;
}
interface Equip {
  id: string;
  code: string;
  title: string;
  category: string | null;
  orderBy: string | null;
  neededBy: string | null;
  quotes: Quote[];
  finalizedQuote: Quote | null;
}
interface Data {
  summary: { total: number; finalized: number; withVendors: number };
  items: Equip[];
}

const EMPTY = { vendorName: '', phone: '', contactPerson: '', email: '', price: '', leadWeeks: '', notes: '' };
type Form = typeof EMPTY;

function QuoteDialog({ itemId, quote, onClose }: { itemId: string; quote: Quote | null; onClose: () => void }) {
  const { t } = useTranslation('sitePlan');
  const toast = useToast();
  const qc = useQueryClient();
  const [f, setF] = useState<Form>(
    quote ? { vendorName: quote.vendorName, phone: quote.phone ?? '', contactPerson: quote.contactPerson ?? '', email: quote.email ?? '', price: quote.price == null ? '' : String(quote.price), leadWeeks: quote.leadWeeks == null ? '' : String(quote.leadWeeks), notes: quote.notes ?? '' } : EMPTY,
  );
  const set = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement>) => setF((x) => ({ ...x, [k]: e.target.value }));
  const save = useMutation({
    mutationFn: async () => {
      const body = {
        vendorName: f.vendorName.trim(),
        phone: f.phone.trim() || null,
        contactPerson: f.contactPerson.trim() || null,
        email: f.email.trim() || null,
        price: f.price.trim() === '' ? null : Number(f.price),
        leadWeeks: f.leadWeeks.trim() === '' ? null : Number(f.leadWeeks),
        notes: f.notes.trim() || null,
      };
      return quote ? (await api.patch(`/site-plan/quotes/${quote.id}`, body)).data : (await api.post(`/site-plan/equipment/${itemId}/quotes`, body)).data;
    },
    onSuccess: () => {
      toast.success(t('equipment.saved'));
      onClose();
    },
    onError: (e) => toast.error(apiError(e, 'Could not save.')),
    onSettled: () => void invalidatePlanQueries(qc),
  });
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="xs">
      <DialogTitle>{t('equipment.addVendor')}</DialogTitle>
      <DialogContent>
        <Stack spacing={1.25} sx={{ pt: 1 }}>
          <TextField size="small" autoFocus required label={t('equipment.vendorName')} value={f.vendorName} onChange={set('vendorName')} />
          <TextField size="small" label={t('equipment.phone')} value={f.phone} onChange={set('phone')} helperText={t('equipment.phoneHelp')} inputProps={{ inputMode: 'tel' }} />
          <TextField size="small" label={t('equipment.contactPerson')} value={f.contactPerson} onChange={set('contactPerson')} />
          <TextField size="small" label={t('equipment.email')} value={f.email} onChange={set('email')} inputProps={{ inputMode: 'email' }} />
          <Stack direction="row" spacing={1}>
            <TextField size="small" type="number" label={t('equipment.price')} value={f.price} onChange={set('price')} inputProps={{ min: 0 }} />
            <TextField size="small" type="number" label={t('equipment.leadWeeks')} value={f.leadWeeks} onChange={set('leadWeeks')} inputProps={{ min: 0 }} />
          </Stack>
          <TextField size="small" multiline minRows={2} label={t('equipment.notes')} value={f.notes} onChange={(e) => setF((x) => ({ ...x, notes: e.target.value.slice(0, 500) }))} />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('equipment.cancel')}</Button>
        <Button variant="contained" disabled={f.vendorName.trim().length < 2 || save.isPending} onClick={() => save.mutate()}>{t('equipment.save')}</Button>
      </DialogActions>
    </Dialog>
  );
}

function VendorRow({ q, canEdit, onEdit }: { q: Quote; canEdit: boolean; onEdit: () => void }) {
  const { t } = useTranslation('sitePlan');
  const toast = useToast();
  const qc = useQueryClient();
  const [files, setFiles] = useState(false);
  const act = useMutation({
    mutationFn: async (v: { kind: 'finalize' | 'unfinalize' | 'remove' }) =>
      v.kind === 'remove' ? (await api.delete(`/site-plan/quotes/${q.id}`)).data : (await api.post(`/site-plan/quotes/${q.id}/finalize`, { finalized: v.kind === 'finalize' })).data,
    onError: (e) => toast.error(apiError(e, 'Could not save.')),
    onSettled: () => void invalidatePlanQueries(qc),
  });
  return (
    <Paper variant="outlined" sx={{ p: 1, borderColor: q.finalized ? 'success.main' : 'divider', bgcolor: q.finalized ? 'success.light' : undefined }}>
      <Stack direction="row" justifyContent="space-between" alignItems="flex-start" spacing={1}>
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="body2" sx={{ fontWeight: 700 }}>{q.vendorName}</Typography>
          {q.phone && <Link href={`tel:${q.phone.replace(/[^\d+]/g, '')}`} variant="body2">{q.phone}</Link>}
          {q.contactPerson && <Typography variant="caption" display="block">{q.contactPerson}</Typography>}
          {q.email && <Typography variant="caption" display="block">{q.email}</Typography>}
          <Typography variant="caption" color="text.secondary" display="block">
            {[q.price != null ? t('equipment.price_line', { price: q.price.toLocaleString('en-IN') }) : null, q.leadWeeks != null ? t('equipment.weeks', { count: q.leadWeeks }) : null].filter(Boolean).join(' · ')}
          </Typography>
          {q.notes && <Typography variant="caption" display="block">{q.notes}</Typography>}
          {q.finalized && q.finalizedByName && <Typography variant="caption" color="success.dark" display="block">{t('equipment.finalizedBy', { name: q.finalizedByName })}</Typography>}
        </Box>
        {q.finalized && <Chip size="small" color="success" label={t('equipment.finalizedChip')} />}
      </Stack>
      <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap sx={{ mt: 0.5 }}>
        {canEdit && !q.finalized && <Button size="small" variant="contained" color="success" disabled={act.isPending} onClick={() => act.mutate({ kind: 'finalize' })}>{t('equipment.finalize')}</Button>}
        {canEdit && q.finalized && <Button size="small" disabled={act.isPending} onClick={() => act.mutate({ kind: 'unfinalize' })}>{t('equipment.unfinalize')}</Button>}
        {canEdit && <Button size="small" onClick={onEdit}>{t('equipment.edit')}</Button>}
        {canEdit && !q.finalized && <Button size="small" color="error" disabled={act.isPending} onClick={() => window.confirm(t('equipment.confirmRemove')) && act.mutate({ kind: 'remove' })}>{t('equipment.remove')}</Button>}
        <Button size="small" onClick={() => setFiles((v) => !v)}>{t('equipment.vendorFiles')}</Button>
        <CommentsButton entityType="SITE_PLAN_QUOTE" entityId={q.id} entityLabel={q.vendorName} url="/site-plan" />
      </Stack>
      <Collapse in={files} unmountOnExit>
        <Box sx={{ mt: 0.5 }}><AttachmentUpload entityType="SITE_PLAN_QUOTE" entityId={q.id} /></Box>
      </Collapse>
    </Paper>
  );
}

function EquipmentCard({ e, canEdit, onAsk }: { e: Equip; canEdit: boolean; onAsk: (q: string) => void }) {
  const { t } = useTranslation('sitePlan');
  const [dialog, setDialog] = useState<{ quote: Quote | null } | null>(null);
  const [files, setFiles] = useState(false);
  return (
    <Paper variant="outlined" sx={{ p: 1.25, borderColor: e.finalizedQuote ? 'success.main' : 'divider' }}>
      <Stack direction="row" justifyContent="space-between" spacing={1} alignItems="flex-start">
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="caption" color="text.secondary">{[e.code, e.category].filter(Boolean).join(' · ')}</Typography>
          <Typography variant="body2" sx={{ fontWeight: 700 }}>{e.title}</Typography>
          <Typography variant="caption" color="text.secondary" display="block">
            {[e.orderBy && t('equipment.orderBy', { date: fmtPlanDate(e.orderBy) }), e.neededBy && t('equipment.needBy', { date: fmtPlanDate(e.neededBy) })].filter(Boolean).join(' · ')}
          </Typography>
        </Box>
        <Chip size="small" color={e.finalizedQuote ? 'success' : 'warning'} label={e.finalizedQuote ? t('equipment.finalizedVendor', { name: e.finalizedQuote.vendorName }) : t('equipment.notFinalized')} sx={{ maxWidth: 190, flexShrink: 0 }} />
      </Stack>
      <Typography variant="subtitle2" sx={{ mt: 1 }}>{t('equipment.vendors')} ({e.quotes.length})</Typography>
      {e.quotes.length === 0 && <Typography variant="body2" color="text.secondary">{t('equipment.none')}</Typography>}
      <Stack spacing={0.75} sx={{ mt: 0.5 }}>
        {e.quotes.map((q) => (
          <VendorRow key={q.id} q={q} canEdit={canEdit} onEdit={() => setDialog({ quote: q })} />
        ))}
      </Stack>
      <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap sx={{ mt: 0.75 }}>
        {canEdit && <Button size="small" variant="outlined" onClick={() => setDialog({ quote: null })}>{t('equipment.addVendor')}</Button>}
        <Button size="small" onClick={() => setFiles((v) => !v)}>{t('equipment.files')}</Button>
        <CommentsButton entityType="SITE_PLAN_EQUIPMENT" entityId={e.id} entityLabel={e.title} url="/site-plan" />
        <Button size="small" onClick={() => onAsk(e.finalizedQuote ? `Why are we going with ${e.finalizedQuote.vendorName} for ${e.title}?` : `Which vendor should we choose for ${e.title}, and why?`)}>{t('equipment.why')}</Button>
      </Stack>
      <Collapse in={files} unmountOnExit>
        <Box sx={{ mt: 0.5 }}><AttachmentUpload entityType="SITE_PLAN_EQUIPMENT" entityId={e.id} /></Box>
      </Collapse>
      {dialog && <QuoteDialog itemId={e.id} quote={dialog.quote} onClose={() => setDialog(null)} />}
    </Paper>
  );
}

export default function EquipmentView({ canEdit, onAsk }: { canEdit: boolean; onAsk: (q: string) => void }) {
  const { t } = useTranslation('sitePlan');
  const toast = useToast();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['/site-plan/equipment'], queryFn: async () => (await api.get('/site-plan/equipment')).data.data as Data });
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState('');
  const add = useMutation({
    mutationFn: async () => (await api.post('/site-plan/equipment', { title: title.trim() })).data,
    onSuccess: () => {
      setTitle('');
      setAdding(false);
    },
    onError: (e) => toast.error(apiError(e, 'Could not save.')),
    onSettled: () => void invalidatePlanQueries(qc),
  });
  if (q.isLoading) return <CircularProgress size={22} />;
  const s = q.data?.summary;
  return (
    <Box>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{t('equipment.help')}{!canEdit ? ` ${t('equipment.headsOnly')}` : ''}</Typography>
      {s && <Chip color={s.finalized === s.total && s.total > 0 ? 'success' : 'warning'} label={t('equipment.finalizedOf', { done: s.finalized, total: s.total })} sx={{ mb: 1 }} />}
      {canEdit && (
        <Box sx={{ mb: 1 }}>
          {adding ? (
            <Stack direction="row" spacing={1}>
              <TextField size="small" autoFocus fullWidth label={t('equipment.equipmentName')} value={title} onChange={(e) => setTitle(e.target.value.slice(0, 120))} />
              <Button variant="contained" disabled={title.trim().length < 2 || add.isPending} onClick={() => add.mutate()}>{t('equipment.save')}</Button>
              <Button onClick={() => setAdding(false)}>{t('equipment.cancel')}</Button>
            </Stack>
          ) : (
            <Button size="small" variant="outlined" onClick={() => setAdding(true)}>{t('equipment.addEquipment')}</Button>
          )}
        </Box>
      )}
      <Stack spacing={1.25}>
        {(q.data?.items ?? []).map((e) => (
          <EquipmentCard key={e.id} e={e} canEdit={canEdit} onAsk={onAsk} />
        ))}
      </Stack>
    </Box>
  );
}
