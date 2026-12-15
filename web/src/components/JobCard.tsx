import { useState } from 'react';
import { api } from '../api/client';
import type { Job, JobOption, JobProposal } from '../api/types';
import { formatGb, timeAgo } from '../lib/format';
import { jobStateLabel, STAGES } from '../lib/labels';
import { invalidate, setQueryData, useQuery } from '../lib/query';
import { Link } from '../lib/router';
import { errorText, toast } from '../lib/toast';
import { Icon } from './icons';
import { Poster } from './Poster';
import { Button, Chip, confirmDialog, ProgressBar } from './ui';

export const JOBS_OPEN_KEY = 'jobs:open';
export const JOBS_ALL_KEY = 'jobs:all';

export function useOpenJobs() {
  return useQuery(JOBS_OPEN_KEY, () => api.jobs('open').then((r) => r.jobs), ['jobs']);
}

/** Jobs by id, for chat replies. Falls back to the full list when one has aged out of the open list. */
export function useJobsById(ids: number[]) {
  const open = useOpenJobs();
  const missing = open.data !== undefined && ids.some((id) => !open.data!.some((j) => j.id === id));
  const all = useQuery(missing ? JOBS_ALL_KEY : null, () => api.jobs('all').then((r) => r.jobs), ['jobs']);
  const byId = new Map<number, Job>();
  for (const j of all.data ?? []) byId.set(j.id, j);
  for (const j of open.data ?? []) byId.set(j.id, j);
  return {
    jobs: ids.map((id) => byId.get(id)).filter((j): j is Job => Boolean(j)),
    loading: open.loading || (missing && all.loading),
    error: open.error,
    refetch: open.refetch,
  };
}

function replaceJob(job: Job) {
  for (const key of [JOBS_OPEN_KEY, JOBS_ALL_KEY]) {
    setQueryData<Job[]>(key, (prev) => prev.map((j) => (j.id === job.id ? job : j)));
  }
}

export function Stepper({ job, compact }: { job: Job; compact?: boolean }) {
  const idx = job.state === 'done' ? STAGES.length : STAGES.findIndex((s) => s.id === job.stage);
  const tone = job.state === 'failed' ? 'err' : job.state === 'needs_choice' || job.state === 'needs_approval' ? 'warn' : job.state === 'cancelled' ? 'off' : 'on';
  const current = STAGES[Math.min(idx, STAGES.length - 1)];
  return (
    <ol className={`stepper stepper-${tone}${compact ? ' stepper-compact' : ''}`} aria-label={`Step ${Math.min(idx + 1, STAGES.length)} of ${STAGES.length}: ${current.long}`}>
      {STAGES.map((s, i) => {
        const cls = i < idx ? 'done' : i === idx ? 'current' : 'todo';
        return (
          <li key={s.id} className={`step step-${cls}`} aria-current={i === idx ? 'step' : undefined}>
            <span className="step-dot">{i < idx && <Icon name="check" size={10} />}</span>
            <span className="step-label">{s.short}</span>
          </li>
        );
      })}
    </ol>
  );
}

function OptionCard({ option, selected, onSelect }: { option: JobOption; selected: boolean; onSelect: () => void }) {
  return (
    <label className={`option${selected ? ' option-selected' : ''}`}>
      <input type="radio" name="job-option" checked={selected} onChange={onSelect} className="sr-only" />
      <span className="option-radio" aria-hidden="true" />
      <span className="option-main">
        <span className="option-covers">{option.covers}</span>
        <span className="option-meta">
          {formatGb(option.sizeGb)} · {option.seeders} {option.seeders === 1 ? 'person' : 'people'} sharing
        </span>
        <span className="option-misses">
          {option.misses.length === 0 ? (
            <Chip tone="ok">Matches everything</Chip>
          ) : (
            option.misses.map((m) => (
              <Chip key={m} tone="warn" icon="alert">
                {m}
              </Chip>
            ))
          )}
        </span>
        <span className="option-release" title={option.release}>
          {option.release}
        </span>
      </span>
    </label>
  );
}

function Proposal({ proposal, excluded, toggle, onSwap, swapping }: { proposal: JobProposal; excluded: Set<string>; toggle: (id: string) => void; onSwap: (id: string) => void; swapping: string | null }) {
  const nearPacks = proposal.others.filter((o) => o.misses && o.misses.length > 0).slice(0, 12);
  const chosen = proposal.picks.filter((p) => !excluded.has(p.id));
  const total = chosen.reduce((n, p) => n + p.sizeGb, 0);
  return (
    <div className="job-options">
      <p className="job-options-title">
        Suggested {proposal.picks.length === 1 ? 'torrent' : `torrents (${proposal.picks.length})`}. Nothing downloads until you approve.
      </p>
      {proposal.reason && <p className="proposal-note">{proposal.reason}</p>}
      {proposal.warning && (
        <p className="proposal-note proposal-warning">
          <Icon name="alert" size={14} /> {proposal.warning}
        </p>
      )}
      <div className="proposal">
        {proposal.picks.map((p) => {
          const off = excluded.has(p.id);
          return (
            <label key={p.id} className={`proposal-row${off ? ' proposal-row-off' : ''}`}>
              <input type="checkbox" checked={!off} onChange={() => toggle(p.id)} aria-label={`Include ${p.covers}`} />
              <span className="proposal-main">
                <span className="proposal-covers">{p.covers}</span>
                <span className="option-meta">
                  {p.resolution ? `${p.resolution}p · ` : ''}
                  {p.seeders} {p.seeders === 1 ? 'person' : 'people'} sharing{p.indexer ? ` · ${p.indexer}` : ''}
                </span>
                {p.notes && p.notes.length > 0 && (
                  <span className="option-misses">
                    {p.notes.map((n) => (
                      <Chip key={n} tone="warn">
                        {n}
                      </Chip>
                    ))}
                  </span>
                )}
                <span className="option-release" title={p.release}>
                  {p.release}
                </span>
              </span>
              <span className="proposal-size">{formatGb(p.sizeGb)}</span>
            </label>
          );
        })}
      </div>
      <p className="proposal-note">
        {chosen.length} of {proposal.picks.length} selected · {formatGb(Math.round(total * 10) / 10)} in total
        {proposal.missing ? ` · Nothing fitting found yet for ${proposal.missing}` : ''}
      </p>
      {nearPacks.length > 0 && (
        <details className="proposal-near">
          <summary>Packs that almost fit ({nearPacks.length}). One pack can replace many episode downloads.</summary>
          <div className="proposal">
            {nearPacks.map((p) => (
              <div key={p.id} className="proposal-row proposal-row-static">
                <span className="proposal-main">
                  <span className="proposal-covers">{p.covers}</span>
                  <span className="option-misses">
                    {(p.misses ?? []).map((m) => (
                      <Chip key={m} tone="warn" icon="alert">
                        {m}
                      </Chip>
                    ))}
                  </span>
                  <span className="option-meta">
                    {formatGb(p.sizeGb)} · {p.seeders} {p.seeders === 1 ? 'person' : 'people'} sharing
                  </span>
                  <span className="option-release" title={p.release}>
                    {p.release}
                  </span>
                </span>
                <Button size="sm" onClick={() => onSwap(p.id)} loading={swapping === p.id} disabled={swapping !== null && swapping !== p.id}>
                  Use this pack
                </Button>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

function progressText(job: Job): string | null {
  const p = job.progress;
  if (job.kind === 'movie' || p.total <= 1) return null;
  const parts = [`${p.available} of ${p.total} in library`];
  if (p.downloading) parts.push(`${p.downloading} downloading`);
  return parts.join(' · ');
}

export function JobCard({ job, compact }: { job: Job; compact?: boolean }) {
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState<'choose' | 'cancel' | 'retry' | 'approve' | null>(null);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const label = jobStateLabel(job);
  const p = job.progress;
  const open = job.state === 'active' || job.state === 'needs_choice' || job.state === 'needs_approval';
  const waiting = job.state === 'needs_approval' && job.proposal;
  const toggle = (id: string) =>
    setExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const [swapping, setSwapping] = useState<string | null>(null);
  const swap = async (packId: string) => {
    if (!job.proposal) return;
    setSwapping(packId);
    try {
      // The pack goes first; suggested torrents it makes redundant drop out on the server.
      replaceJob(await api.jobPlan(job.id, [packId, ...job.proposal.picks.map((p) => p.id)]));
      setExcluded(new Set());
      invalidate('jobs');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setSwapping(null);
    }
  };
  const picksLeft = waiting ? job.proposal!.picks.filter((p) => !excluded.has(p.id)).length : 0;
  const approve = async () => {
    setBusy('approve');
    try {
      replaceJob(await api.jobApprove(job.id, [...excluded]));
      toast.ok(`Downloading ${job.title}`);
      setExcluded(new Set());
      invalidate('jobs', 'downloads', 'library');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const choose = async () => {
    if (!selected) return;
    setBusy('choose');
    try {
      replaceJob(await api.jobChoose(job.id, selected));
      toast.ok(`Got it. Looking again for ${job.title} with the one you picked.`);
      invalidate('jobs', 'downloads');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const cancel = async () => {
    const { ok } = await confirmDialog({
      title: `Stop getting ${job.title}?`,
      body: `This cancels “${job.scope}” and removes its unfinished downloads. Anything already in your library stays.`,
      confirmLabel: 'Stop this request',
      cancelLabel: 'Keep going',
      danger: true,
    });
    if (!ok) return;
    setBusy('cancel');
    try {
      await api.jobCancel(job.id);
      toast.ok(`Stopped: ${job.title} (${job.scope})`);
      invalidate('jobs', 'downloads', 'library');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const retry = async () => {
    setBusy('retry');
    try {
      replaceJob(await api.jobRetry(job.id));
      toast.ok(`Trying again: ${job.title}`);
      invalidate('jobs');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const pt = progressText(job);
  return (
    <article className={`job job-${job.state}${compact ? ' job-compact' : ''}`} aria-label={`${job.title}, ${job.scope}`}>
      <div className="job-top">
        <Link to={`/library/${job.mediaId}`} className="job-poster" aria-label={`Open ${job.title}`}>
          <Poster src={job.poster} title={job.title} kind={job.kind} />
        </Link>
        <div className="job-main">
          <div className="job-head">
            <div className="job-title-wrap">
              <Link to={`/library/${job.mediaId}`} className="job-title">
                {job.title}
              </Link>
              <span className="job-scope">{job.scope}</span>
            </div>
            <Chip tone={label.tone}>{label.text}</Chip>
          </div>
          <Stepper job={job} compact={compact} />
          <p className="job-message">{job.message}</p>
          {pt && job.state === 'active' && (
            <div className="job-progress">
              <ProgressBar value={p.total ? p.available / p.total : 0} label={pt} thin />
              <span className="muted small">{pt}</span>
            </div>
          )}
        </div>
      </div>

      {job.state === 'needs_choice' && job.options && job.options.length > 0 && (
        <div className="job-options">
          <p className="job-options-title">Closest matches. Each shows what it does not give you.</p>
          <div className="options" role="radiogroup" aria-label={`Alternatives for ${job.title}`}>
            {job.options.map((o) => (
              <OptionCard key={o.id} option={o} selected={selected === o.id} onSelect={() => setSelected(o.id)} />
            ))}
          </div>
        </div>
      )}

      {waiting && <Proposal proposal={job.proposal!} excluded={excluded} toggle={toggle} onSwap={swap} swapping={swapping} />}

      <div className="job-actions">
        <span className="muted small">{open ? `Asked ${timeAgo(job.createdAt)}` : `Updated ${timeAgo(job.updatedAt)}`}</span>
        <span className="spacer" />
        {open && (
          <Button size="sm" variant="ghost" onClick={cancel} loading={busy === 'cancel'}>
            {job.state === 'needs_choice' ? 'Skip this' : job.state === 'needs_approval' ? "Don't download" : 'Cancel'}
          </Button>
        )}
        {(job.state === 'failed' || job.state === 'cancelled') && (
          <Button size="sm" icon="refresh" onClick={retry} loading={busy === 'retry'}>
            Try again
          </Button>
        )}
        {waiting && (
          <Button size="sm" icon="refresh" variant="ghost" onClick={retry} loading={busy === 'retry'}>
            Look again
          </Button>
        )}
        {waiting && (
          <Button size="sm" variant="primary" onClick={approve} disabled={picksLeft === 0} loading={busy === 'approve'}>
            {picksLeft === job.proposal!.picks.length ? (picksLeft === 1 ? 'Download it' : `Download all ${picksLeft}`) : `Download ${picksLeft} selected`}
          </Button>
        )}
        {job.state === 'needs_choice' && (
          <Button size="sm" variant="primary" onClick={choose} disabled={!selected} loading={busy === 'choose'}>
            Use this
          </Button>
        )}
      </div>
    </article>
  );
}
