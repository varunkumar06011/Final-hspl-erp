import { useEffect, useRef, useState } from 'react';
import { Box, type SxProps, type Theme } from '@mui/material';
import { ImageOutlined as PlaceholderIcon } from '@mui/icons-material';
import api from '../config/api';

// Small thumbnails are kept for the session so scrolling back never fetches them again.
const cache = new Map<string, string>();

/**
 * Thumbnail of an authenticated image endpoint, fetched only when it scrolls into view
 * (lazy loading); the endpoint needs the bearer token, so a plain <img src> cannot be used.
 */
export default function AuthThumb({ path, alt, sx }: { path: string; alt: string; sx?: SxProps<Theme> }) {
  const ref = useRef<HTMLDivElement>(null);
  const [url, setUrl] = useState<string | null>(cache.get(path) ?? null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (url || failed) return;
    const el = ref.current;
    if (!el) return;
    let cancelled = false;
    const load = () => {
      api
        .get(path, { responseType: 'blob' })
        .then((res) => {
          const objectUrl = URL.createObjectURL(res.data);
          cache.set(path, objectUrl);
          if (!cancelled) setUrl(objectUrl);
        })
        .catch(() => !cancelled && setFailed(true));
    };
    if (typeof IntersectionObserver === 'undefined') {
      load();
      return () => { cancelled = true; };
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect();
          load();
        }
      },
      { rootMargin: '200px' },
    );
    io.observe(el);
    return () => {
      cancelled = true;
      io.disconnect();
    };
  }, [path, url, failed]);

  return (
    <Box
      ref={ref}
      sx={{ width: 64, height: 64, borderRadius: 1, bgcolor: 'action.hover', overflow: 'hidden', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, ...sx }}
    >
      {url ? (
        <Box component="img" src={url} alt={alt} loading="lazy" sx={{ width: '100%', height: '100%', objectFit: 'cover' }} />
      ) : (
        <PlaceholderIcon color="disabled" />
      )}
    </Box>
  );
}
