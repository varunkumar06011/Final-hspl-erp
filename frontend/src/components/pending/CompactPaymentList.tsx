import { useState, type ReactNode } from 'react';
import {
  Box, Card, IconButton, Link, Paper, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TableSortLabel, Typography, useMediaQuery,
  type Theme,
} from '@mui/material';
import { ExpandLess as ExpandLessIcon, ExpandMore as ExpandMoreIcon } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import { formatCurrency } from '../../utils/enumOptions';
import PaymentFlagCell, { type PaymentFlag } from './PaymentFlagCell';

export interface CompactRow {
  key: string;
  number: string;
  onOpen: () => void;
  vendor: string | null;
  amount: number | null;
  pendingOn: string;
  pendingOnTitle?: string;
  pendingDays: number;
  statusLabel: string;
  flag: PaymentFlag | null;
  overdueDays: number | null;
  /** Primary button(s) for this row. */
  action: ReactNode;
  /** Everything else about the record: shown when the row is expanded. */
  details: ReactNode;
  /** A checkbox or similar, shown in front of the row. */
  lead?: ReactNode;
  highlight?: boolean;
}

interface Props {
  rows: CompactRow[];
  empty: string;
  /** Column ids that can be sorted by clicking the heading, and how. */
  sort?: { by: string; dir: 'asc' | 'desc'; onSort: (id: string) => void; ids: string[] };
  leadHeader?: ReactNode;
  hasLead?: boolean;
}

const dash = '—';

/**
 * The one compact payment table: eight columns on a computer, a stack of cards on a phone or a portrait tablet.
 * Requested By, description, dates, bank reference and history sit in the row's expandable details.
 */
export default function CompactPaymentList({ rows, empty, sort, leadHeader, hasLead }: Props) {
  const { t } = useTranslation('pendingPage');
  const cards = useMediaQuery((th: Theme) => th.breakpoints.down('md'));
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (key: string) => setOpen((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  const days = (n: number) => t('daysCount', { count: n });

  if (rows.length === 0) {
    return <Paper variant="outlined" sx={{ py: 5, textAlign: 'center' }}><Typography color="text.secondary">{empty}</Typography></Paper>;
  }

  if (cards) {
    return (
      <Box sx={{ display: 'grid', gap: 1 }}>
        {rows.map((r) => (
          <Card key={r.key} id={`pending-${r.key}`} variant="outlined" sx={{ p: 1.25, ...(r.highlight ? { outline: '2px solid', outlineColor: 'warning.main' } : null) }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
              {r.lead}
              <Link component="button" type="button" underline="hover" onClick={r.onOpen} sx={{ fontWeight: 700, textAlign: 'left', minWidth: 0 }}>{r.number}</Link>
              <Box sx={{ ml: 'auto', display: 'flex', alignItems: 'center' }}>
                <PaymentFlagCell flag={r.flag} overdueDays={r.overdueDays} />
                <IconButton size="small" aria-label={t('details')} aria-expanded={open.has(r.key)} onClick={() => toggle(r.key)}>
                  {open.has(r.key) ? <ExpandLessIcon /> : <ExpandMoreIcon />}
                </IconButton>
              </Box>
            </Box>
            <Typography variant="body2" sx={{ wordBreak: 'break-word' }}>{r.vendor ?? dash}</Typography>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 1, mt: 0.25 }}>
              <Typography sx={{ fontWeight: 700, whiteSpace: 'nowrap' }}>{r.amount == null ? dash : formatCurrency(r.amount)}</Typography>
              <Typography variant="body2" color="text.secondary" sx={{ textAlign: 'right' }}>{r.statusLabel}</Typography>
            </Box>
            <Typography variant="caption" color="text.secondary" display="block" title={r.pendingOnTitle}>
              {t('pendingOn')}: <b>{r.pendingOn}</b> · {t('pendingDuration')}: {days(r.pendingDays)}
            </Typography>
            <Box sx={{ mt: 0.75, display: 'flex', gap: 0.75, flexWrap: 'wrap' }}>{r.action}</Box>
            {open.has(r.key) && <Box sx={{ mt: 1, pt: 1, borderTop: 1, borderColor: 'divider' }}>{r.details}</Box>}
          </Card>
        ))}
      </Box>
    );
  }

  const head = (id: string, label: string, right?: boolean) => (
    <TableCell align={right ? 'right' : 'left'} sx={{ whiteSpace: 'nowrap', fontWeight: 700, py: 0.75 }}>
      {sort?.ids.includes(id) ? (
        <TableSortLabel active={sort.by === id} direction={sort.by === id ? sort.dir : 'asc'} onClick={() => sort.onSort(id)}>{label}</TableSortLabel>
      ) : label}
    </TableCell>
  );
  const span = 8 + (hasLead ? 1 : 0) + 1;

  return (
    <Paper variant="outlined">
      <TableContainer sx={{ maxHeight: 'calc(100vh - 360px)', minHeight: 160, overflow: 'auto', WebkitOverflowScrolling: 'touch' }}>
        <Table size="small" stickyHeader sx={{ '& td, & th': { px: 0.75 } }}>
          <TableHead>
            <TableRow>
              {hasLead && <TableCell padding="checkbox" sx={{ width: 44 }}>{leadHeader}</TableCell>}
              <TableCell sx={{ width: 40 }} />
              {head('flag', t('paymentFlag'))}
              {head('number', t('reference'))}
              {head('vendor', t('vendor'))}
              {head('amount', t('amount'), true)}
              {head('pendingOn', t('pendingOn'))}
              {head('pendingDays', t('pendingDuration'))}
              {head('status', t('paymentProcess'))}
              {head('action', t('action'))}
            </TableRow>
          </TableHead>
          <TableBody>
            {rows.map((r) => (
              <RowGroup key={r.key} r={r} open={open.has(r.key)} toggle={() => toggle(r.key)} hasLead={!!hasLead} span={span} days={days} />
            ))}
          </TableBody>
        </Table>
      </TableContainer>
    </Paper>
  );
}

function RowGroup({ r, open, toggle, hasLead, span, days }: { r: CompactRow; open: boolean; toggle: () => void; hasLead: boolean; span: number; days: (n: number) => string }) {
  const { t } = useTranslation('pendingPage');
  return (
    <>
      <TableRow id={`pending-${r.key}`} hover selected={r.highlight} sx={{ '& > td': { borderBottom: open ? 0 : undefined } }}>
        {hasLead && <TableCell padding="checkbox">{r.lead}</TableCell>}
        <TableCell padding="none">
          <IconButton size="small" aria-label={t('details')} aria-expanded={open} onClick={toggle}>{open ? <ExpandLessIcon fontSize="small" /> : <ExpandMoreIcon fontSize="small" />}</IconButton>
        </TableCell>
        <TableCell><PaymentFlagCell flag={r.flag} overdueDays={r.overdueDays} /></TableCell>
        <TableCell sx={{ whiteSpace: 'nowrap' }}>
          <Link component="button" type="button" underline="hover" onClick={r.onOpen} sx={{ fontWeight: 700 }}>{r.number}</Link>
        </TableCell>
        <TableCell title={r.vendor ?? ''} sx={{ maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.vendor ?? dash}</TableCell>
        <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>{r.amount == null ? dash : formatCurrency(r.amount)}</TableCell>
        <TableCell title={r.pendingOnTitle} sx={{ fontWeight: 600, maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.pendingOn}</TableCell>
        <TableCell sx={{ whiteSpace: 'nowrap' }}>{days(r.pendingDays)}</TableCell>
        <TableCell sx={{ whiteSpace: 'nowrap' }}>{r.statusLabel}</TableCell>
        <TableCell sx={{ maxWidth: 230 }}><Box sx={{ display: 'flex', gap: 0.75, alignItems: 'center', flexWrap: 'wrap' }}>{r.action}</Box></TableCell>
      </TableRow>
      {open && (
        <TableRow>
          <TableCell colSpan={span} sx={{ bgcolor: 'action.hover', py: 1.5, whiteSpace: 'normal' }}>{r.details}</TableCell>
        </TableRow>
      )}
    </>
  );
}
