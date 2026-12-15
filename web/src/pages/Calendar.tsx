import { useMemo } from 'react';
import { api } from '../api/client';
import type { CalendarItem } from '../api/types';
import { Poster } from '../components/Poster';
import { Chip, EmptyState, ErrorState, SkeletonRows } from '../components/ui';
import { dayDiff, episodeCode, formatDay, relativeDay, todayKey } from '../lib/format';
import { ITEM_STATE } from '../lib/labels';
import { useQuery } from '../lib/query';
import { Link } from '../lib/router';

const DAYS = 30;

function Day({ date, items, today }: { date: string; items: CalendarItem[]; today: string }) {
  const isToday = date === today;
  const rel = relativeDay(date);
  return (
    <li>
      <section className={`cal-day${isToday ? ' cal-today' : ''}`} aria-current={isToday ? 'date' : undefined}>
        <h3 className="cal-date">
          {rel && <span className="cal-rel">{rel}</span>}
          <span className={rel ? 'muted' : ''}>{formatDay(date, { weekday: true })}</span>
        </h3>
        {items.length === 0 ? (
          <p className="cal-none muted">Nothing today.</p>
        ) : (
          <ul className="cal-items card">
            {items.map((it) => {
              const st = ITEM_STATE[it.state];
              return (
                <li key={`${it.mediaId}-${it.season}-${it.episode}`}>
                  <Link to={`/library/${it.mediaId}`} className="cal-item">
                    <Poster src={it.poster} title={it.title} kind={it.kind} className="poster-xs" />
                    <span className="cal-main">
                      <span className="cal-title">{it.title}</span>
                      <span className="muted small">
                        {it.kind === 'movie' ? 'Movie release' : `${episodeCode(it.season, it.episode)}${it.episodeTitle ? ` · ${it.episodeTitle}` : ''}`}
                      </span>
                    </span>
                    <Chip tone={st.tone}>{st.text}</Chip>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </li>
  );
}

export function CalendarPage() {
  const { data, error, loading, refetch } = useQuery('calendar', () => api.calendar(DAYS).then((r) => r.items), ['library']);
  const today = todayKey();

  const groups = useMemo(() => {
    const map = new Map<string, CalendarItem[]>();
    for (const it of data ?? []) {
      const list = map.get(it.date) ?? [];
      list.push(it);
      map.set(it.date, list);
    }
    if (data && !map.has(today)) map.set(today, []);
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [data, today]);

  const upcoming = (data ?? []).filter((i) => dayDiff(i.date) >= 0).length;

  return (
    <div className="page page-narrow">
      <header className="page-head">
        <div>
          <h1>Calendar</h1>
          <p className="muted">{data ? `${upcoming} coming up in the next ${DAYS} days, from the titles you track.` : 'Episodes and movies from the titles you track.'}</p>
        </div>
      </header>

      {loading ? (
        <SkeletonRows count={6} height={72} />
      ) : error && !data ? (
        <ErrorState title="Could not load the calendar" error={error} onRetry={refetch} />
      ) : (data ?? []).length === 0 ? (
        <EmptyState icon="calendar" title="Nothing on the calendar" action={<Link to="/library" className="btn btn-primary btn-md">Open library</Link>}>
          The calendar shows titles you track. Open a show and turn on “Keep up with new episodes”.
        </EmptyState>
      ) : (
        <>
          <ol className="cal">
            {groups
              .filter(([date]) => dayDiff(date) >= 0)
              .map(([date, items]) => (
                <Day key={date} date={date} items={items} today={today} />
              ))}
          </ol>
          {groups.some(([date]) => dayDiff(date) < 0) && (
            <section className="cal-group" aria-labelledby="cal-recent">
              <h2 id="cal-recent">Earlier this week</h2>
              <ol className="cal">
                {groups
                  .filter(([date]) => dayDiff(date) < 0)
                  .reverse()
                  .map(([date, items]) => (
                    <Day key={date} date={date} items={items} today={today} />
                  ))}
              </ol>
            </section>
          )}
        </>
      )}
    </div>
  );
}
