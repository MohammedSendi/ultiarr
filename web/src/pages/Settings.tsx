import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../api/client';
import type { AvailableIndexer, LlmModelsReply, LlmProvider, Profile, ServiceCheck, ServiceName, Settings } from '../api/types';
import { Icon } from '../components/icons';
import { STATUS_KEY, useStatus } from '../components/Status';
import { Banner, Button, Chip, confirmDialog, Dialog, ErrorState, IconButton, LangPicker, Segmented, Skeleton, SkeletonRows, Switch, TagInput } from '../components/ui';
import { langName, resolutionLabel } from '../lib/format';
import { SERVICE } from '../lib/labels';
import { invalidate, setQueryData, useQuery } from '../lib/query';
import { navigate, setBlocker, useLocation } from '../lib/router';
import { errorText, toast } from '../lib/toast';
import { SECTIONS, type FieldDef, type GroupDef, type SectionDef } from './settingsSchema';

// ---------------------------------------------------------------- form state

interface Form {
  get: (key: string) => unknown;
  set: (key: string, value: unknown) => void;
  isDirty: (key: string) => boolean;
  secretsSet: Record<string, boolean>;
  llmKeysSet: string[];
  saving: boolean;
}
const FormCtx = createContext<Form | null>(null);
const useForm = () => {
  const f = useContext(FormCtx);
  if (!f) throw new Error('No settings form');
  return f;
};

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const str = (v: unknown) => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));

// ---------------------------------------------------------------- fields

function FieldShell({ id, label, help, dirty, children, error }: { id?: string; label: string; help?: ReactNode; dirty?: boolean; error?: string | null; children: ReactNode }) {
  return (
    <div className="field">
      <label htmlFor={id} className="label">
        {label}
        {dirty && (
          <span className="dirty-dot" title="Not saved yet">
            <span className="sr-only"> (not saved yet)</span>
          </span>
        )}
      </label>
      {children}
      {error ? <span className="help help-err">{error}</span> : help ? <span className="help">{help}</span> : null}
    </div>
  );
}

function NumberInput({ id, value, onChange, min, step, suffix, required }: { id: string; value: number | undefined; onChange: (v: number | undefined) => void; min?: number; step?: number; suffix?: string; required?: boolean }) {
  const [text, setText] = useState(value === undefined || value === null ? '' : String(value));
  useEffect(() => {
    const parsed = text.trim() === '' ? undefined : Number(text);
    if (required && text.trim() === '') return; // mid-edit; put back on blur
    if (parsed !== value && !(Number.isNaN(parsed) && value === undefined)) setText(value === undefined || value === null ? '' : String(value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  return (
    <div className="input-suffix">
      <input
        id={id}
        className="input input-num"
        type="number"
        inputMode="decimal"
        min={min}
        step={step ?? 1}
        value={text}
        onBlur={() => {
          if (required && text.trim() === '' && value !== undefined) setText(String(value));
        }}
        onChange={(e) => {
          setText(e.target.value);
          if (e.target.value.trim() === '') {
            if (!required) onChange(undefined);
          } else {
            const n = Number(e.target.value);
            if (!Number.isNaN(n)) onChange(n);
          }
        }}
      />
      {suffix && <span className="suffix">{suffix}</span>}
    </div>
  );
}

function SecretInput({ id, k }: { id: string; k: string }) {
  const form = useForm();
  const saved = Boolean(form.secretsSet[k]);
  const v = form.get(k);
  const cleared = v === null;
  return (
    <div className="secret">
      <input
        id={id}
        className="input"
        type="password"
        autoComplete="new-password"
        value={typeof v === 'string' ? v : ''}
        onChange={(e) => form.set(k, e.target.value)}
        placeholder={cleared ? 'Will be removed when you save' : saved ? 'Saved. Type to replace it' : 'Not set'}
      />
      {saved && !cleared && !v && (
        <>
          <Chip tone="ok" icon="check">
            Saved
          </Chip>
          <Button size="sm" variant="ghost" onClick={() => form.set(k, null)}>
            Remove
          </Button>
        </>
      )}
      {cleared && (
        <Button size="sm" variant="ghost" onClick={() => form.set(k, '')}>
          Keep it
        </Button>
      )}
    </div>
  );
}

function Field({ def }: { def: FieldDef }) {
  const form = useForm();
  const id = useId();
  const dirty = form.isDirty(def.key);
  const v = form.get(def.key);
  switch (def.type) {
    case 'bool':
      return <Switch checked={Boolean(v)} onChange={(x) => form.set(def.key, x)} label={def.label} description={def.help} />;
    case 'text':
      return (
        <FieldShell id={id} label={def.label} help={def.help} dirty={dirty}>
          <input id={id} className="input" type="text" value={str(v)} onChange={(e) => form.set(def.key, e.target.value)} placeholder={def.placeholder} autoComplete="off" autoCapitalize="off" spellCheck={false} />
        </FieldShell>
      );
    case 'secret':
      return (
        <FieldShell id={id} label={def.label} help={def.help} dirty={dirty}>
          <SecretInput id={id} k={def.key} />
        </FieldShell>
      );
    case 'number':
      return (
        <FieldShell id={id} label={def.label} help={def.help} dirty={dirty}>
          <NumberInput id={id} value={typeof v === 'number' ? v : undefined} onChange={(n) => n !== undefined && form.set(def.key, n)} min={def.min} step={def.step} suffix={def.suffix} required />
        </FieldShell>
      );
    case 'select':
      return (
        <FieldShell id={id} label={def.label} help={def.help} dirty={dirty}>
          <select id={id} className="select" value={str(v)} onChange={(e) => form.set(def.key, e.target.value)}>
            {!def.options.some((o) => o.value === str(v)) && <option value={str(v)}>{str(v) || 'Choose…'}</option>}
            {def.options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </FieldShell>
      );
    case 'langs':
      return (
        <div className="field">
          <span className="label">
            {def.label}
            {dirty && <span className="dirty-dot" title="Not saved yet" />}
          </span>
          <LangPicker value={Array.isArray(v) ? (v as string[]) : []} onChange={(x) => form.set(def.key, x)} />
          {def.help && <span className="help">{def.help}</span>}
        </div>
      );
  }
}

// ---------------------------------------------------------------- test button

function TestButton({ service, label, keys, extra }: { service: ServiceName; label: string; keys: string[]; extra?: () => Record<string, unknown> }) {
  const form = useForm();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ServiceCheck | { ok: false; configured: true; message: string } | null>(null);
  const run = async () => {
    setBusy(true);
    setResult(null);
    const values: Record<string, unknown> = {};
    for (const k of keys) values[k] = form.get(k) ?? '';
    Object.assign(values, extra?.());
    try {
      setResult(await api.test(service, values));
    } catch (e) {
      setResult({ ok: false, configured: true, message: errorText(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="test">
      <Button onClick={run} loading={busy} icon="activity">
        {label}
      </Button>
      <span className="test-result" role="status" aria-live="polite">
        {busy && <span className="muted">Testing with the values on screen…</span>}
        {!busy && result && (
          <span className={result.ok ? 'test-ok' : 'test-err'}>
            <Icon name={result.ok ? 'check-circle' : 'alert'} size={16} />
            {result.message}
          </span>
        )}
      </span>
    </div>
  );
}

function SyncButton() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const run = async () => {
    setBusy(true);
    setResult(null);
    try {
      const r = await api.arrSync();
      setResult({ ok: !/cannot be seen|could not/i.test(r.message), message: r.message });
    } catch (e) {
      setResult({ ok: false, message: errorText(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="test">
      <Button onClick={run} loading={busy} icon="refresh">
        Sync now
      </Button>
      <span className="test-result" role="status" aria-live="polite">
        {busy && <span className="muted">Reading Sonarr and Radarr (save your changes first)…</span>}
        {!busy && result && (
          <span className={result.ok ? 'test-ok' : 'test-err'}>
            <Icon name={result.ok ? 'check-circle' : 'alert'} size={16} />
            {result.message}
          </span>
        )}
      </span>
    </div>
  );
}

function Group({ group }: { group: GroupDef }) {
  return (
    <div className="group">
      {group.title && <h3 className="group-title">{group.title}</h3>}
      {group.note && <p className="help group-note">{group.note}</p>}
      <div className="fields">
        {group.fields.map((f) => (
          <Field key={f.key} def={f} />
        ))}
      </div>
      {group.test && <TestButton service={group.test.service} label={group.test.label} keys={group.fields.map((f) => f.key)} />}
      {group.action === 'arrSync' && <SyncButton />}
    </div>
  );
}

// ---------------------------------------------------------------- AI model

function AiSection() {
  const form = useForm();
  const providers = useQuery('llm:providers', () => api.llmProviders().then((r) => r.providers), []);
  const providerId = str(form.get('llmProvider'));
  const baseUrl = str(form.get('llmBaseUrl'));
  const key = str(form.get('llmKey'));
  const model = str(form.get('llmModel'));
  const provider: LlmProvider | undefined = providers.data?.find((p) => p.id === providerId);
  const keySaved = form.llmKeysSet.includes(providerId);

  const [models, setModels] = useState<LlmModelsReply | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const [reload, setReload] = useState(0);
  const seq = useRef(0);
  const formRef = useRef(form);
  formRef.current = form;

  useEffect(() => {
    if (!providerId) {
      setModels(null);
      return;
    }
    const mine = ++seq.current;
    setLoadingModels(true);
    const t = window.setTimeout(async () => {
      try {
        const body: { llmProvider: string; llmBaseUrl?: string; llmKey?: string } = { llmProvider: providerId };
        if (baseUrl) body.llmBaseUrl = baseUrl;
        if (key) body.llmKey = key;
        const r = await api.llmModels(body);
        if (mine !== seq.current) return;
        setModels(r);
        // Nothing chosen yet for this provider: start with its first model.
        const cur = str(formRef.current.get('llmModel'));
        if (r.ok && r.models.length && !r.models.some((m) => m.id === cur)) formRef.current.set('llmModel', r.models[0].id);
      } catch (e) {
        if (mine === seq.current) setModels({ ok: false, message: errorText(e), models: [] });
      } finally {
        if (mine === seq.current) setLoadingModels(false);
      }
    }, 500);
    return () => window.clearTimeout(t);
  }, [providerId, baseUrl, key, reload]);

  const ids = { provider: useId(), key: useId(), base: useId(), model: useId(), reasoning: useId() };
  const list = providers.data ?? [];
  const popular = list.filter((p) => p.popular && !p.local);
  const others = list.filter((p) => !p.popular && !p.local);
  const local = list.filter((p) => p.local);
  const chosen = models?.models.find((m) => m.id === model);

  if (providers.loading) return <SkeletonRows count={3} height={56} />;
  if (providers.error && !providers.data) return <ErrorState title="Could not load the list of providers" error={providers.error} onRetry={providers.refetch} />;

  return (
    <div className="group">
      <div className="fields">
        <FieldShell id={ids.provider} label="Provider" dirty={form.isDirty('llmProvider')} help={provider?.local ? 'Runs on your own computer or server. No account needed.' : undefined}>
          <select
            id={ids.provider}
            className="select"
            value={providerId}
            onChange={(e) => {
              form.set('llmProvider', e.target.value);
              form.set('llmKey', '');
              form.set('llmModel', '');
              setModels(null);
            }}
          >
            {!provider && <option value={providerId}>{providerId || 'Choose a provider…'}</option>}
            {popular.length > 0 && (
              <optgroup label="Popular">
                {popular.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </optgroup>
            )}
            {others.length > 0 && (
              <optgroup label="More providers">
                {others.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </optgroup>
            )}
            {local.length > 0 && (
              <optgroup label="Runs on your own computer">
                {local.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </FieldShell>

        {provider?.local && (
          <FieldShell id={ids.base} label="Server address" dirty={form.isDirty('llmBaseUrl')} help="Where your local model server is listening.">
            <input id={ids.base} className="input" type="text" value={baseUrl} onChange={(e) => form.set('llmBaseUrl', e.target.value)} placeholder="http://localhost:11434" autoComplete="off" spellCheck={false} />
          </FieldShell>
        )}

        {provider?.needsKey && (
          <FieldShell
            id={ids.key}
            label="API key"
            dirty={form.isDirty('llmKey')}
            help={
              provider.keyUrl ? (
                <>
                  No key yet?{' '}
                  <a href={provider.keyUrl} target="_blank" rel="noopener noreferrer">
                    Get one from {provider.name} <Icon name="external" size={12} />
                  </a>
                </>
              ) : (
                `Create one in your ${provider.name} account.`
              )
            }
          >
            <div className="secret">
              <input
                id={ids.key}
                className="input"
                type="password"
                autoComplete="new-password"
                value={key}
                onChange={(e) => form.set('llmKey', e.target.value)}
                placeholder={keySaved ? 'Saved. Type to replace it' : 'Paste your key here'}
              />
              {keySaved && !key && (
                <Chip tone="ok" icon="check">
                  Saved
                </Chip>
              )}
            </div>
          </FieldShell>
        )}

        {providerId && (
          <FieldShell
            id={ids.model}
            label="Model"
            dirty={form.isDirty('llmModel')}
            error={!loadingModels && models && !models.ok ? models.message : null}
            help={loadingModels ? 'Loading the list of models…' : models?.ok ? `${models.models.length} available. Mid-sized models are plenty for this.` : undefined}
          >
            <div className="secret">
              <select id={ids.model} className="select" value={model} disabled={loadingModels && !models} onChange={(e) => form.set('llmModel', e.target.value)}>
                {!chosen && <option value={model}>{model || (loadingModels ? 'Loading…' : 'Choose a model…')}</option>}
                {(models?.models ?? []).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
              <IconButton icon="refresh" label="Reload the list of models" loading={loadingModels} onClick={() => setReload((r) => r + 1)} />
            </div>
          </FieldShell>
        )}

        {providerId && (
          <FieldShell
            id={ids.reasoning}
            label="Thinking effort"
            dirty={form.isDirty('llmReasoning')}
            help={chosen && !chosen.reasoning ? 'This model does not think before answering, so this is ignored.' : 'More thinking is slower and costs more. Low is a good default.'}
          >
            <select id={ids.reasoning} className="select" value={str(form.get('llmReasoning')) || 'off'} onChange={(e) => form.set('llmReasoning', e.target.value)}>
              <option value="off">Off</option>
              <option value="minimal">Minimal</option>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </FieldShell>
        )}
      </div>
      <TestButton service="llm" label="Test the model" keys={['llmProvider', 'llmModel', 'llmBaseUrl', 'llmReasoning']} extra={() => (key ? { llmKey: key } : {})} />
    </div>
  );
}

// ---------------------------------------------------------------- Indexers

type AddState = { state: 'waiting' | 'testing' | 'ok' | 'failed'; message?: string };

function IndexerSites() {
  const { data, error, loading, refetch } = useQuery('indexers', () => api.indexers(), ['indexers']);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  const [progress, setProgress] = useState<Record<string, AddState>>({});
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<number | null>(null);

  const [tab, setTab] = useState<'public' | 'account'>('public');
  const [setup, setSetup] = useState<AvailableIndexer | null>(null);
  const available = (data?.available ?? []).filter((a) => !a.added);
  const publicSites = available.filter((a) => a.privacy === 'public');
  const accountSites = available.filter((a) => a.privacy !== 'public');
  const matching = (tab === 'public' ? publicSites : accountSites).filter((a) => {
    const t = filter.trim().toLowerCase();
    return !t || a.name.toLowerCase().includes(t) || (a.description ?? '').toLowerCase().includes(t);
  });
  const shown = matching.slice(0, 120);

  const toggle = (name: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  // Adding is slow because every site is tested, so add one at a time and show each result as it comes.
  const add = async () => {
    const names = [...picked];
    if (!names.length) return;
    setAdding(true);
    setProgress(Object.fromEntries(names.map((n) => [n, { state: 'waiting' } as AddState])));
    let okCount = 0;
    for (const name of names) {
      setProgress((p) => ({ ...p, [name]: { state: 'testing' } }));
      try {
        const { results } = await api.indexersAdd([name]);
        const r = results.find((x) => x.name === name) ?? results[0];
        if (r?.ok) okCount++;
        setProgress((p) => ({ ...p, [name]: { state: r?.ok ? 'ok' : 'failed', message: r?.message ?? 'No answer' } }));
      } catch (e) {
        setProgress((p) => ({ ...p, [name]: { state: 'failed', message: errorText(e) } }));
      }
    }
    setAdding(false);
    setPicked(new Set());
    if (okCount === names.length) toast.ok(okCount === 1 ? `${names[0]} added` : `${okCount} sites added`);
    else if (okCount > 0) toast.info(`${okCount} of ${names.length} sites added. See the results below.`);
    else toast.error('None of the sites could be added. See the reasons below.');
    refetch();
    invalidate('status');
  };

  const remove = async (id: number, name: string) => {
    const { ok } = await confirmDialog({ title: `Remove ${name}?`, body: 'ultiarr will stop searching this site. You can add it again later.', confirmLabel: 'Remove site', danger: true });
    if (!ok) return;
    setRemoving(id);
    try {
      await api.indexerRemove(id);
      toast.ok(`${name} removed`);
      refetch();
      invalidate('status');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setRemoving(null);
    }
  };

  const results = Object.entries(progress);

  return (
    <div className="group">
      <h3 className="group-title">Sites to search</h3>
      {loading ? (
        <SkeletonRows count={3} height={44} />
      ) : error && !data ? (
        <ErrorState title="Could not load your search sites" error={error} onRetry={refetch} />
      ) : (
        <>
          {data?.error && (
            <Banner tone="err" action={<Button size="sm" icon="refresh" onClick={refetch}>Try again</Button>}>
              <strong>Cannot list your sites.</strong> {data.error} Save the connection above first, then try again.
            </Banner>
          )}
          {(data?.indexers.length ?? 0) === 0 && !data?.error ? (
            <p className="muted">No sites yet. Tick a few below and add them. Three or four good ones are enough.</p>
          ) : (
            <ul className="idx-list">
              {data?.indexers.map((i) => (
                <li key={i.id} className="idx-row">
                  <span className={`dot dot-${i.enabled ? 'ok' : 'unknown'}`} aria-hidden="true" />
                  <span className="idx-name">{i.name}</span>
                  {!i.enabled && <Chip>Switched off</Chip>}
                  <span className="spacer" />
                  <IconButton small icon="trash" label={`Remove ${i.name}`} loading={removing === i.id} onClick={() => remove(i.id, i.name)} />
                </li>
              ))}
            </ul>
          )}

          {results.length > 0 && (
            <ul className="idx-progress" aria-live="polite">
              {results.map(([name, s]) => (
                <li key={name} className={`idx-prog idx-prog-${s.state}`}>
                  {s.state === 'testing' ? <span className="spinner" aria-hidden="true" /> : <Icon name={s.state === 'ok' ? 'check-circle' : s.state === 'failed' ? 'alert' : 'clock'} size={16} />}
                  <span className="idx-name">{name}</span>
                  <span className="idx-prog-msg">{s.state === 'waiting' ? 'Waiting its turn' : s.state === 'testing' ? 'Adding and testing…' : s.message}</span>
                </li>
              ))}
              {!adding && (
                <li>
                  <button type="button" className="link-btn" onClick={() => setProgress({})}>
                    Clear results
                  </button>
                </li>
              )}
            </ul>
          )}

          {available.length > 0 && (
            <div className="idx-add">
              <div className="idx-add-head">
                <h4 className="label">Add more sites</h4>
                <div className="search-field search-field-sm">
                  <Icon name="search" size={16} />
                  <label htmlFor="idx-filter" className="sr-only">
                    Filter sites
                  </label>
                  <input id="idx-filter" type="search" value={filter} onChange={(e) => setFilter(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()} placeholder="Filter sites" />
                </div>
              </div>
              <Segmented
                label="Kind of site"
                value={tab}
                onChange={setTab}
                options={[
                  { value: 'public', label: 'Open to everyone', count: publicSites.length },
                  { value: 'account', label: 'Need an account', count: accountSites.length },
                ]}
              />
              <ul className="idx-avail">
                {shown.map((a: AvailableIndexer) => {
                  const info = [a.description, a.language && a.language !== 'en-US' ? langName(a.language) : null, a.video ? null : 'No movies or TV'].filter(Boolean).join(' · ') || 'No description';
                  return a.privacy === 'public' ? (
                    <li key={a.name}>
                      <label className={`idx-option${picked.has(a.name) ? ' idx-option-on' : ''}`}>
                        <input type="checkbox" checked={picked.has(a.name)} disabled={adding} onChange={() => toggle(a.name)} />
                        <span className="idx-option-text">
                          <span className="idx-name">{a.name}</span>
                          <span className="help">{info}</span>
                        </span>
                      </label>
                    </li>
                  ) : (
                    <li key={a.name}>
                      <div className="idx-option idx-option-account">
                        <span className="idx-option-text">
                          <span className="idx-name">{a.name}</span>
                          <span className="help">{info}</span>
                        </span>
                        <Button size="sm" onClick={() => setSetup(a)} disabled={adding}>
                          Set up
                        </Button>
                      </div>
                    </li>
                  );
                })}
                {shown.length === 0 && <li className="muted idx-none">No site matches “{filter}”.</li>}
                {matching.length > shown.length && <li className="muted idx-none">Showing {shown.length} of {matching.length}. Type in the filter to find a site.</li>}
              </ul>
              {setup && (
                <SiteSetupDialog
                  site={setup}
                  onClose={() => setSetup(null)}
                  onAdded={() => {
                    setSetup(null);
                    refetch();
                    invalidate('status');
                  }}
                />
              )}
              {tab === 'public' && <div className="test">
                <Button icon="plus" onClick={add} loading={adding} disabled={picked.size === 0}>
                  {picked.size === 0 ? 'Add selected sites' : `Add ${picked.size} ${picked.size === 1 ? 'site' : 'sites'}`}
                </Button>
                <span className="muted small">{adding ? 'Each site is tested as it is added. This can take a minute.' : 'Sites are added straight away; no need to press Save.'}</span>
              </div>}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** A site that needs a login, a cookie or a key: ask for exactly what Prowlarr asks for, then add and test it. */
function SiteSetupDialog({ site, onClose, onAdded }: { site: AvailableIndexer; onClose: () => void; onAdded: () => void }) {
  const [values, setValues] = useState<Record<string, unknown>>(() => Object.fromEntries(site.fields.map((f) => [f.name, f.value ?? (f.type === 'checkbox' ? false : '')])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (name: string, v: unknown) => setValues((prev) => ({ ...prev, [name]: v }));
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const { results } = await api.indexerAddSite(site.name, values);
      const r = results[0];
      if (r?.ok) {
        toast.ok(`${site.name} added`);
        onAdded();
      } else setError(r?.message ?? 'The site could not be added.');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={`Set up ${site.name}`}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={submit} loading={busy} disabled={site.captcha}>
            Add and test
          </Button>
        </>
      }
    >
      <div className="stack">
        <p className="muted">{site.description ?? 'This site needs your own account.'} Your details go only to the bundled search tool, which uses them to log in to the site.</p>
        {site.captcha && <Banner tone="warn">This site asks for a picture code when logging in, which cannot be done from here. Add it in the search tool's own page instead.</Banner>}
        {site.fields.length === 0 && !site.captcha && <p className="muted">Nothing to fill in. Press Add and test.</p>}
        {site.fields.map((f) => {
          const id = `site-${f.name}`;
          if (f.type === 'checkbox') return <Switch key={f.name} checked={Boolean(values[f.name])} onChange={(v) => set(f.name, v)} label={f.label} description={f.help ?? undefined} />;
          return (
            <div className="field" key={f.name}>
              <label className="label" htmlFor={id}>
                {f.label}
              </label>
              {f.type === 'select' ? (
                <select id={id} className="select" value={String(values[f.name] ?? '')} onChange={(e) => set(f.name, f.options?.find((o) => String(o.value) === e.target.value)?.value ?? e.target.value)}>
                  {(f.options ?? []).map((o) => (
                    <option key={String(o.value)} value={String(o.value)}>
                      {o.name}
                    </option>
                  ))}
                </select>
              ) : (
                <input id={id} className="input" type={f.type === 'password' ? 'password' : 'text'} value={String(values[f.name] ?? '')} onChange={(e) => set(f.name, e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} />
              )}
              {f.help && <span className="help">{f.help}</span>}
            </div>
          );
        })}
        {error && <Banner tone="err">{error}</Banner>}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------- Quality profile

const RESOLUTIONS = [2160, 1080, 720, 480];

function ProfileEditor() {
  const form = useForm();
  const raw = form.get('defaultProfile');
  const p: Profile = raw && typeof raw === 'object' ? (raw as Profile) : {};
  const update = (patch: Partial<Profile>) => {
    const next: Record<string, unknown> = { ...p, ...patch };
    for (const k of Object.keys(next)) {
      const v = next[k];
      if (v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) delete next[k];
    }
    form.set('defaultProfile', next);
  };
  const res = p.resolutions ?? [];
  const ids = { target: useId(), min: useId(), max: useId(), codec: useId(), must: useId(), not: useId(), prefer: useId(), seeders: useId() };
  const sizeError = p.minGb !== undefined && p.maxGb !== undefined && p.minGb > p.maxGb ? 'The smallest size is bigger than the largest.' : null;

  return (
    <div className="group">
      <h3 className="group-title">
        Default quality
        {form.isDirty('defaultProfile') && <span className="dirty-dot" title="Not saved yet" />}
      </h3>
      <fieldset className="field">
        <legend className="label">Picture size</legend>
        <div className="check-chips">
          {RESOLUTIONS.map((r) => {
            const on = res.includes(r);
            return (
              <label key={r} className={`check-chip${on ? ' check-chip-on' : ''}`}>
                <input type="checkbox" checked={on} onChange={() => update({ resolutions: on ? res.filter((x) => x !== r) : [...res, r].sort((a, b) => b - a) })} />
                {resolutionLabel(r)}
                {r === 2160 && <span className="muted"> (2160p)</span>}
              </label>
            );
          })}
        </div>
        <span className="help">{res.length ? 'Only these are accepted.' : 'Nothing ticked means any size is fine.'}</span>
      </fieldset>

      <div className="fields fields-3">
        <FieldShell id={ids.target} label="Ideal size" help="Per episode, or per movie.">
          <NumberInput id={ids.target} value={p.targetGb} onChange={(v) => update({ targetGb: v })} min={0} step={0.1} suffix="GB" />
        </FieldShell>
        <FieldShell id={ids.min} label="Smallest allowed" error={sizeError}>
          <NumberInput id={ids.min} value={p.minGb} onChange={(v) => update({ minGb: v })} min={0} step={0.1} suffix="GB" />
        </FieldShell>
        <FieldShell id={ids.max} label="Largest allowed">
          <NumberInput id={ids.max} value={p.maxGb} onChange={(v) => update({ maxGb: v })} min={0} step={0.1} suffix="GB" />
        </FieldShell>
      </div>

      <div className="fields">
        <FieldShell id={ids.codec} label="Video format" help="HEVC gives smaller files at the same quality. Some older devices cannot play it.">
          <select id={ids.codec} className="select" value={p.codec ?? ''} onChange={(e) => update({ codec: (e.target.value || undefined) as Profile['codec'] })}>
            <option value="">Any</option>
            <option value="hevc">HEVC (H.265)</option>
            <option value="avc">AVC (H.264)</option>
            <option value="av1">AV1</option>
          </select>
        </FieldShell>
        <FieldShell id={ids.seeders} label="At least this many people sharing" help="Fewer means slow or stuck downloads.">
          <NumberInput id={ids.seeders} value={p.minSeeders} onChange={(v) => update({ minSeeders: v })} min={0} />
        </FieldShell>
        <FieldShell id={ids.must} label="Name must contain" help="Every word here has to be in the release name. Press Enter after each.">
          <TagInput id={ids.must} value={p.mustContain ?? []} onChange={(v) => update({ mustContain: v })} placeholder="For example BluRay" />
        </FieldShell>
        <FieldShell id={ids.not} label="Name must not contain" help="A release with any of these is skipped.">
          <TagInput id={ids.not} value={p.mustNotContain ?? []} onChange={(v) => update({ mustNotContain: v })} placeholder="For example CAM" />
        </FieldShell>
        <FieldShell id={ids.prefer} label="Prefer" help="Nice to have. Used to choose between otherwise equal releases.">
          <TagInput id={ids.prefer} value={p.prefer ?? []} onChange={(v) => update({ prefer: v })} placeholder="For example a release group" />
        </FieldShell>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- page

function Section({ s }: { s: SectionDef }) {
  return (
    <section id={s.id} className="settings-section card" aria-labelledby={`${s.id}-title`} data-section>
      <header className="settings-section-head">
        <h2 id={`${s.id}-title`}>{s.title}</h2>
        <p className="muted">{s.intro}</p>
      </header>
      {s.custom === 'ai' && <AiSection />}
      {s.custom === 'quality' && <ProfileEditor />}
      {s.groups.map((g, i) => (
        <Group key={g.title ?? i} group={g} />
      ))}
      {s.custom === 'indexers' && <IndexerSites />}
    </section>
  );
}

export function SettingsPage() {
  const { data, error, loading, refetch } = useQuery<Settings>('settings', () => api.settings(), ['settings']);
  const status = useStatus();
  const { hash } = useLocation();
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [active, setActive] = useState(SECTIONS[0].id);
  const dataRef = useRef(data);
  dataRef.current = data;

  const dirtyKeys = Object.keys(draft);
  const dirty = dirtyKeys.length > 0;

  const set = useCallback((key: string, value: unknown) => {
    setSaveError(null);
    setDraft((prev) => {
      const next = { ...prev };
      const d = dataRef.current;
      const isSecret = key === 'llmKey' || (d ? key in d.secretsSet : false);
      const original = isSecret ? '' : d?.values[key];
      // A secret left empty means "unchanged", so it is not an edit.
      if (isSecret ? value === '' : same(value, original)) delete next[key];
      else next[key] = value;
      return next;
    });
  }, []);

  const form: Form = useMemo(
    () => ({
      get: (key) => (key in draft ? draft[key] : key === 'llmKey' ? '' : data?.values[key]),
      set,
      isDirty: (key) => key in draft,
      secretsSet: data?.secretsSet ?? {},
      llmKeysSet: data?.llmKeysSet ?? [],
      saving,
    }),
    [draft, data, set, saving],
  );

  // Never lose edits silently: ask before leaving the page or closing the tab.
  useEffect(() => {
    if (!dirty) {
      setBlocker(null);
      return;
    }
    setBlocker(async () => {
      const { ok } = await confirmDialog({
        title: 'Leave without saving?',
        body: `You changed ${dirtyKeys.length === 1 ? 'one setting' : `${dirtyKeys.length} settings`} and have not saved yet.`,
        confirmLabel: 'Leave and discard',
        cancelLabel: 'Stay here',
        danger: true,
      });
      return ok;
    });
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
      setBlocker(null);
    };
  }, [dirty, dirtyKeys.length]);

  // Scroll to the section named in the address (#ai-model and so on).
  const ready = Boolean(data);
  useEffect(() => {
    if (!ready || !hash) return;
    const el = document.getElementById(hash);
    if (el) {
      el.scrollIntoView({ block: 'start' });
      setActive(hash);
    }
  }, [ready, hash]);

  // Highlight the section being read.
  useEffect(() => {
    if (!ready) return;
    const root = document.getElementById('main');
    const els = Array.from(document.querySelectorAll<HTMLElement>('[data-section]'));
    if (!root || !els.length || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]) setActive(visible[0].target.id);
      },
      { root, rootMargin: '-15% 0px -70% 0px' },
    );
    els.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [ready]);

  const save = async () => {
    if (!dirty || saving) return;
    setSaving(true);
    setSaveError(null);
    const payload: Record<string, unknown> = { ...draft };
    // The key belongs to the provider sent in the same request.
    if ('llmKey' in payload && !('llmProvider' in payload)) payload.llmProvider = data?.values.llmProvider;
    try {
      const fresh = await api.settingsSave(payload);
      setQueryData<Settings>('settings', () => fresh);
      setDraft({});
      toast.ok('Settings saved');
      invalidate(STATUS_KEY);
    } catch (e) {
      setSaveError(errorText(e));
      toast.error(`Not saved. ${errorText(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const discard = async () => {
    const { ok } = await confirmDialog({ title: 'Discard your changes?', body: 'Everything goes back to what was last saved.', confirmLabel: 'Discard changes', cancelLabel: 'Keep editing', danger: true });
    if (ok) {
      setDraft({});
      setSaveError(null);
    }
  };

  const sectionDirty = (s: SectionDef) => {
    const keys = new Set(s.groups.flatMap((g) => g.fields.map((f) => f.key)));
    if (s.custom === 'ai') ['llmProvider', 'llmModel', 'llmBaseUrl', 'llmReasoning', 'llmKey'].forEach((k) => keys.add(k));
    if (s.custom === 'quality') keys.add('defaultProfile');
    return dirtyKeys.some((k) => keys.has(k));
  };
  const sectionProblem = (s: SectionDef) =>
    (s.services ?? []).some((svc) => {
      const c = status.data?.services[svc];
      return c ? (SERVICE[svc].optional ? c.configured && !c.ok : !c.ok) : false;
    });

  const go = (id: string) => {
    setActive(id);
    void navigate(`/settings#${id}`, { replace: true });
    document.getElementById(id)?.scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  };

  return (
    <div className="page settings">
      <header className="page-head">
        <div>
          <h1>Settings</h1>
          <p className="muted">Everything is set here. Each connection has a Test button that uses what is on screen, before you save.</p>
        </div>
        <div className="save-state" role="status" aria-live="polite">
          {data &&
            (dirty ? (
              <span className="save-dirty">
                <span className="dirty-dot" /> {dirtyKeys.length === 1 ? '1 unsaved change' : `${dirtyKeys.length} unsaved changes`}
              </span>
            ) : (
              <span className="muted small save-clean">
                <Icon name="check" size={14} /> All changes saved
              </span>
            ))}
        </div>
      </header>

      {loading ? (
        <div className="settings-layout" aria-busy="true">
          <div className="settings-nav">
            <Skeleton h={280} r={12} />
          </div>
          <SkeletonRows count={3} height={220} />
        </div>
      ) : error && !data ? (
        <ErrorState title="Could not load your settings" error={error} onRetry={refetch} />
      ) : (
        <FormCtx.Provider value={form}>
          <form
            className="settings-layout"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
            noValidate
          >
            <nav className="settings-nav" aria-label="Settings sections">
              <ul>
                {SECTIONS.map((s) => (
                  <li key={s.id}>
                    <a
                      href={`#${s.id}`}
                      className={`settings-nav-link${active === s.id ? ' active' : ''}`}
                      aria-current={active === s.id ? 'true' : undefined}
                      onClick={(e) => {
                        e.preventDefault();
                        go(s.id);
                      }}
                    >
                      <span>{s.title}</span>
                      {sectionDirty(s) ? (
                        <span className="dirty-dot" title="Has unsaved changes" />
                      ) : sectionProblem(s) ? (
                        <span className="dot dot-err" title="Needs attention" />
                      ) : null}
                    </a>
                  </li>
                ))}
              </ul>
            </nav>

            <div className="settings-body">
              {SECTIONS.map((s) => (
                <Section key={s.id} s={s} />
              ))}

              <div className={`save-bar${dirty ? ' save-bar-on' : ''}`} aria-hidden={!dirty}>
                <div className="save-bar-text">
                  <strong>{dirtyKeys.length === 1 ? '1 unsaved change' : `${dirtyKeys.length} unsaved changes`}</strong>
                  {saveError && <span className="help help-err">{saveError}</span>}
                </div>
                <Button variant="ghost" onClick={discard} disabled={!dirty || saving} tabIndex={dirty ? 0 : -1}>
                  Discard
                </Button>
                <Button variant="primary" type="submit" loading={saving} disabled={!dirty} tabIndex={dirty ? 0 : -1}>
                  Save changes
                </Button>
              </div>
            </div>
          </form>
        </FormCtx.Provider>
      )}
    </div>
  );
}
