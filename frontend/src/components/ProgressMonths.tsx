import { Accordion, AccordionDetails, AccordionSummary, Box, Stack, Typography } from '@mui/material';
import { ExpandMore as ExpandIcon, WarningAmber as MissedIcon } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import { dateLocale } from '../i18n';
import type { ProgressMonth } from '../utils/constructionProgress';
import DayPhotos from './DayPhotos';

const format = (day: string, options: Intl.DateTimeFormatOptions) =>
  new Date(`${day}T00:00:00`).toLocaleDateString(dateLocale(), options);

/** Daily progress month by month. Only the latest month starts open, so older photos load on request. */
export default function ProgressMonths({ months }: { months: ProgressMonth[] }) {
  const { t } = useTranslation('progress');
  return (
    <>
      {months.map(({ month, rows, updated, missed }, i) => (
        <Accordion
          key={month}
          defaultExpanded={i === 0}
          disableGutters
          elevation={0}
          TransitionProps={{ unmountOnExit: true }}
          sx={{ bgcolor: 'transparent', borderTop: 1, borderColor: 'divider', '&:before': { display: 'none' } }}
        >
          <AccordionSummary expandIcon={<ExpandIcon />} sx={{ px: 0 }}>
            <Box sx={{ display: 'flex', flexWrap: 'wrap', columnGap: 2, alignItems: 'baseline' }}>
              <Typography fontWeight={600}>{format(`${month}-01`, { month: 'long', year: 'numeric' })}</Typography>
              <Typography variant="body2" color="text.secondary">{t('monthUpdated', { count: updated })}</Typography>
              {missed > 0 && (
                <Typography variant="body2" color="warning.main">{t('monthMissed', { count: missed })}</Typography>
              )}
            </Box>
          </AccordionSummary>
          <AccordionDetails sx={{ px: 0, pt: 0 }}>
            {rows.map(({ day, entry }) => (
              <Box
                key={day}
                sx={{
                  display: 'flex',
                  flexDirection: { xs: 'column', sm: 'row' },
                  gap: { xs: 0.25, sm: 2 },
                  py: entry ? 1.25 : 0.75,
                  borderTop: 1,
                  borderColor: 'divider',
                }}
              >
                <Typography fontWeight={entry ? 600 : 400} sx={{ width: { sm: 130 }, flexShrink: 0 }}>
                  {format(day, { weekday: 'short', day: 'numeric', month: 'short' })}
                </Typography>
                {entry ? (
                  <Box sx={{ minWidth: 0 }}>
                    {entry.works.map((work) => (
                      <Typography key={work}>{work}</Typography>
                    ))}
                    {entry.by.length > 0 && (
                      <Typography variant="caption" color="text.secondary">
                        {t('postedBy', { names: entry.by.join(', ') })}
                      </Typography>
                    )}
                    <DayPhotos photos={entry.photos} />
                  </Box>
                ) : (
                  <Stack direction="row" spacing={0.5} alignItems="center" sx={{ color: 'warning.main' }}>
                    <MissedIcon fontSize="small" />
                    <Typography variant="body2">{t('noUpdate')}</Typography>
                  </Stack>
                )}
              </Box>
            ))}
          </AccordionDetails>
        </Accordion>
      ))}
    </>
  );
}
