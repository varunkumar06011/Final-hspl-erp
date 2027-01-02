import { useMemo, useRef, useState, type MouseEvent } from 'react';
import {
  Avatar,
  Box,
  Button,
  Chip,
  CircularProgress,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  List,
  ListItemButton,
  ListItemText,
  Paper,
  Popper,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import {
  ChatBubbleOutline as CommentIcon,
  Delete as DeleteIcon,
  Edit as EditIcon,
  Reply as ReplyIcon,
  Send as SendIcon,
} from '@mui/icons-material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isInvestorRole } from '@hospital-erp/shared';
import api, { extractErrorMessage } from '../config/api';
import { insertRow, patchRow, pendingProps, useOptimistic } from '../utils/optimistic';
import i18n, { dateLocale } from '../i18n';
import { useAuthStore } from '../stores/authStore';
import ResponsiveDialog from './ResponsiveDialog';

import { useTranslation } from 'react-i18next';
export interface CommentMention {
  id: string;
  name: string;
}

export interface CommentRow {
  id: string;
  entityType: string;
  entityId: string;
  entityLabel: string | null;
  url: string | null;
  parentId?: string | null;
  decision?: 'APPROVED' | 'REJECTED' | null;
  body: string;
  mentions: CommentMention[];
  createdAt: string;
  editedAt?: string | null;
  editNote?: string | null;
  deletedAt?: string | null;
  deletedByName?: string | null;
  author: { id: string; name: string; role: string };
}

interface MentionUser {
  id: string;
  name: string;
  role: string;
}

export function roleLabel(role: unknown): string {
  return String(role ?? '')
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/(^|\s)\w/g, (c) => c.toUpperCase());
}

export function timeAgo(iso: string): string {
  const diffMin = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (diffMin < 1) return i18n.t('comments:justNow');
  if (diffMin < 60) return i18n.t('comments:minAgo', { n: diffMin });
  const hr = Math.floor(diffMin / 60);
  if (hr < 24) return i18n.t('comments:hrAgo', { n: hr });
  return new Date(iso).toLocaleString(dateLocale(), {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Renders comment text with tagged `@Name` parts highlighted. */
export function CommentBody({ body, mentions }: { body: string; mentions: CommentMention[] }) {
  const parts = useMemo(() => {
    const names = mentions.map((m) => m.name).filter(Boolean);
    if (names.length === 0) return [body];
    const escaped = names
      .sort((a, b) => b.length - a.length)
      .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return body.split(new RegExp(`(@(?:${escaped.join('|')}))`, 'g'));
  }, [body, mentions]);

  return (
    <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
      {parts.map((p, i) =>
        p.startsWith('@') && mentions.some((m) => `@${m.name}` === p) ? (
          <Box key={i} component="span" sx={{ color: 'primary.main', fontWeight: 600 }}>
            {p}
          </Box>
        ) : (
          <span key={i}>{p}</span>
        ),
      )}
    </Typography>
  );
}

/** Comment text, or the "deleted by" placeholder; adds an "edited" note when edited. */
export function CommentContent({ comment }: { comment: CommentRow }) {
  const { t: tr } = useTranslation('comments');
  if (comment.deletedAt) {
    return (
      <Typography variant="body2" color="text.secondary" sx={{ fontStyle: 'italic' }}>
        {tr('deletedBy', { name: comment.deletedByName ?? '' })}
      </Typography>
    );
  }
  return (
    <>
      {comment.decision && (
        <Chip
          size="small"
          color={comment.decision === 'APPROVED' ? 'success' : 'error'}
          label={tr(comment.decision === 'APPROVED' ? 'approved' : 'rejected')}
          sx={{ height: 18, fontSize: '0.65rem', mb: 0.5 }}
        />
      )}
      <CommentBody body={comment.body} mentions={comment.mentions ?? []} />
      {comment.editedAt && (
        <Typography variant="caption" color="text.secondary" component="div">
          {tr('editedBy', { name: comment.author.name, time: timeAgo(comment.editedAt) })}
        </Typography>
      )}
      {comment.editedAt && comment.editNote && (
        <Typography variant="caption" color="text.secondary" component="div" sx={{ fontStyle: 'italic', overflowWrap: 'anywhere' }}>
          {tr('editNoteShown', { note: comment.editNote })}
        </Typography>
      )}
    </>
  );
}

interface CommentsButtonProps {
  entityType: string;
  entityId: string | null | undefined;
  /** Shown in the comments module and notifications, e.g. "PO-0012". */
  entityLabel?: string;
  /** Route of the page holding the record — where a notification click lands. */
  url?: string;
  size?: 'small' | 'medium';
  /** Show a text button ("Comments") instead of the bare icon, e.g. in a card's action row. */
  labelled?: boolean;
}

/**
 * Comment icon for any record. Opens a thread where anyone can comment and
 * tag people by typing @. Tagged users alone are notified; with no tag,
 * everyone is.
 */
export default function CommentsButton({
  entityType,
  entityId,
  entityLabel,
  url,
  size = 'small',
  labelled = false,
}: CommentsButtonProps) {
  const { t: tr } = useTranslation('comments');
  const [open, setOpen] = useState(false);
  const investor = useAuthStore((s) => isInvestorRole(s.user?.role));
  if (!entityId || investor) return null;
  const onOpen = (e: MouseEvent) => {
    e.stopPropagation();
    setOpen(true);
  };
  return (
    <>
      {labelled ? (
        <Button
          size="small"
          variant="outlined"
          startIcon={<CommentIcon />}
          onClick={onOpen}
        >
          {tr('comments')}
        </Button>
      ) : (
        <Tooltip title={tr('comments')}>
          <IconButton size={size} sx={{ p: { xs: 1, sm: 0.5 } }} onClick={onOpen}>
            <CommentIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      )}
      {open && (
        <CommentsDialog
          entityType={entityType}
          entityId={entityId}
          entityLabel={entityLabel}
          url={url}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function CommentsDialog({
  entityType,
  entityId,
  entityLabel,
  url,
  onClose,
}: {
  entityType: string;
  entityId: string;
  entityLabel?: string;
  url?: string;
  onClose: () => void;
}) {
  const { t: tr } = useTranslation('comments');
  const queryClient = useQueryClient();
  const me = useAuthStore((s) => s.user);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [text, setText] = useState('');
  // Edits only: what the author changed. Required before an edit can be saved.
  const [editNote, setEditNote] = useState('');
  const [caret, setCaret] = useState(0);
  const [tagged, setTagged] = useState<Record<string, MentionUser>>({});
  const [pickerIndex, setPickerIndex] = useState(0);
  const [error, setError] = useState('');
  // When set, the composer is editing this comment instead of posting a new one.
  const [editingId, setEditingId] = useState<string | null>(null);
  // When set, the next post is a reply to this (top-level) comment.
  const [replyTo, setReplyTo] = useState<CommentRow | null>(null);

  const { data: comments, isLoading } = useQuery<CommentRow[]>({
    queryKey: ['comments', entityType, entityId],
    queryFn: async () => {
      const res = await api.get('/comments', { params: { entityType, entityId } });
      return res.data?.data ?? [];
    },
  });

  const { data: users = [] } = useQuery<MentionUser[]>({
    queryKey: ['comments', 'users'],
    queryFn: async () => (await api.get('/comments/users')).data?.data ?? [],
    staleTime: 5 * 60_000,
  });

  // The "@query" being typed just before the caret (@ must start a word).
  const activeMention = useMemo(() => {
    const before = text.slice(0, caret);
    const at = before.lastIndexOf('@');
    if (at < 0) return null;
    if (at > 0 && !/\s/.test(before[at - 1])) return null;
    const query = before.slice(at + 1);
    if (query.length > 30 || query.includes('\n')) return null;
    return { start: at, query };
  }, [text, caret]);

  const suggestions = useMemo(() => {
    if (!activeMention) return [];
    const q = activeMention.query.toLowerCase();
    // Everyone is taggable: no cap on the list (the popup scrolls).
    return users.filter((u) => u.id !== me?.id && u.name.toLowerCase().includes(q));
  }, [activeMention, users, me?.id]);

  const pickUser = (u: MentionUser) => {
    if (!activeMention) return;
    const next = `${text.slice(0, activeMention.start)}@${u.name} ${text.slice(caret)}`;
    const newCaret = activeMention.start + u.name.length + 2;
    setText(next);
    setCaret(newCaret);
    setTagged((prev) => ({ ...prev, [u.id]: u }));
    setPickerIndex(0);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(newCaret, newCaret);
    });
  };

  const resetComposer = () => {
    setText('');
    setEditNote('');
    setTagged({});
    setEditingId(null);
    setReplyTo(null);
    setError('');
  };

  const startReply = (c: CommentRow) => {
    setEditingId(null);
    setReplyTo(c);
    setText('');
    setTagged({});
    setError('');
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const startEdit = (c: CommentRow) => {
    setReplyTo(null);
    setEditingId(c.id);
    setText(c.body);
    setEditNote('');
    setCaret(c.body.length);
    setTagged(
      Object.fromEntries((c.mentions ?? []).map((m) => [m.id, { id: m.id, name: m.name, role: '' }])),
    );
    setError('');
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const { apply, undo, restore } = useOptimistic();
  const commentsKey = ['comments', entityType, entityId];

  // The comment shows at once and the composer clears; a refused post puts the draft back.
  interface PostVars {
    editingId: string | null;
    body: string;
    editNote: string;
    mentionIds: string[];
    draft: {
      text: string;
      editNote: string;
      tagged: Record<string, MentionUser>;
      replyTo: CommentRow | null;
    };
  }
  const postMutation = useMutation({
    mutationFn: async ({ editingId: id, body, editNote: note, mentionIds, draft }: PostVars) => {
      if (id) {
        await api.patch(`/comments/${id}`, { body, editNote: note, mentionIds });
        return;
      }
      // A reply stays on the record of the comment it answers (it may come from another stage).
      const target = draft.replyTo ?? { entityType, entityId, entityLabel, url };
      await api.post('/comments', {
        entityType: target.entityType,
        entityId: target.entityId,
        entityLabel: target.entityLabel ?? undefined,
        url: target.url ?? undefined,
        body,
        mentionIds,
        parentId: draft.replyTo?.id,
      });
    },
    onMutate: ({ editingId: id, body, editNote: note, draft }) => {
      resetComposer();
      return apply(
        commentsKey,
        id
          ? patchRow(id, { body, editNote: note, editedAt: new Date().toISOString() })
          : insertRow(
              {
                entityType,
                entityId,
                body,
                mentions: [],
                parentId: draft.replyTo?.id ?? null,
                author: { id: me?.id ?? '', name: me?.name ?? '', role: me?.role ?? '' },
              },
              'end',
            ),
      );
    },
    onError: (err, { editingId: id, draft }, snapshot) => {
      restore(snapshot);
      setText(draft.text);
      setEditNote(draft.editNote);
      setTagged(draft.tagged);
      setEditingId(id);
      setReplyTo(draft.replyTo);
      setError(extractErrorMessage(err));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['comments'] });
    },
  });
  // An edit needs a description of what changed; without it nothing is saved.
  const editReady = !editingId || editNote.trim().length > 0;
  const submitComment = () => {
    if (!editReady) return;
    // Only tags whose @Name is still in the text count.
    const mentionIds = Object.values(tagged)
      .filter((u) => text.includes(`@${u.name}`))
      .map((u) => u.id);
    postMutation.mutate({
      editingId,
      body: text.trim(),
      editNote: editNote.trim(),
      mentionIds,
      draft: { text, editNote, tagged, replyTo },
    });
  };

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      await api.delete(`/comments/${id}`);
    },
    onMutate: (id) => {
      if (id === editingId) resetComposer();
      return apply(commentsKey, patchRow(id, { deletedAt: new Date().toISOString(), deletedByName: me?.name ?? null }));
    },
    onError: (err, _id, snapshot) => {
      undo(snapshot, err);
      setError(extractErrorMessage(err));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['comments'] });
    },
  });

  // Top-level comments oldest first, each with its replies underneath.
  const threads = useMemo(() => {
    const all = comments ?? [];
    const ids = new Set(all.map((c) => c.id));
    const roots = all.filter((c) => !c.parentId || !ids.has(c.parentId));
    return roots.map((root) => ({
      root,
      replies: all.filter((c) => c.parentId === root.id),
    }));
  }, [comments]);

  const canDelete = (c: CommentRow) =>
    !c.deletedAt && (c.author.id === me?.id || String(me?.role ?? '').startsWith('ADMIN'));
  const canEdit = (c: CommentRow) => !c.deletedAt && c.author.id === me?.id;

  const renderComment = (c: CommentRow, isReply: boolean) => (
    <Box key={c.id} {...pendingProps(c)} sx={{ display: 'flex', gap: 1.25 }}>
      <Avatar sx={{ width: isReply ? 24 : 30, height: isReply ? 24 : 30, fontSize: isReply ? 12 : 14 }}>
        {c.author.name.charAt(0).toUpperCase()}
      </Avatar>
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
          <Typography variant="subtitle2">{c.author.name}</Typography>
          <Chip size="small" label={roleLabel(c.author.role)} sx={{ height: 18, fontSize: '0.65rem' }} />
          <Typography variant="caption" color="text.secondary">
            {timeAgo(c.createdAt)}
          </Typography>
          {/* Procurement chain: a comment written on another stage (MPR, quotation, PO...) shows its source. */}
          {c.entityId !== entityId && (
            <Chip
              size="small"
              variant="outlined"
              color="primary"
              label={c.entityLabel || c.entityType.replace(/_/g, ' ').toLowerCase()}
              sx={{ height: 18, fontSize: '0.65rem' }}
            />
          )}
          <Box sx={{ ml: 'auto', display: 'flex' }}>
            {!isReply && !c.deletedAt && (
              <Tooltip title={tr('reply')}>
                <IconButton size="small" onClick={() => startReply(c)}>
                  <ReplyIcon sx={{ fontSize: 16 }} />
                </IconButton>
              </Tooltip>
            )}
            {canEdit(c) && (
              <Tooltip title={tr('edit')}>
                <IconButton size="small" onClick={() => startEdit(c)}>
                  <EditIcon sx={{ fontSize: 16 }} />
                </IconButton>
              </Tooltip>
            )}
            {canDelete(c) && (
              <Tooltip title={tr('delete')}>
                <IconButton
                  size="small"
                  onClick={() => {
                    if (window.confirm(tr('confirmDelete'))) deleteMutation.mutate(c.id);
                  }}
                  disabled={deleteMutation.isPending}
                >
                  <DeleteIcon sx={{ fontSize: 16 }} />
                </IconButton>
              </Tooltip>
            )}
          </Box>
        </Box>
        <CommentContent comment={c} />
      </Box>
    </Box>
  );

  return (
    <ResponsiveDialog open onClose={onClose} maxWidth="sm" fullWidth data-edit-keep>
      <DialogTitle>{tr('comments')}{entityLabel ? ` — ${entityLabel}` : ''}</DialogTitle>
      <DialogContent dividers sx={{ minHeight: 200 }}>
        {isLoading ? (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}>
            <CircularProgress size={24} />
          </Box>
        ) : (comments ?? []).length === 0 ? (
          <Typography variant="body2" color="text.secondary" sx={{ py: 3, textAlign: 'center' }}>
            {tr('none')}
          </Typography>
        ) : (
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
            {threads.map(({ root, replies }) => (
              <Box key={root.id}>
                {renderComment(root, false)}
                {replies.length > 0 && (
                  <Box
                    sx={{
                      ml: 2,
                      mt: 1,
                      pl: 1.5,
                      borderLeft: 2,
                      borderColor: 'divider',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 1.25,
                    }}
                  >
                    {replies.map((r) => renderComment(r, true))}
                  </Box>
                )}
              </Box>
            ))}
          </Box>
        )}
        {error && (
          <Typography variant="caption" color="error" sx={{ display: 'block', mt: 1 }}>
            {error}
          </Typography>
        )}
      </DialogContent>
      <DialogActions sx={{ alignItems: { xs: "stretch", sm: "flex-end" }, flexDirection: { xs: "column", sm: "row" }, px: 2, py: 1.5, gap: 1, pb: { xs: "calc(12px + env(safe-area-inset-bottom))", sm: 1.5 } }}>
        <Box sx={{ flex: 1 }}>
          {replyTo && !editingId && (
            <Box sx={{ display: 'flex', alignItems: 'center', mb: 0.5 }}>
              <Typography variant="caption" color="primary" sx={{ fontWeight: 600 }}>
                {tr('replyingTo', { name: replyTo.author.name })}
              </Typography>
              <Button size="small" sx={{ ml: 'auto' }} onClick={resetComposer}>
                {tr('cancel')}
              </Button>
            </Box>
          )}
          {editingId && (
            <Box sx={{ display: 'flex', alignItems: 'center', mb: 0.5 }}>
              <Typography variant="caption" color="primary" sx={{ fontWeight: 600 }}>
                {tr('editingComment')}
              </Typography>
              <Button size="small" sx={{ ml: 'auto' }} onClick={resetComposer}>
                {tr('cancel')}
              </Button>
            </Box>
          )}
          {editingId && (
            <TextField
              fullWidth
              required
              size="small"
              sx={{ mb: 1, "& .MuiInputBase-input": { fontSize: { xs: 16, sm: "0.875rem" } } }}
              value={editNote}
              label={tr('editNoteLabel')}
              placeholder={tr('editNotePlaceholder')}
              helperText={tr('editNoteHelp')}
              inputProps={{ maxLength: 500 }}
              onChange={(e) => setEditNote(e.target.value)}
            />
          )}
          <TextField
            fullWidth
            multiline
            inputProps={{ enterKeyHint: "send" }}
            sx={{ "& .MuiInputBase-input": { fontSize: { xs: 16, sm: "0.875rem" } } }}
            minRows={2}
            maxRows={6}
            size="small"
            inputRef={inputRef}
            value={text}
            placeholder={tr('placeholder')}
            onChange={(e) => {
              setText(e.target.value);
              setCaret(e.target.selectionStart ?? e.target.value.length);
              setPickerIndex(0);
            }}
            onSelect={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
            onKeyDown={(e) => {
              if (suggestions.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setPickerIndex((i) => (i + 1) % suggestions.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setPickerIndex((i) => (i - 1 + suggestions.length) % suggestions.length);
                  return;
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault();
                  pickUser(suggestions[pickerIndex] ?? suggestions[0]);
                  return;
                }
                if (e.key === 'Escape') {
                  e.stopPropagation();
                }
              }
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && text.trim() && editReady) {
                e.preventDefault();
                submitComment();
              }
            }}
          />
          <Popper
            open={suggestions.length > 0}
            anchorEl={inputRef.current}
            placement="top-start"
            style={{ zIndex: 1500 }}
          >
            <Paper elevation={6} sx={{ minWidth: 220, maxHeight: 240, overflow: 'auto' }}>
              <List dense disablePadding>
                {suggestions.map((u, i) => (
                  <ListItemButton
                    key={u.id}
                    ref={i === pickerIndex ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined}
                    selected={i === pickerIndex}
                    onMouseDown={(e) => {
                      e.preventDefault(); // keep textarea focus
                      pickUser(u);
                    }}
                  >
                    <ListItemText primary={u.name} secondary={roleLabel(u.role)} />
                  </ListItemButton>
                ))}
              </List>
            </Paper>
          </Popper>
        </Box>
        <Button
          variant="contained"
          endIcon={<SendIcon />}
          size="large"
          disabled={!text.trim() || !editReady || postMutation.isPending}
          onClick={submitComment}
        >
          {editingId ? tr('save') : replyTo ? tr('reply') : tr('post')}
        </Button>
      </DialogActions>
    </ResponsiveDialog>
  );
}
