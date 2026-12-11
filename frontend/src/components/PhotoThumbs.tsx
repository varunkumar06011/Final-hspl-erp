import { useEffect, useMemo } from 'react';
import { Box, IconButton } from '@mui/material';
import { Close as CloseIcon } from '@mui/icons-material';

/** Small previews of photos waiting to be uploaded, each with a remove button. */
export default function PhotoThumbs({
  files,
  onRemove,
  removeLabel,
  disabled,
}: {
  files: File[];
  onRemove: (file: File) => void;
  removeLabel: string;
  disabled?: boolean;
}) {
  const previews = useMemo(() => files.map((file) => ({ file, url: URL.createObjectURL(file) })), [files]);
  useEffect(() => () => previews.forEach((p) => URL.revokeObjectURL(p.url)), [previews]);

  if (files.length === 0) return null;
  return (
    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1 }}>
      {previews.map(({ file, url }) => (
        <Box key={url} sx={{ position: 'relative' }}>
          <Box
            component="img"
            src={url}
            alt={file.name}
            sx={{ width: 72, height: 72, objectFit: 'cover', borderRadius: 1, border: '1px solid', borderColor: 'divider', display: 'block' }}
          />
          <IconButton
            size="small"
            aria-label={removeLabel}
            disabled={disabled}
            onClick={() => onRemove(file)}
            sx={{ position: 'absolute', top: -8, right: -8, bgcolor: 'background.paper', boxShadow: 1, p: 0.25 }}
          >
            <CloseIcon fontSize="small" />
          </IconButton>
        </Box>
      ))}
    </Box>
  );
}
