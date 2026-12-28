import { useQuery } from '@tanstack/react-query';
import { Box, CircularProgress, Paper, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import { GRID_COLUMNS } from '@hospital-erp/shared';
import api from '../../config/api';

interface Cell {
  total: number;
  done: number;
  inProgress: number;
  late: number;
}
interface Row {
  floor: string;
  name: string;
  cells: Record<(typeof GRID_COLUMNS)[number], Cell>;
}

const colorOf = (c: Cell): string => (c.total === 0 ? 'action.hover' : c.late > 0 ? 'error.light' : c.done === c.total ? 'success.light' : c.inProgress > 0 || c.done > 0 ? 'warning.light' : 'background.paper');

/** Floors against slab, walls, services, ceiling and finishes: done / total, red when something is late. */
export default function FloorGrid() {
  const { t } = useTranslation('sitePlan');
  const q = useQuery({ queryKey: ['/site-plan/grid'], queryFn: async () => (await api.get('/site-plan/grid')).data.data as Row[] });
  if (q.isLoading) return <CircularProgress size={22} />;
  return (
    <Box>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{t('grid.help')}</Typography>
      <Paper variant="outlined" sx={{ overflowX: 'auto' }}>
        <Box sx={{ display: 'grid', gridTemplateColumns: `minmax(90px,1.2fr) repeat(${GRID_COLUMNS.length}, minmax(64px,1fr))`, minWidth: 440 }}>
          <Box sx={{ p: 1, fontWeight: 700 }}>{t('grid.floor')}</Box>
          {GRID_COLUMNS.map((c) => (
            <Box key={c} sx={{ p: 1, fontWeight: 700, textAlign: 'center' }}>{t(`grid.${c}`)}</Box>
          ))}
          {(q.data ?? []).map((r) => (
            <Box key={r.floor} sx={{ display: 'contents' }}>
              <Box sx={{ p: 1, borderTop: '1px solid', borderColor: 'divider', fontWeight: 600 }}>{r.name}</Box>
              {GRID_COLUMNS.map((c) => {
                const cell = r.cells[c];
                return (
                  <Box key={c} sx={{ p: 1, textAlign: 'center', borderTop: '1px solid', borderLeft: '1px solid', borderColor: 'divider', bgcolor: colorOf(cell) }}>
                    {cell.total === 0 ? t('grid.none') : `${cell.done}/${cell.total}`}
                    {cell.late > 0 && <Typography variant="caption" color="error.dark" display="block">{t('grid.late', { count: cell.late })}</Typography>}
                  </Box>
                );
              })}
            </Box>
          ))}
        </Box>
      </Paper>
    </Box>
  );
}
