import { useState } from 'react';
import type { Kind } from '../api/types';
import { Icon } from './icons';

function hue(title: string) {
  let h = 0;
  for (const ch of title) h = (h * 31 + (ch.codePointAt(0) ?? 0)) % 360;
  return h;
}

/** Poster image with a calm placeholder when there is none or it fails to load. */
export function Poster({ src, title, kind, className }: { src: string | null; title: string; kind: Kind; className?: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  const show = src && failed !== src;
  return (
    <div className={`poster${className ? ` ${className}` : ''}`}>
      {show ? (
        <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailed(src)} />
      ) : (
        <div className="poster-ph" style={{ ['--ph-hue' as string]: hue(title) }} aria-hidden="true">
          <Icon name={kind === 'movie' ? 'film' : 'tv'} size={22} />
          <span className="poster-ph-title">{title}</span>
        </div>
      )}
    </div>
  );
}
