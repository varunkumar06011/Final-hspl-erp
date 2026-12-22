import { useState } from 'react';
import { Box, Button, FormControlLabel, Switch, Typography } from '@mui/material';
import { VolumeUp as VolumeIcon } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import { isReminderSoundOn, ring, setReminderSoundOn } from '../utils/reminderSound';

/** Settings → notifications: turn the reminder ringing sound on/off for this device, and test it. */
export default function ReminderSoundSetting() {
  const { t } = useTranslation('reminders');
  const [on, setOn] = useState(isReminderSoundOn());
  return (
    <Box sx={{ mt: 2 }}>
      <Typography variant="subtitle2" gutterBottom>{t('soundTitle')}</Typography>
      <FormControlLabel
        control={<Switch checked={on} onChange={(e) => { setOn(e.target.checked); setReminderSoundOn(e.target.checked); }} />}
        label={t('soundLabel')}
      />
      <Box>
        <Button size="small" variant="outlined" startIcon={<VolumeIcon />} onClick={() => void ring(true)}>{t('soundTest')}</Button>
      </Box>
      <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>{t('soundNote')}</Typography>
    </Box>
  );
}
