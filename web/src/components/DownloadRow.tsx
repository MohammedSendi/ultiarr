import { useState } from 'react';
import { api } from '../api/client';
import type { Download } from '../api/types';
import { formatEta, formatSize, formatSpeed, pct } from '../lib/format';
import { DOWNLOAD_STATE } from '../lib/labels';
import { invalidate, setQueryData } from '../lib/query';
import { Link } from '../lib/router';
import { errorText, toast } from '../lib/toast';
import { Chip, confirmDialog, IconButton, ProgressBar } from './ui';

export const DOWNLOADS_KEY = 'downloads';
type DownloadsData = { downloads: Download[]; error?: string };

export function DownloadRow({ d, showTitle = true }: { d: Download; showTitle?: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);
  const st = DOWNLOAD_STATE[d.state];
  const active = d.state === 'downloading' || d.state === 'stalled' || d.state === 'checking';
  const canPause = d.state === 'downloading' || d.state === 'stalled' || d.state === 'checking';
  const canResume = d.state === 'paused';
  const canReplace = d.state !== 'imported' && d.state !== 'seeding' && d.state !== 'importing';

  const run = async (action: 'pause' | 'resume' | 'remove' | 'replace') => {
    if (action === 'remove') {
      const { ok } = await confirmDialog({
        title: 'Remove this download?',
        body: (
          <>
            <strong>{d.mediaTitle}</strong> ({d.covers}) will stop downloading and what has arrived so far is deleted. Files already in your library are
            not touched.
          </>
        ),
        confirmLabel: 'Remove download',
        danger: true,
      });
      if (!ok) return;
    }
    if (action === 'replace') {
      const { ok } = await confirmDialog({
        title: 'Find a different copy?',
        body: (
          <>
            This copy of <strong>{d.mediaTitle}</strong> will be dropped and never used again, and ultiarr will look for another one.
          </>
        ),
        confirmLabel: 'Find another copy',
      });
      if (!ok) return;
    }
    setBusy(action);
    // Pause and resume are safe to show straight away.
    const undo =
      action === 'pause' || action === 'resume'
        ? setQueryData<DownloadsData>(DOWNLOADS_KEY, (prev) => ({
            ...prev,
            downloads: prev.downloads.map((x) => (x.id === d.id ? { ...x, state: action === 'pause' ? 'paused' : 'downloading', speed: action === 'pause' ? 0 : x.speed, eta: action === 'pause' ? null : x.eta } : x)),
          }))
        : () => {};
    try {
      await api.downloadAction(d.id, action);
      if (action === 'remove') toast.ok(`Removed the download for ${d.mediaTitle}`);
      if (action === 'replace') toast.ok(`Looking for another copy of ${d.mediaTitle}`);
      invalidate('downloads', 'jobs');
    } catch (e) {
      undo();
      toast.error(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const eta = d.state === 'downloading' ? formatEta(d.eta) : null;
  const meta = [
    `${formatSize(d.size * d.progress)} of ${formatSize(d.size)}`,
    d.state === 'downloading' ? formatSpeed(d.speed) : null,
    eta,
    d.seeders !== null && active ? `${d.seeders} ${d.seeders === 1 ? 'person' : 'people'} sharing` : null,
  ].filter(Boolean);

  return (
    <li className={`dl dl-${d.state}`}>
      <div className="dl-head">
        <div className="dl-title-wrap">
          {showTitle && (
            <Link to={`/library/${d.mediaId}`} className="dl-title">
              {d.mediaTitle}
            </Link>
          )}
          <span className="dl-covers">{d.covers}</span>
        </div>
        <Chip tone={st.tone}>{st.text}</Chip>
        <div className="dl-actions">
          {canPause && <IconButton small icon="pause" label={`Pause ${d.mediaTitle}`} loading={busy === 'pause'} onClick={() => run('pause')} />}
          {canResume && <IconButton small icon="play" label={`Resume ${d.mediaTitle}`} loading={busy === 'resume'} onClick={() => run('resume')} />}
          {canReplace && <IconButton small icon="swap" label="Find a different copy" loading={busy === 'replace'} onClick={() => run('replace')} />}
          <IconButton small icon="trash" label="Remove download" loading={busy === 'remove'} onClick={() => run('remove')} />
        </div>
      </div>
      <div className="dl-bar">
        <ProgressBar value={d.progress} tone={d.state === 'stalled' || d.state === 'failed' ? (d.state === 'failed' ? 'err' : 'warn') : d.state === 'paused' ? 'neutral' : d.progress >= 1 ? 'ok' : 'accent'} label={`${d.mediaTitle} download progress`} />
        <span className="dl-pct">{pct(d.progress)}</span>
      </div>
      <p className="dl-meta">{meta.join(' · ')}</p>
      {d.message && <p className={`dl-message${d.state === 'stalled' || d.state === 'failed' ? ' dl-message-warn' : ''}`}>{d.message}</p>}
      <p className="dl-name" title={d.name}>
        {d.name}
      </p>
    </li>
  );
}
