import { FormControl, InputLabel, MenuItem, Select } from '@mui/material';
import { useTranslation } from 'react-i18next';
import type { Stage } from '../utils/progressStages';

interface Props {
  stages: Stage[];
  stageId: string;
  itemId: string;
  onChange: (next: { stageId: string; itemId: string }) => void;
  disabled?: boolean;
  /** Label of the empty choice ("not sorted yet"). */
  emptyLabel: string;
}

/** Stage, then (optionally) one of its work items. Empty stage = not filed anywhere. */
export default function StageItemPicker({ stages, stageId, itemId, onChange, disabled, emptyLabel }: Props) {
  const { t } = useTranslation('progress');
  const items = stages.find((s) => s.id === stageId)?.items ?? [];
  return (
    <>
      <FormControl size="small" fullWidth disabled={disabled}>
        <InputLabel shrink>{t('stage')}</InputLabel>
        <Select
          native={false}
          displayEmpty
          notched
          label={t('stage')}
          value={stageId}
          onChange={(e) => onChange({ stageId: e.target.value, itemId: '' })}
        >
          <MenuItem value="">{emptyLabel}</MenuItem>
          {stages.map((s) => (
            <MenuItem key={s.id} value={s.id}>{s.name}</MenuItem>
          ))}
        </Select>
      </FormControl>
      {stageId && (
        <FormControl size="small" fullWidth disabled={disabled}>
          <InputLabel shrink>{t('workItem')}</InputLabel>
          <Select
            displayEmpty
            notched
            label={t('workItem')}
            value={itemId}
            onChange={(e) => onChange({ stageId, itemId: e.target.value })}
          >
            <MenuItem value="">{t('wholeStage')}</MenuItem>
            {items.map((it) => (
              <MenuItem key={it.id} value={it.id}>{it.name}</MenuItem>
            ))}
          </Select>
        </FormControl>
      )}
    </>
  );
}
