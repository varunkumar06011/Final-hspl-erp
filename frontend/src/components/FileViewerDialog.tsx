import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogContentText,
  DialogTitle, IconButton, Link, Snackbar, Typography,
} from '@mui/material';
import { ArrowBackIosNew as PrevIcon, ArrowForwardIos as NextIcon } from '@mui/icons-material';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api, { extractErrorMessage } from '../config/api';
import { downloadPath } from '../utils/file';
import { useFileRevision } from '../utils/fileRevision';
import { dateLocale } from '../i18n';
import MediaViewer, { detectMediaKind, type MediaKind, type RotationMode } from './MediaViewer';
import ResponsiveDialog from './ResponsiveDialog';

export interface ViewerItem {
  /** API path (under /api) that serves the file */
  path: string;
  fileName: string;
  /** Extra request headers, e.g. the unlock token of a PIN-locked document. */
  headers?: Record<string, string>;
  /** Heading shown instead of the file name. */
  title?: string;
  subtitle?: string;
  /** Every turn of the picture or PDF is saved for everyone at once, with no "Save rotation" step. */
  autoSaveRotation?: boolean;
  /** Extra buttons for this file; call `leave` to close the viewer before doing something else. */
  actions?: (leave: (then?: () => void) => void) => ReactNode;
}

interface RotationInfo {
  canRotate: boolean;
  copies: { route: string; fileName: string }[];
  history: { id: string; mode: 'REPLACE' | 'NEW'; degrees: number; at: string; by: string | null }[];
}

type Loaded = { path: string; blob: Blob | null; kind: MediaKind; failed: boolean };

/**
 * The one viewer of the app for photos, proofs, receipts and bills (images and PDFs; other
 * types only offer a download). Several files can be walked through with the side arrows,
 * the keyboard or a swipe, and a rotated image can be saved for everyone.
 */
export function FileViewerDialog({ items, startIndex = 0, onClose }: { items: ViewerItem[]; startIndex?: number; onClose: () => void }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const revision = useFileRevision((s) => s.revision);
  const bump = useFileRevision((s) => s.bump);

  const [list, setList] = useState(items);
  const [index, setIndex] = useState(() => Math.min(Math.max(0, startIndex), items.length - 1));
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [info, setInfo] = useState<(RotationInfo & { path: string }) | null>(null);
  const [dirty, setDirty] = useState(false);
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<{ severity: 'success' | 'error'; text: string } | null>(null);
  const [showOriginal, setShowOriginal] = useState(false);

  const item = list[index];
  const { path, fileName, headers } = item;
  const current = loaded?.path === path ? loaded : null;
  const details = info?.path === path ? info : null;

  useEffect(() => {
    let cancelled = false;
    api
      .get(path, { responseType: 'blob', headers })
      .then((res) => {
        if (cancelled) return;
        const blob = res.data as Blob;
        setLoaded({ path, blob, kind: detectMediaKind(blob.type || '', fileName), failed: false });
      })
      .catch(() => {
        if (!cancelled) setLoaded({ path, blob: null, kind: 'other', failed: true });
      });
    return () => {
      cancelled = true;
    };
  }, [path, fileName, headers, revision]);

  const isImage = current?.kind === 'image' || current?.kind === 'pdf';
  useEffect(() => {
    if (!isImage || path.startsWith('/image-rotations/')) return undefined;
    let cancelled = false;
    api
      .get('/image-rotations', { params: { fileRoute: path }, headers })
      .then((res) => {
        if (cancelled) return;
        const data = res.data as RotationInfo;
        setInfo({ ...data, path });
        // copies made with "Save as New" sit right after the picture they came from
        setList((prev) => {
          const extra = (data.copies ?? []).filter((c) => !prev.some((p) => p.path === c.route));
          if (!extra.length) return prev;
          const at = prev.findIndex((p) => p.path === path) + 1;
          return [...prev.slice(0, at), ...extra.map((c) => ({ path: c.route, fileName: c.fileName })), ...prev.slice(at)];
        });
      })
      .catch(() => {
        /* not a file that can be rotated: viewing still works */
      });
    return () => {
      cancelled = true;
    };
  }, [isImage, path, headers, revision]);

  /** Runs `action`, asking first when a rotation has not been saved. */
  const guard = useCallback(
    (action: () => void) => {
      if (dirty) setLeaving(() => action);
      else action();
    },
    [dirty],
  );
  const close = () => guard(onClose);
  const go = useCallback(
    (step: 1 | -1) => {
      const to = index + step;
      if (to < 0 || to >= list.length || saving) return;
      guard(() => {
        setDirty(false);
        setIndex(to);
      });
    },
    [index, list.length, saving, guard],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (leaving || showOriginal || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest?.('input, textarea, [contenteditable="true"], [role="menu"]')) return;
      e.preventDefault();
      go(e.key === 'ArrowLeft' ? -1 : 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [go, leaving, showOriginal]);

  useEffect(() => {
    if (!dirty) return undefined;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const saveRotation = async (degrees: number, mode: RotationMode) => {
    setSaving(true);
    try {
      const res = await api.post('/image-rotations', { fileRoute: path, degrees, mode }, { headers });
      const copy = (res.data as { copy: { route: string; fileName: string } | null }).copy;
      setDirty(false);
      bump();
      void queryClient.invalidateQueries();
      // a locked document's copy has its own lock, so it cannot be opened without its PIN
      if (copy && !headers) {
        setList((prev) => [...prev.slice(0, index + 1), { path: copy.route, fileName: copy.fileName }, ...prev.slice(index + 1)]);
        setIndex(index + 1);
      }
      setToast({ severity: 'success', text: t(mode === 'NEW' ? 'shared.viewer.rotationCopied' : 'shared.viewer.rotationReplaced') });
    } catch (err) {
      setToast({ severity: 'error', text: extractErrorMessage(err) || t('shared.viewer.saveFailed') });
    } finally {
      setSaving(false);
    }
  };

  const many = list.length > 1;
  const arrow = (side: 'left' | 'right') => (
    <IconButton
      aria-label={t(side === 'left' ? 'shared.viewer.previous' : 'shared.viewer.next')}
      disabled={saving || (side === 'left' ? index === 0 : index === list.length - 1)}
      onClick={() => go(side === 'left' ? -1 : 1)}
      sx={{
        position: 'absolute', top: '50%', [side]: { xs: 4, sm: 8 }, transform: 'translateY(-50%)', zIndex: 3,
        width: 40, height: 40, bgcolor: 'rgba(0,0,0,0.55)', color: '#fff',
        '&:hover': { bgcolor: 'rgba(0,0,0,0.8)' }, '&.Mui-disabled': { opacity: 0.25, color: '#fff', bgcolor: 'rgba(0,0,0,0.55)' },
      }}
    >
      {side === 'left' ? <PrevIcon fontSize="small" /> : <NextIcon fontSize="small" />}
    </IconButton>
  );
  const last = details?.history[0];

  return (
    <ResponsiveDialog open onClose={close} maxWidth="lg" fullWidth>
      <DialogTitle sx={{ py: 1.25 }}>
        <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1, flexWrap: 'wrap' }}>
          <Typography component="span" variant="subtitle1" fontWeight={700} sx={{ wordBreak: 'break-all', minWidth: 0 }}>
            {item.title ?? fileName}
          </Typography>
          {many && (
            <Typography component="span" variant="body2" color="text.secondary" aria-live="polite" data-testid="viewer-counter">
              {index + 1} / {list.length}
            </Typography>
          )}
        </Box>
        {item.subtitle && <Typography variant="caption" color="text.secondary" display="block">{item.subtitle}</Typography>}
        {last && (
          <Typography variant="caption" color="text.secondary" display="block">
            {t('shared.viewer.rotatedBy', { name: last.by ?? '—', date: new Date(last.at).toLocaleString(dateLocale()) })}{' '}
            <Link component="button" type="button" variant="caption" onClick={() => setShowOriginal(true)}>
              {t('shared.viewer.viewOriginal')}
            </Link>
          </Typography>
        )}
      </DialogTitle>

      <DialogContent sx={{ px: { xs: 1, sm: 3 } }}>
        <Box sx={{ position: 'relative' }}>
          {many && arrow('left')}
          {many && arrow('right')}
          {current?.failed && <Alert severity="error">{t('shared.errOpenFile')}</Alert>}
          {current && !current.failed && current.kind === 'other' && <Alert severity="info">{t('shared.noPreview')}</Alert>}
          {!current && <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}><CircularProgress /></Box>}
          {current?.blob && current.kind !== 'other' && (
            <MediaViewer
              key={path}
              blob={current.blob}
              kind={current.kind}
              fileName={fileName}
              maxHeight="62vh"
              onSaveRotation={details?.canRotate ? saveRotation : undefined}
              autoSave={!!item.autoSaveRotation}
              saving={saving}
              onDirtyChange={setDirty}
              onSwipe={many ? go : undefined}
            />
          )}
        </Box>
      </DialogContent>

      <DialogActions sx={{ flexWrap: 'wrap', gap: 1 }}>
        {item.actions?.((then) => guard(() => { onClose(); then?.(); }))}
        {current && !current.failed && (
          <Button onClick={() => void downloadPath(path, fileName, headers)}>{t('shared.download')}</Button>
        )}
        <Button variant="contained" onClick={close}>{t('shared.close')}</Button>
      </DialogActions>

      <Dialog open={!!leaving} onClose={() => setLeaving(null)} maxWidth="xs">
        <DialogTitle>{t('shared.viewer.unsavedTitle')}</DialogTitle>
        <DialogContent><DialogContentText>{t('shared.viewer.unsavedText')}</DialogContentText></DialogContent>
        <DialogActions sx={{ flexWrap: 'wrap', gap: 1 }}>
          <Button onClick={() => setLeaving(null)}>{t('shared.viewer.keepEditing')}</Button>
          <Button
            variant="contained"
            color="warning"
            onClick={() => {
              const action = leaving;
              setLeaving(null);
              setDirty(false);
              // the same picture may stay (for example an action button), so drop its turn too
              setLoaded((l) => (l && l.blob ? { ...l, blob: l.blob.slice(0, l.blob.size, l.blob.type) } : l));
              action?.();
            }}
          >
            {t('shared.viewer.discard')}
          </Button>
        </DialogActions>
      </Dialog>

      {showOriginal && (
        <FileViewerDialog
          items={[{ path: `/image-rotations/original?fileRoute=${encodeURIComponent(path)}`, fileName, headers, title: t('shared.viewer.originalTitle') }]}
          onClose={() => setShowOriginal(false)}
        />
      )}

      <Snackbar open={!!toast} autoHideDuration={4000} onClose={() => setToast(null)} anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}>
        {toast ? <Alert severity={toast.severity} variant="filled" onClose={() => setToast(null)}>{toast.text}</Alert> : undefined}
      </Snackbar>
    </ResponsiveDialog>
  );
}

/**
 * const { openFile, openPath, openGallery, viewer } = useFileViewer();  ...  {viewer}
 */
export function useFileViewer() {
  const [open, setOpen] = useState<{ items: ViewerItem[]; index: number; key: number } | null>(null);

  /** Several files of one record or list; `startPath` is the one that was clicked. */
  const openGallery = useCallback((items: ViewerItem[], startPath: string) => {
    const index = Math.max(0, items.findIndex((i) => i.path === startPath));
    if (items.length) setOpen({ items, index, key: Date.now() });
  }, []);

  const openFile = useCallback((route: string, id: string, fileName: string, headers?: Record<string, string>) => {
    setOpen({ items: [{ path: `/${route}/${id}/file`, fileName, headers }], index: 0, key: Date.now() });
  }, []);

  /** Open a file by its full API path, e.g. `/material-purchase-requests/:id/receipt`. */
  const openPath = useCallback((path: string, fileName: string) => {
    setOpen({ items: [{ path, fileName }], index: 0, key: Date.now() });
  }, []);

  const viewer = open ? <FileViewerDialog key={open.key} items={open.items} startIndex={open.index} onClose={() => setOpen(null)} /> : null;

  return { openFile, openPath, openGallery, viewer };
}
