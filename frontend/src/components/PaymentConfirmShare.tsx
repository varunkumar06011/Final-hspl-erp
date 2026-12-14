import { useState } from 'react';
import { IconButton } from '@mui/material';
import WhatsAppIcon from '@mui/icons-material/WhatsApp';
import { useTranslation } from 'react-i18next';
import PaymentConfirmDialog from './PaymentConfirmDialog';

/**
 * WhatsApp button of a payment row: opens the "payment done" send window.
 * `onShared` fires when that window is closed after a send, so the page can offer to record the voucher.
 */
export default function PaymentConfirmShare({
  paymentId,
  onShared,
}: {
  paymentId: string;
  onShared?: (c: { status: string }) => void;
}) {
  const { t } = useTranslation('payments');
  const [open, setOpen] = useState(false);
  return (
    <>
      <IconButton size="small" sx={{ color: '#25D366' }} onClick={() => setOpen(true)} title={t('shareOnWhatsapp')}>
        <WhatsAppIcon fontSize="small" />
      </IconButton>
      {open && (
        <PaymentConfirmDialog
          paymentIds={[paymentId]}
          onClose={(sent) => {
            setOpen(false);
            if (sent) onShared?.(sent);
          }}
        />
      )}
    </>
  );
}
