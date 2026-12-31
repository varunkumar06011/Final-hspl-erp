import { useState } from 'react';
import { Box, ClickAwayListener, Tooltip } from '@mui/material';
import { Flag as FlagIcon, FlagOutlined as FlagOutlinedIcon } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';

export type PaymentFlag = 'GREEN' | 'YELLOW' | 'ORANGE' | 'RED' | 'NONE';
export const FLAG_OPTIONS: PaymentFlag[] = ['GREEN', 'YELLOW', 'ORANGE', 'RED', 'NONE'];
const COLOR: Record<Exclude<PaymentFlag, 'NONE'>, string> = { GREEN: '#2e7d32', YELLOW: '#fdd835', ORANGE: '#fb8c00', RED: '#d32f2f' };

/** The delay flag for a payment; hover (desktop) or tap (phone, iPad) shows how long it is overdue. */
export default function PaymentFlagCell({ flag, overdueDays }: { flag: PaymentFlag | null | undefined; overdueDays: number | null | undefined }) {
  const { t } = useTranslation('pendingPage');
  const [open, setOpen] = useState(false);
  if (!flag) return <>—</>;
  const text = flag === 'GREEN' ? t('flagTip.GREEN') : flag === 'NONE' ? t('flagTip.NONE') : t('flagTip.overdue', { n: overdueDays ?? 0 });
  return (
    <ClickAwayListener onClickAway={() => setOpen(false)}>
      <Tooltip title={text} open={open} onOpen={() => setOpen(true)} onClose={() => setOpen(false)} disableFocusListener={false} arrow>
        <Box
          component="span"
          role="img"
          tabIndex={0}
          aria-label={`${t('paymentFlag')}: ${text}`}
          onClick={() => setOpen((o) => !o)}
          sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, cursor: 'pointer', verticalAlign: 'middle', minWidth: 32, minHeight: 32, justifyContent: 'center' }}
        >
          {flag === 'NONE' ? <FlagOutlinedIcon fontSize="small" sx={{ color: 'text.disabled' }} /> : <FlagIcon fontSize="small" sx={{ color: COLOR[flag] }} />}
        </Box>
      </Tooltip>
    </ClickAwayListener>
  );
}
