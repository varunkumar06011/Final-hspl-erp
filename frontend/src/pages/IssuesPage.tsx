import { useEffect, useState } from 'react';
import {
  Box,
  Typography,
  Button,
  Card,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TablePagination,
  TextField,
  DialogTitle,
  DialogContent,
  DialogActions,
  IconButton,
  Chip,
  Alert,
  CircularProgress,
  InputAdornment,
  MenuItem,
  Checkbox,
  ListItemText,
  FormControl,
  InputLabel,
  Select,
} from '@mui/material';
import ResponsiveDialog from '../components/ResponsiveDialog';
import {
  Add as AddIcon,
  Search as SearchIcon,
  Edit as EditIcon,
  Delete as DeleteIcon,
  CheckCircle as CheckCircleIcon,
  Photo as PhotoIcon,
} from '@mui/icons-material';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { IssueSeverity, IssueCategory, IssueStatus, isInvestorRole } from '@hospital-erp/shared';
import { enumToOptions, formatDate, STATUS_COLORS, enumLabel } from '../utils/enumOptions';
import api, { extractErrorMessage } from '../config/api';
import { useFileViewer } from '../components/FileViewerDialog';
import { useFileRevision } from '../utils/fileRevision';
import { insertRow, patchRow, pendingProps, removeRow, useOptimistic } from '../utils/optimistic';
import { useDeepLinkRow } from '../hooks/useDeepLinkRow';
import { useUrlFilters } from '../hooks/useUrlFilters';
import { useAuthStore } from '../stores/authStore';
import ResponsiveTable from '../components/ResponsiveTable';
import RefreshButton from '../components/RefreshButton';
import CommentsButton from '../components/CommentsButton';

import { useTranslation } from 'react-i18next';
import FilePicker from '../components/FilePicker';
import { useCreateReview } from '../components/CreateReview';
interface IssueRow {
  id: string;
  title: string;
  category: string;
  severity: string;
  description: string | null;
  addressTo: string[];
  dateRaised: string;
  status: string;
  closedAt: string | null;
  closurePhotoUrl: string | null;
  closureNotes: string | null;
  createdBy: string;
  createdByUser: { id: string; name: string };
  closedByUser: { id: string; name: string } | null;
}

export default function IssuesPage() {
  const { t: tr } = useTranslation('issues');
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(20);
  const [search, setSearch] = useState('');
  const [severityFilter, setSeverityFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<Record<string, unknown>>({});
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [closeTarget, setCloseTarget] = useState<IssueRow | null>(null);
  const [closeNotes, setCloseNotes] = useState('');
  const [closeFile, setCloseFile] = useState<File | null>(null);
  const [proofTarget, setProofTarget] = useState<IssueRow | null>(null);
  const [proofUrl, setProofUrl] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const { user } = useAuthStore();

  const { data, isLoading, refetch } = useQuery({
    queryKey: ['/issues', page, pageSize, search, severityFilter, statusFilter],
    queryFn: async () => {
      const params: Record<string, unknown> = { page: page + 1, pageSize };
      if (search) params.search = search;
      if (severityFilter) params.severity = severityFilter;
      if (statusFilter) params.status = statusFilter;
      const response = await api.get('/issues', { params });
      return response.data;
    },
  });

  // Fetch heads (reuse gate-pass heads endpoint)
  const { data: heads } = useQuery({
    queryKey: ['/gate-passes/heads'],
    queryFn: async () => {
      const response = await api.get('/gate-passes/heads');
      return response.data?.data ?? [];
    },
    enabled: !isInvestorRole(user?.role),
  });

  const { apply, undo } = useOptimistic();

  const review = useCreateReview();
  const createMutation = useMutation({
    mutationFn: async ({ id, payload }: { id: string | null; payload: Record<string, unknown> }) => {
      if (id) {
        const response = await api.patch(`/issues/${id}`, payload);
        return response.data;
      }
      const response = await api.post('/issues', payload);
      return response.data;
    },
    // Instant: the dialog closes and the list shows the change while it saves.
    onMutate: ({ id, payload }) => {
      setCreateOpen(false);
      setEditingId(null);
      setForm({});
      return apply(
        ['/issues'],
        id
          ? patchRow(id, payload)
          : insertRow({ ...payload, status: IssueStatus.OPEN, dateRaised: new Date().toISOString(), createdByUser: user ? { id: user.id, name: user.name } : null }),
      );
    },
    onSuccess: (_data, { id }) => {
      setSuccessMsg(id ? tr('okUpdated') : tr('okCreated'));
      setTimeout(() => setSuccessMsg(''), 3000);
    },
    onError: (err: unknown, { id, payload }, snapshot) => {
      undo(snapshot, err);
      // Reopen the form with what was typed.
      setEditingId(id);
      setForm(payload);
      setError(extractErrorMessage(err));
      setCreateOpen(true);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['/issues'] });
      queryClient.invalidateQueries({ queryKey: ['/dashboard', 'summary'] });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => { await api.delete(`/issues/${id}`); },
    onMutate: (id) => apply(['/issues'], removeRow(id)),
    onSuccess: () => {
      setSuccessMsg(tr('okDeleted'));
      setTimeout(() => setSuccessMsg(''), 3000);
    },
    onError: (err: unknown, _id, snapshot) => {
      undo(snapshot, err);
      setError(extractErrorMessage(err));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['/issues'] });
      queryClient.invalidateQueries({ queryKey: ['/dashboard', 'summary'] });
    },
  });

  const closeMutation = useMutation({
    mutationFn: async ({ id, file, notes }: { id: string; file: File | null; notes: string }) => {
      const formData = new FormData();
      if (file) formData.append('file', file);
      if (notes.trim()) formData.append('closureNotes', notes.trim());
      const response = await api.post(`/issues/${id}/close`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      return response.data;
    },
    onMutate: async ({ id }) => {
      // Optimistic update — flip the issue status to CLOSED instantly.
      await queryClient.cancelQueries({ queryKey: ['/issues'] });
      const prevQueries = queryClient.getQueriesData<{ data: IssueRow[] }>({ queryKey: ['/issues'] });
      queryClient.setQueriesData<{ data: IssueRow[] }>({ queryKey: ['/issues'] }, (old) => {
        if (!old?.data) return old;
        return {
          ...old,
          data: old.data.map((issue) =>
            issue.id === id ? { ...issue, status: 'CLOSED' } : issue,
          ),
        };
      });
      return { prevQueries };
    },
    onError: (err: unknown, _vars, context) => {
      context?.prevQueries.forEach(([key, data]) => {
        queryClient.setQueryData(key, data);
      });
      setError(extractErrorMessage(err));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['/issues'] });
      queryClient.invalidateQueries({ queryKey: ['/dashboard', 'summary'] });
    },
    onSuccess: () => {
      setCloseTarget(null);
      setCloseNotes('');
      setCloseFile(null);
      setSuccessMsg(tr('okClosed'));
      setTimeout(() => setSuccessMsg(''), 3000);
    },
  });

  const rows: IssueRow[] = data?.data ?? [];
  const pagination = data?.pagination ?? { page: 1, pageSize: 20, total: 0, totalPages: 0 };

  // Deep-link from global search: ?id=<issueId> — filter to that issue and highlight it
  const { highlightId, rowRef } = useDeepLinkRow<IssueRow>('/issues', rows, 'title', (v) => { setSearch(v); setPage(0); });
  useUrlFilters({ search: (v) => { setSearch(v); setPage(0); }, status: (v) => { setStatusFilter(v); setPage(0); }, severity: (v) => { setSeverityFilter(v); setPage(0); } });

  // Build the address-to options: 4 heads + self
  const addressToOptions = [
    ...(heads as { id: string; name: string; role: string }[] ?? []),
    ...(user && !(heads as { id: string }[] ?? []).some((h) => h.id === user.id)
      ? [{ id: user.id, name: tr('self', { name: user.name }), role: user.role }]
      : []),
  ];

  function getNamesForIds(ids: string[]): string {
    return ids.map((id) => addressToOptions.find((o) => o.id === id)?.name ?? tr('unknown')).join(', ');
  }

  function openCreate() {
    setEditingId(null);
    setForm({ severity: IssueSeverity.MEDIUM, category: IssueCategory.OTHER, addressTo: [] });
    setError('');
    setCreateOpen(true);
  }

  function openEdit(issue: IssueRow) {
    setEditingId(issue.id);
    setForm({
      title: issue.title,
      category: issue.category,
      severity: issue.severity,
      description: issue.description,
      addressTo: issue.addressTo,
    });
    setError('');
    setCreateOpen(true);
  }

  function openClose(issue: IssueRow) {
    setCloseTarget(issue);
    setCloseNotes('');
    setCloseFile(null);
    setError('');
  }

  function handleCloseFileSelect(file: File) {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 50 * 1024 * 1024) {
      setError(tr('errPhoto'));
      return;
    }
    setError('');
    setCloseFile(file);
  }

  const { openPath, viewer } = useFileViewer();
  const revision = useFileRevision((s) => s.revision);
  useEffect(() => {
    if (revision && proofTarget) void openProof(proofTarget);
  }, [revision]); // eslint-disable-line react-hooks/exhaustive-deps

  async function openProof(issue: IssueRow) {
    setProofTarget(issue);
    setProofUrl(null);
    try {
      const res = await api.get(`/issues/${issue.id}/closure-photo`, { responseType: 'blob' });
      setProofUrl(window.URL.createObjectURL(res.data));
    } catch {
      setProofUrl(null);
    }
  }

  function closeProof() {
    if (proofUrl) window.URL.revokeObjectURL(proofUrl);
    setProofUrl(null);
    setProofTarget(null);
  }

  return (
    <Box>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 2, flexWrap: 'wrap' }}>
        <Typography variant="h5" fontWeight={600} sx={{ fontSize: { xs: '1.25rem', sm: '1.5rem' } }}>{tr('title')}</Typography>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', justifyContent: { xs: 'flex-end', md: 'flex-end' }, width: { xs: '100%', md: 'auto' } }}>
          <RefreshButton onClick={() => refetch()} />
          <Button variant="contained" startIcon={<AddIcon />} onClick={openCreate}>{tr('newIssue')}</Button>
        </Box>
      </Box>

      {error && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert>}
      {successMsg && <Alert severity="success" sx={{ mb: 2 }} onClose={() => setSuccessMsg('')}>{successMsg}</Alert>}

      <Card>
        <Box sx={{ p: 2, display: 'flex', gap: 2, flexWrap: 'wrap' }}>
          <TextField
            size="small"
            placeholder={tr('search')}
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(0); }}
            InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> }}
            sx={{ width: { xs: '100%', sm: 300 } }}
          />
          <TextField select size="small" label={tr('severity')} value={severityFilter} onChange={(e) => { setSeverityFilter(e.target.value); setPage(0); }} sx={{ width: 150 }}>
            <MenuItem value="">{tr('all')}</MenuItem>
            {Object.values(IssueSeverity).map((s) => <MenuItem key={s} value={s}>{s}</MenuItem>)}
          </TextField>
          <TextField select size="small" label={tr('status')} value={statusFilter} onChange={(e) => { setStatusFilter(e.target.value); setPage(0); }} sx={{ width: 150 }}>
            <MenuItem value="">{tr('all')}</MenuItem>
            {Object.values(IssueStatus).map((s) => <MenuItem key={s} value={s}>{s.replace(/_/g, ' ')}</MenuItem>)}
          </TextField>
        </Box>

        <ResponsiveTable>
        <TableContainer sx={{ overflowX: 'auto' }}>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell sx={{ fontWeight: 600 }}>{tr('title2')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{tr('category')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{tr('severity')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{tr('status')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{tr('addressTo')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{tr('raisedBy')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{tr('date')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{tr('actions')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {isLoading ? (
                <TableRow><TableCell colSpan={8} align="center" sx={{ py: 4 }}><CircularProgress size={32} /></TableCell></TableRow>
              ) : rows.length === 0 ? (
                <TableRow><TableCell colSpan={8} align="center" sx={{ py: 4 }}><Typography color="text.secondary">{tr('none')}</Typography></TableCell></TableRow>
              ) : (
                rows.map((row) => (
                  <TableRow key={row.id} hover {...pendingProps(row)} ref={rowRef(row.id)} sx={{ ...(highlightId === row.id && { bgcolor: 'warning.light', '&:hover': { bgcolor: 'warning.light' } }) }}>
                    <TableCell data-label={tr('title2')}>{row.title}</TableCell>
                    <TableCell data-label={tr('category')}>{enumLabel(row.category)}</TableCell>
                    <TableCell data-label={tr('severity')}><Chip label={enumLabel(row.severity)} size="small" color={STATUS_COLORS[row.severity] ?? 'default'} /></TableCell>
                    <TableCell data-label={tr('status')}><Chip label={enumLabel(row.status ?? IssueStatus.OPEN)} size="small" color={STATUS_COLORS[row.status ?? IssueStatus.OPEN] ?? 'default'} /></TableCell>
                    <TableCell data-label={tr('addressTo')}>{getNamesForIds(row.addressTo)}</TableCell>
                    <TableCell data-label={tr('raisedBy')}>{row.createdByUser?.name ?? '—'}</TableCell>
                    <TableCell data-label={tr('date')}>{formatDate(row.dateRaised)}</TableCell>
                    <TableCell data-label={tr('actions')}>
                      {row.status !== IssueStatus.CLOSED && (
                        <IconButton size="small" color="success" title={tr('closeIssueTip')} onClick={() => openClose(row)}><CheckCircleIcon fontSize="small" /></IconButton>
                      )}
                      {row.status === IssueStatus.CLOSED && row.closurePhotoUrl && (
                        <IconButton size="small" title={tr('viewPhotoProof')} onClick={() => openProof(row)}><PhotoIcon fontSize="small" /></IconButton>
                      )}
                      <CommentsButton entityType="ISSUE" entityId={row.id} entityLabel={row.title} url="/issues" />
                      <IconButton size="small" onClick={() => openEdit(row)}><EditIcon fontSize="small" /></IconButton>
                      <IconButton size="small" color="error" onClick={() => { if (confirm(tr('confirmDelete'))) deleteMutation.mutate(row.id); }}><DeleteIcon fontSize="small" /></IconButton>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </TableContainer>
        </ResponsiveTable>

        <TablePagination
          component="div"
          count={pagination.total}
          page={page}
          onPageChange={(_e, p) => setPage(p)}
          rowsPerPage={pageSize}
          onRowsPerPageChange={(e) => { setPageSize(parseInt(e.target.value, 10)); setPage(0); }}
          rowsPerPageOptions={[10, 20, 50]}
          sx={{ '& .MuiTablePagination-toolbar': { flexWrap: 'wrap' } }}
        />
      </Card>

      {/* Create/Edit Issue Dialog */}
      <ResponsiveDialog open={createOpen} onClose={() => { setCreateOpen(false); setEditingId(null); }} maxWidth="sm" fullWidth>
        <DialogTitle>{editingId ? tr('editTitle') : 'New Issue'}</DialogTitle>
        <DialogContent>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1 }}>
            <TextField label={tr('title2')} required value={String(form.title ?? '')} onChange={(e) => setForm({ ...form, title: e.target.value })} fullWidth size="small" />
            <TextField
              select
              label={tr('category')}
              required
              value={String(form.category ?? IssueCategory.OTHER)}
              onChange={(e) => setForm({ ...form, category: e.target.value })}
              fullWidth
              size="small"
            >
              {enumToOptions(IssueCategory).map((o) => <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>)}
            </TextField>
            <TextField
              select
              label={tr('severity')}
              value={String(form.severity ?? IssueSeverity.MEDIUM)}
              onChange={(e) => setForm({ ...form, severity: e.target.value })}
              fullWidth
              size="small"
            >
              {enumToOptions(IssueSeverity).map((o) => <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>)}
            </TextField>
            <TextField label={tr('description')} value={String(form.description ?? '')} onChange={(e) => setForm({ ...form, description: e.target.value })} fullWidth size="small" multiline rows={3} />
            <FormControl fullWidth size="small">
              <InputLabel>{tr('addressToSelectMultiple')}</InputLabel>
              <Select
                multiple
                value={(form.addressTo as string[]) ?? []}
                onChange={(e) => setForm({ ...form, addressTo: e.target.value as string[] })}
                renderValue={(selected) => getNamesForIds(selected as string[])}
                label={tr('addressToSelectMultiple')}
              >
                {addressToOptions.map((opt) => (
                  <MenuItem key={opt.id} value={opt.id}>
                    <Checkbox checked={((form.addressTo as string[]) ?? []).indexOf(opt.id) > -1} />
                    <ListItemText primary={opt.name} secondary={opt.role?.replace(/_/g, ' ')} />
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
          </Box>
        </DialogContent>
        <DialogActions sx={{ flexWrap: "wrap", gap: 1 }}>
          <Button onClick={() => { setCreateOpen(false); setEditingId(null); }}>{tr('cancel')}</Button>
          <Button
            variant="contained"
            onClick={() => {
              setError('');
              if (!form.title || !(form.addressTo as string[])?.length) {
                setError(tr('errRequired'));
                return;
              }
              const send = () => createMutation.mutate({
                id: editingId,
                payload: {
                  title: form.title,
                  category: form.category,
                  severity: form.severity,
                  description: form.description || undefined,
                  addressTo: form.addressTo,
                },
              });
              if (editingId) send();
              else review(send);
            }}
            disabled={!form.title || createMutation.isPending}
          >
            {createMutation.isPending ? <CircularProgress size={20} /> : editingId ? tr('update') : tr('create')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>

      {/* Close Issue Dialog */}
      <ResponsiveDialog open={!!closeTarget} onClose={() => { setCloseTarget(null); setCloseFile(null); setCloseNotes(''); }} maxWidth="sm" fullWidth>
        <DialogTitle>{tr('closeIssue')}</DialogTitle>
        <DialogContent>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1 }}>
            <Typography variant="body2" color="text.secondary">
              {tr('closing')} <strong>{closeTarget?.title}</strong>
            </Typography>
            <FilePicker
              file={closeFile}
              onChange={(f) => (f ? handleCloseFileSelect(f) : setCloseFile(null))}
              accept="image/*"
              label={tr('addPhoto')}
              selectedLabel={tr('photoSelected')}
            />
            {closeFile && (
              <Box component="img" src={URL.createObjectURL(closeFile)} sx={{ width: '100%', maxHeight: 240, objectFit: 'contain', borderRadius: 1 }} />
            )}
            <TextField
              label={tr('closureNotesOptional')}
              value={closeNotes}
              onChange={(e) => setCloseNotes(e.target.value)}
              fullWidth
              size="small"
              multiline
              rows={3}
            />
          </Box>
        </DialogContent>
        <DialogActions sx={{ flexWrap: "wrap", gap: 1 }}>
          <Button onClick={() => { setCloseTarget(null); setCloseFile(null); setCloseNotes(''); }}>{tr('cancel')}</Button>
          <Button
            variant="contained"
            color="success"
            disabled={closeMutation.isPending}
            onClick={() => {
              if (closeTarget) closeMutation.mutate({ id: closeTarget.id, file: closeFile, notes: closeNotes });
            }}
          >
            {closeMutation.isPending ? <CircularProgress size={20} /> : 'Close Issue'}
          </Button>
        </DialogActions>
      </ResponsiveDialog>

      {viewer}

      {/* Closure Photo Proof Dialog */}
      <ResponsiveDialog open={!!proofTarget} onClose={closeProof} maxWidth="sm" fullWidth>
        <DialogTitle>{tr('closureProof')}</DialogTitle>
        <DialogContent>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1 }}>
            <Typography variant="body2"><strong>{tr('issue')}</strong> {proofTarget?.title}</Typography>
            <Typography variant="body2"><strong>{tr('closedBy')}</strong> {proofTarget?.closedByUser?.name ?? '—'}</Typography>
            <Typography variant="body2"><strong>{tr('closedAt')}</strong> {formatDate(proofTarget?.closedAt)}</Typography>
            {proofTarget?.closureNotes && (
              <Typography variant="body2"><strong>{tr('notes')}</strong> {proofTarget.closureNotes}</Typography>
            )}
            {proofUrl ? (
              <Box
                component="img"
                src={proofUrl}
                role="button"
                tabIndex={0}
                onClick={() => proofTarget && openPath(`/issues/${proofTarget.id}/closure-photo`, `${proofTarget.title}.jpg`)}
                onKeyDown={(e) => { if (e.key === 'Enter' && proofTarget) openPath(`/issues/${proofTarget.id}/closure-photo`, `${proofTarget.title}.jpg`); }}
                sx={{ width: '100%', maxHeight: 400, objectFit: 'contain', borderRadius: 1, cursor: 'zoom-in' }}
              />
            ) : (
              <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}><CircularProgress size={28} /></Box>
            )}
          </Box>
        </DialogContent>
        <DialogActions>
          <Button onClick={closeProof}>{tr('close')}</Button>
        </DialogActions>
      </ResponsiveDialog>
    </Box>
  );
}
