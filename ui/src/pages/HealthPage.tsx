/**
 * Server health, probed when you ask and never on a timer.
 *
 * That is a deliberate policy, not a missing feature: every probe is an SSH
 * handshake, and a dashboard that connects to every production box on a
 * schedule is worse than no dashboard — it is a machine quietly opening
 * sessions nobody asked for. The button is the whole scheduling policy.
 */
import { useEffect, useState } from 'react';
import { AlertTriangle, HeartPulse, ListChecks, Loader2, RefreshCw, WifiOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import {
  health, thresholds as thresholdsApi, type HealthAlert, type HealthResult, type ServerConfig, type Thresholds,
} from '@/lib/api';
import { translateError } from '@/lib/connection-error';
import { ensurePermission } from '@/lib/notify';
import { PageHeader } from '@/components/layout/PageHeader';
import { EmptyState } from '@/components/layout/EmptyState';
import { tr, useLocale, type Language } from '@/lib/i18n';
import { useServersStore } from '@/stores/servers.store';

/**
 * Amber at the threshold, red ten points past it, and graphite below: a card of
 * green bars said "fine" so loudly that the one amber bar was what you missed.
 * The threshold is the operator's, not a constant baked into a gauge — a disk
 * that is meant to sit at 88% should not be permanently amber.
 */
function severity(percent: number, threshold: number): 'over' | 'near' | 'ok' {
  if (percent >= threshold + 10) return 'over';
  if (percent >= threshold) return 'near';
  return 'ok';
}

const BAR = { over: 'bg-destructive', near: 'bg-warning', ok: 'bg-meter' } as const;
const TEXT = { over: 'text-destructive', near: 'text-warning', ok: '' } as const;
const WRAPPING_ACTION = 'h-auto max-w-full whitespace-normal [overflow-wrap:anywhere]';

type ProbeRequest =
  | { kind: 'all'; names?: undefined }
  | { kind: 'selected' | 'refresh' | 'single'; names: string[] };

function ProbeSpinner({ className }: { className?: string }) {
  return <Loader2 className={cn('motion-safe:animate-spin', className)} aria-hidden="true" />;
}

/**
 * The engine words its alerts in English only. In English they are shown as
 * they come; in Chinese the same facts (kind, mount, value, threshold) are
 * worded here, so a long alert never reads half in one language.
 */
function alertMessage(alert: HealthAlert, language: Language): string {
  if (language === 'en') return alert.message;
  const values = { value: alert.value, threshold: alert.threshold, mount: alert.mount ?? '/' };
  if (alert.type === 'disk') return tr('Disk {{mount}}: {{value}}% used (threshold {{threshold}}%)', values);
  if (alert.type === 'memory') return tr('Memory: {{value}}% used (threshold {{threshold}}%)', values);
  if (alert.type === 'cpu') return tr('CPU: {{value}}% used (threshold {{threshold}}%)', values);
  return alert.message;
}

function Gauge({ label, percent, detail, threshold, mono }:
  { label: string; percent?: number; detail?: string; threshold: number; mono?: boolean }) {
  useLocale();
  if (percent === undefined) return null;
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const level = severity(clamped, threshold);
  return (
    <div className="health-gauge grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1.5">
      <div className={cn('grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-3 text-[13px]', TEXT[level])}>
        <span className={cn('min-w-0 [overflow-wrap:anywhere]', mono && 'font-mono', level !== 'ok' && 'font-bold')}>{label}</span>
        <span className="font-bold tabular-nums">{clamped}%</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-sunk">
        <div className={cn('h-full rounded-full transition-[width]', BAR[level])}
          style={{ width: `${clamped}%` }} />
      </div>
      {detail && (
        <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {detail}
          {level !== 'ok' && tr(' · over the {{v0}}% threshold', { v0: threshold })}
        </p>
      )}
    </div>
  );
}

function HealthServerPicker({ servers, onCheck }: { servers: ServerConfig[]; onCheck: (names: string[]) => void }) {
  const language = useLocale();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const search = query.trim().toLowerCase();
  const visible = servers.filter(server => [server.name, server.host, server.category].some(value =>
    value?.toLowerCase().includes(search),
  )).sort((a, b) => a.name.localeCompare(b.name, language));
  const configured = new Set(servers.map(server => server.name));
  const targets = selected.filter(name => configured.has(name));

  return (
    <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col">
      <DialogHeader>
        <DialogTitle>{tr('Select servers to check')}</DialogTitle>
        <DialogDescription>{tr('Only selected servers will be checked.')}</DialogDescription>
      </DialogHeader>
      <Input
        aria-label={tr('Search by name, host or group')}
        placeholder={tr('Search by name, host or group')}
        value={query}
        onChange={event => setQuery(event.target.value)}
      />
      <div className="max-h-72 min-h-0 overflow-y-auto rounded-md border border-border">
        {visible.length === 0 && <p className="p-3 text-sm text-muted-foreground">{tr('No matching servers')}</p>}
        {visible.map(server => (
          <label key={server.name} className="flex cursor-pointer items-center gap-3 border-b border-border px-3 py-2.5 last:border-b-0 hover:bg-secondary">
            <input
              type="checkbox"
              className="size-4 shrink-0 accent-primary"
              checked={selected.includes(server.name)}
              onChange={event => {
                const { checked } = event.target;
                setSelected(current => checked ? [...current, server.name] : current.filter(name => name !== server.name));
              }}
            />
            <span className="min-w-0">
              <span className="block truncate text-sm font-medium">{server.name}</span>
              <span className="block truncate text-xs text-muted-foreground">{server.host}{server.category && ` · ${server.category}`}</span>
            </span>
          </label>
        ))}
      </div>
      <DialogFooter>
        <DialogClose asChild><Button variant="outline">{tr('Cancel')}</Button></DialogClose>
        <Button disabled={targets.length === 0} onClick={() => onCheck(targets)}>
          {tr('Check selected ({{count}})', { count: targets.length })}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

export function HealthPage() {
  const language = useLocale();
  const servers = useServersStore(state => state.servers);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [results, setResults] = useState<HealthResult[] | null>(null);
  const [activeProbe, setActiveProbe] = useState<ProbeRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [limits, setLimits] = useState<Thresholds>({ cpu: 80, memory: 90, disk: 85, enabled: true });
  const probing = activeProbe !== null;

  useEffect(() => {
    void thresholdsApi.get().then(r => setLimits(r.thresholds)).catch(() => {});
  }, []);

  const probe = async (request: ProbeRequest) => {
    setActiveProbe(request);
    setError(null);
    let checked: HealthResult[];
    try {
      checked = (await health.check(request.names)).results;
      setResults(current => request.kind === 'single' && current
        ? current.map(result => checked.find(answer => answer.server === result.server) ?? result)
        : checked);
    } catch (error) {
      setError((error as Error).message);
      return;
    } finally {
      setActiveProbe(null);
    }

    // Waiting for notification permission must not keep the check controls busy.
    const crossed = checked.filter(r => (r.alerts?.length ?? 0) > 0);
    if (crossed.length > 0 && await ensurePermission()) {
      for (const machine of crossed) {
        try {
          new Notification(tr('{{server}}: {{type}} over threshold', { server: machine.server, type: tr(machine.alerts![0].type) }), {
            body: machine.alerts!.map(a => alertMessage(a, language)).join('\n'),
            tag: `health:${machine.server}`,
          });
        } catch { /* Results are already visible if notifications are unavailable. */ }
      }
    }
  };

  const reachable = results?.filter(r => r.reachable).length ?? 0;
  const warned = results?.filter(r => r.reachable && (r.alerts?.length ?? 0) > 0).length ?? 0;
  const unreachable = (results?.length ?? 0) - reachable;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <PageHeader
        className="[&>div]:max-w-full"
        title={tr("Health")}
        count={results?.length}
        hint={tr("Probed when you ask. Nothing runs in the background.")}
        actions={
          <>
            <Button
              variant="outline"
              className={cn(WRAPPING_ACTION, 'min-h-9')}
              disabled={probing}
              onClick={() => void probe({ kind: 'all' })}
            >
              {activeProbe?.kind === 'all' ? <ProbeSpinner /> : <RefreshCw aria-hidden="true" />}
              {activeProbe?.kind === 'all' ? tr('Checking…') : tr('Check every server')}
            </Button>
            <Dialog open={pickerOpen} onOpenChange={setPickerOpen}>
              <DialogTrigger asChild>
                <Button className={cn(WRAPPING_ACTION, 'min-h-9 font-bold')} disabled={probing || servers.length === 0}>
                  {activeProbe?.kind === 'selected' ? <ProbeSpinner /> : <ListChecks aria-hidden="true" />}
                  {activeProbe?.kind === 'selected' ? tr('Checking…') : tr('Select servers to check')}
                </Button>
              </DialogTrigger>
              {pickerOpen && <HealthServerPicker servers={servers} onCheck={names => {
                setPickerOpen(false);
                void probe({ kind: 'selected', names });
              }} />}
            </Dialog>
          </>
        }
      />

      <div className="health-scroll flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-4 pb-10 pt-5 sm:px-8">
        {error !== null && (
          <p role="alert" className="mb-4 rounded-lg bg-destructive-light px-4 py-3 text-sm text-destructive [overflow-wrap:anywhere]">
            {tr('Health check failed: {{error}}', { error: translateError(error) })}
          </p>
        )}
        {/* The verdict before the detail: three counts you can read from the
            door, then the cards that explain them. */}
        {results !== null && results.length > 0 && (
          <div className="mb-5 flex flex-wrap items-center gap-2" aria-label={tr("Summary")}>
            <span className="inline-flex h-8 items-center gap-2 rounded-full bg-success-light px-3 text-[13px] font-bold text-success">
              <span className="h-2 w-2 rounded-full bg-success" aria-hidden="true" />
              {reachable} {tr("reachable")}</span>
            {warned > 0 && (
              <span className="inline-flex h-8 items-center gap-2 rounded-full bg-warning-light px-3 text-[13px] font-bold text-warning">
                <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                {warned} {tr("over a threshold")}</span>
            )}
            {unreachable > 0 && (
              <span className="inline-flex h-8 items-center gap-2 rounded-full bg-destructive-light px-3 text-[13px] font-bold text-destructive">
                <WifiOff className="h-3.5 w-3.5" aria-hidden="true" />
                {unreachable} {tr("unreachable")}</span>
            )}
            {probing && (
              <p role="status" className="ml-1 flex items-center gap-2 text-sm font-medium text-primary">
                <ProbeSpinner className="size-4" />{tr('Checking servers…')}
              </p>
            )}
            <Button
              size="sm"
              variant="outline"
              className={cn(WRAPPING_ACTION, 'ml-auto min-h-8')}
              disabled={probing}
              onClick={() => void probe({ kind: 'refresh', names: results.map(result => result.server) })}
            >
              {activeProbe?.kind === 'refresh' ? <ProbeSpinner /> : <RefreshCw aria-hidden="true" />}
              {activeProbe?.kind === 'refresh' ? tr('Refreshing…') : tr('Refresh current results')}
            </Button>
          </div>
        )}
        {!results?.length ? (
          probing ? (
            <div role="status" className="flex flex-1">
              <EmptyState icon={ProbeSpinner} title={tr('Checking servers…')} />
            </div>
          ) : (
            <EmptyState
              icon={HeartPulse}
              title={tr('Nothing probed yet')}
              hint={servers.length === 0
                ? tr('No servers configured yet.')
                : tr('Select the servers you want to check. Each SSH connection closes when its check is done.')}
            />
          )
        ) : (
          <div className="health-grid grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,300px),1fr))] items-start gap-4">
            {results.map(result => {
              const checking = activeProbe !== null && (activeProbe.kind === 'all' || activeProbe.names.includes(result.server));
              return (
                <article key={result.server} aria-busy={checking} className="health-card flex min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-card">
                  <div className="flex min-w-0 items-center gap-2.5 px-4 pb-3 pt-3.5">
                    <h2 className="min-w-0 truncate text-base font-bold">{result.server}</h2>
                    <span className={cn(
                      'inline-flex h-6 shrink-0 items-center rounded-md px-2 text-xs font-bold',
                      checking ? 'bg-primary/10 text-primary' : result.reachable ? 'bg-success-light text-success' : 'bg-destructive-light text-destructive'
                    )}>
                      {checking ? tr('Checking…') : result.reachable ? tr('Reachable') : tr('Unreachable')}
                    </span>
                    <button
                      type="button"
                      aria-label={tr('Recheck {{server}}', { server: result.server })}
                      title={tr("Recheck")}
                      disabled={probing}
                      className="ml-auto flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-50"
                      onClick={() => void probe({ kind: 'single', names: [result.server] })}
                    >
                      {checking ? <ProbeSpinner className="h-4 w-4" /> : <RefreshCw className="h-4 w-4" aria-hidden="true" />}
                    </button>
                  </div>

                  {result.reachable ? (
                    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3.5 px-4 pb-4">
                      {(result.alerts?.length ?? 0) > 0 && (
                        <div className="min-w-0 rounded-lg bg-warning-light px-3 py-2 text-warning">
                          {result.alerts!.map(alert => (
                            <p key={`${alert.type}:${alert.mount ?? ''}`} className="flex min-w-0 items-start gap-1.5 text-xs font-medium">
                              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                              <span className="min-w-0 [overflow-wrap:anywhere]">{alertMessage(alert, language)}</span>
                            </p>
                          ))}
                        </div>
                      )}
                      <Gauge label={tr('CPU')} percent={result.cpu?.percent} threshold={limits.cpu}
                        detail={result.load_average ? tr('load {{value}}', { value: result.load_average }) : undefined} />
                      <Gauge label={tr("Memory")} percent={result.memory?.percent} threshold={limits.memory}
                        detail={result.memory?.used_mb !== undefined && result.memory.total_mb !== undefined
                          ? tr('{{used}} of {{total}} GB', { used: Math.round(result.memory.used_mb / 1024), total: Math.round(result.memory.total_mb / 1024) })
                          : undefined} />
                      {/* Container layers and RAM filesystems are omitted by the
                          engine; persistent mounts still get individual gauges. */}
                      {result.disks?.map(disk => (
                        <Gauge key={disk.mount} label={disk.mount} mono percent={disk.percent} threshold={limits.disk}
                          detail={tr('{{used}} of {{total}}, {{avail}} free', { used: disk.used, total: disk.size, avail: disk.avail })} />
                      ))}
                    </div>
                  ) : (
                    // Unreachable is a legitimate answer, not an error: it is
                    // exactly what the operator wants to see.
                    <div className="px-4 pb-4">
                      <div className="rounded-lg border border-border bg-secondary px-3.5 py-3">
                        <p className="text-sm font-bold [overflow-wrap:anywhere]">
                          {result.error ? translateError(result.error) : tr('No answer')}
                        </p>
                        <p className="mt-1 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
                          {result.timedOut === false
                            ? tr('{{host}} · failed after {{ms}} ms', { host: result.host, ms: result.tookMs })
                            : tr('{{host}} · gave up after {{ms}} ms', { host: result.host, ms: result.tookMs })}
                        </p>
                      </div>
                    </div>
                  )}

                  <p className="mt-auto border-t border-border px-4 py-2.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {/* uptime already reads "up 42 days" — prefixing it again is
                        how you get "up up 42 days". */}
                    {result.reachable
                      ? <>{result.uptime}{tr(" · answered in {{v0}} ms", { v0: result.tookMs })}</>
                      : tr("Recheck once the host or the network is back.")}
                  </p>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
