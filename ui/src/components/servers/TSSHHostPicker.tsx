import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { servers, type TSSHHost } from '@/lib/api';
import { tr, trn, useLocale } from '@/lib/i18n';
import { translateError } from '@/lib/connection-error';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export function TSSHHostPicker({ id, value, tsshPath, tsshConfigPath, onChange, onSelect }: {
  id?: string;
  value: string;
  tsshPath?: string;
  tsshConfigPath?: string;
  onChange: (value: string) => void;
  onSelect: (host: TSSHHost) => void;
}) {
  useLocale();
  const listId = useId();
  const container = useRef<HTMLDivElement>(null);
  const [reload, setReload] = useState(0);
  const [open, setOpen] = useState(true);
  const [active, setActive] = useState(-1);
  const scope = JSON.stringify([tsshPath ?? '', tsshConfigPath ?? '']);
  const [state, setState] = useState<{ scope: string; hosts: TSSHHost[]; loading: boolean; error: string | null }>({
    scope, hosts: [], loading: true, error: null,
  });

  useEffect(() => {
    const controller = new AbortController();
    setState({ scope, hosts: [], loading: true, error: null });
    setActive(-1);
    // Avoid starting a process for every keystroke in an executable/config path.
    const timer = setTimeout(() => {
      void servers.listTsshHosts({ tsshPath, tsshConfigPath }, controller.signal).then(
        ({ hosts }) => { if (!controller.signal.aborted) setState({ scope, hosts, loading: false, error: null }); },
        (error: Error) => { if (!controller.signal.aborted) setState({ scope, hosts: [], loading: false, error: error.message }); },
      );
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [scope, tsshPath, tsshConfigPath, reload]);

  // A changed path must never display the previous config's list, even for one render.
  const current = state.scope === scope ? state : { hosts: [], loading: true, error: null };
  const query = value.trim().toLowerCase();
  const matches = current.hosts.filter(host => [host.alias, host.host, host.user, host.group]
    .some(text => text.toLowerCase().includes(query)));
  const choose = (host: TSSHHost) => { onSelect(host); setOpen(false); setActive(-1); };
  const showList = open && !current.loading && !current.error && matches.length > 0;

  return <div ref={container} className="grid gap-2" onBlur={event => {
    if (!container.current?.contains(event.relatedTarget as Node | null)) setOpen(false);
  }}>
    <div className="flex items-center gap-2">
      <div className="relative min-w-0 flex-1">
        <Input id={id} required role="combobox" autoComplete="off" value={value}
          aria-expanded={showList} aria-controls={showList ? listId : undefined} aria-autocomplete="list"
          aria-activedescendant={showList && active >= 0 ? `${listId}-${active}` : undefined}
          placeholder={tr('Search tssh aliases, hosts, users or groups')}
          className="pr-8" onFocus={() => setOpen(true)}
          onChange={event => { onChange(event.target.value); setActive(-1); setOpen(true); }}
          onKeyDown={event => {
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setOpen(false); }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault(); setOpen(true);
              setActive(index => !matches.length ? -1 : index < 0
                ? event.key === 'ArrowDown' ? 0 : matches.length - 1
                : (index + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
            }
            if (event.key === 'Enter' && showList && active >= 0 && matches[active]) {
              event.preventDefault(); choose(matches[active]);
            }
          }} />
        <button type="button" aria-label={tr('Show configured tssh hosts')} className="absolute inset-y-0 right-1 px-1.5 text-muted-foreground"
          onClick={() => { setOpen(true); setActive(-1); container.current?.querySelector('input')?.focus(); }}>
          <ChevronDown className="h-4 w-4" />
        </button>
      </div>
      <Button type="button" variant="outline" size="icon" aria-disabled={current.loading}
        aria-label={tr('Reload tssh hosts')} title={tr('Reload tssh hosts')}
        onClick={() => { if (!current.loading) { setReload(version => version + 1); setOpen(true); } }}>
        <RefreshCw className={`h-4 w-4 ${current.loading ? 'animate-spin' : ''}`} />
      </Button>
    </div>
    <div aria-live="polite" className="text-xs text-muted-foreground">
      {current.loading ? tr('Reading configured tssh hosts…') : current.error
        ? <p className="break-words text-destructive">{translateError(current.error)}</p>
        : trn(current.hosts.length, '{{n}} configured tssh host. Select one or enter an alias.', '{{n}} configured tssh hosts. Select one or enter an alias.')}
    </div>
    {showList && <div id={listId} role="listbox" aria-label={tr('Configured tssh hosts')}
      className="max-h-48 overflow-y-auto rounded-md border border-border bg-card">
      {matches.map((host, index) => <button key={host.alias} id={`${listId}-${index}`} type="button" role="option"
        aria-selected={host.alias === value} onMouseDown={event => event.preventDefault()}
        onMouseMove={() => setActive(index)} onClick={() => choose(host)}
        ref={element => { if (showList && index === active) element?.scrollIntoView({ block: 'nearest' }); }}
        className={`block w-full border-b border-border-subtle px-3 py-2 text-left last:border-0 hover:bg-accent ${index === active ? 'bg-accent' : ''}`}>
        <span className="block truncate text-sm font-medium">{host.alias}</span>
        <span className="block truncate text-xs text-muted-foreground">
          {host.user ? `${host.user}@` : ''}{host.host}{host.port ? `:${host.port}` : ''}{host.group ? ` · ${host.group}` : ''}
        </span>
      </button>)}
    </div>}
    {!current.loading && !current.error && (!current.hosts.length || (open && !matches.length)) && <p className="text-xs text-muted-foreground">
      {current.hosts.length ? tr('No matching tssh host. You can still enter an exact alias.')
        : tr('No hosts found. Check the tssh config path or enter an alias manually.')}
    </p>}
  </div>;
}
