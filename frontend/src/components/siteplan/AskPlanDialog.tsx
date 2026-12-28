import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Link, Paper, Stack, TextField, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import api from '../../config/api';
import { apiError } from '../../utils/sitePlan';

interface Source {
  type: 'plan' | 'erp' | 'web';
  label: string;
  url?: string;
}
interface Turn {
  role: 'user' | 'assistant';
  content: string;
  sources?: Source[];
}

/**
 * "Ask the plan": a chat that answers anything. It reads the plan and the rest of the ERP and searches the web;
 * the answer lists what it used. The chat lives in this dialog only (nothing is kept on the server).
 */
export default function AskPlanDialog({ open, onClose, initialQuestion, onOpenItem }: { open: boolean; onClose: () => void; initialQuestion?: string; onOpenItem?: (key: string) => void }) {
  const { t } = useTranslation('sitePlan');
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const bottom = useRef<HTMLDivElement>(null);
  const sentInitial = useRef<string | null>(null);

  const ask = useMutation({
    mutationFn: async (history: Turn[]) => (await api.post('/site-plan/ask', { messages: history.map(({ role, content }) => ({ role, content })) }, { timeout: 150_000 })).data.data as { answer: string; sources: Source[] },
    onSuccess: (r) => setTurns((h) => [...h, { role: 'assistant', content: r.answer, sources: r.sources }]),
    onError: (e) => setError(apiError(e, t('ask.error'))),
  });
  const send = (q: string) => {
    const question = q.trim();
    if (!question || ask.isPending) return;
    setError('');
    const next = [...turns, { role: 'user' as const, content: question }];
    setTurns(next);
    setText('');
    ask.mutate(next);
  };

  // A question handed over by the screen ("Why this vendor?") is asked once when the dialog opens.
  useEffect(() => {
    if (open && initialQuestion && sentInitial.current !== initialQuestion) {
      sentInitial.current = initialQuestion;
      send(initialQuestion);
    }
    if (!open) sentInitial.current = null;
  }, [open, initialQuestion]);
  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [turns, ask.isPending]);

  const itemKey = (url?: string) => (url && url.startsWith('/site-plan?item=') ? decodeURIComponent(url.split('=')[1]) : null);
  const examples = [t('ask.ex1'), t('ask.ex2'), t('ask.ex3'), t('ask.ex4')];

  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="sm" scroll="paper">
      <DialogTitle>{t('ask.title')}</DialogTitle>
      <DialogContent dividers sx={{ minHeight: 240 }}>
        {turns.length === 0 && (
          <Box>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{t('ask.hint')}</Typography>
            <Stack direction="row" flexWrap="wrap" useFlexGap spacing={1}>
              {examples.map((q) => (
                <Chip key={q} label={q} variant="outlined" onClick={() => send(q)} sx={{ height: 'auto', py: 0.5, '& .MuiChip-label': { whiteSpace: 'normal' } }} />
              ))}
            </Stack>
          </Box>
        )}
        <Stack spacing={1.5}>
          {turns.map((m, i) => (
            <Paper key={i} variant="outlined" sx={{ p: 1.25, alignSelf: m.role === 'user' ? 'flex-end' : 'stretch', bgcolor: m.role === 'user' ? 'action.hover' : 'background.paper', maxWidth: '100%' }}>
              <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{m.content}</Typography>
              {m.sources && m.sources.length > 0 && (
                <Box sx={{ mt: 1 }}>
                  <Typography variant="caption" color="text.secondary">{t('ask.sources')}</Typography>
                  <Stack direction="row" flexWrap="wrap" useFlexGap spacing={0.5} sx={{ mt: 0.25 }}>
                    {m.sources.map((s) =>
                      s.type === 'web' ? (
                        <Chip key={s.url} size="small" label={s.label} component={Link} href={s.url} target="_blank" rel="noopener noreferrer" clickable />
                      ) : (
                        <Chip key={`${s.type}${s.label}`} size="small" variant="outlined" color={s.type === 'plan' ? 'primary' : 'default'} label={s.label} onClick={itemKey(s.url) && onOpenItem ? () => { onOpenItem(itemKey(s.url) as string); onClose(); } : undefined} />
                      ),
                    )}
                  </Stack>
                </Box>
              )}
            </Paper>
          ))}
          {ask.isPending && (
            <Stack direction="row" spacing={1} alignItems="center">
              <CircularProgress size={18} />
              <Typography variant="body2" color="text.secondary">{t('ask.thinking')}</Typography>
            </Stack>
          )}
          {error && <Typography variant="body2" color="error">{error}</Typography>}
          <div ref={bottom} />
        </Stack>
      </DialogContent>
      <DialogActions sx={{ flexDirection: 'column', alignItems: 'stretch', gap: 1, p: 1.5 }}>
        <Stack direction="row" spacing={1}>
          <TextField
            fullWidth
            multiline
            maxRows={4}
            size="small"
            placeholder={t('ask.placeholder')}
            value={text}
            onChange={(e) => setText(e.target.value.slice(0, 2000))}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                send(text);
              }
            }}
          />
          <Button variant="contained" disabled={!text.trim() || ask.isPending} onClick={() => send(text)}>{t('ask.send')}</Button>
        </Stack>
        <Stack direction="row" justifyContent="space-between">
          <Button size="small" onClick={() => { setTurns([]); setError(''); }} disabled={ask.isPending || turns.length === 0}>{t('ask.clear')}</Button>
          <Button size="small" onClick={onClose}>{t('ask.close')}</Button>
        </Stack>
      </DialogActions>
    </Dialog>
  );
}
