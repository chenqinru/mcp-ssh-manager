import { Download, ExternalLink, Loader2, RefreshCw, RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { useAppUpdate } from '@/stores/appUpdate.store';
import { useWorkspace } from '@/stores/workspace';
import { tr, trn, useLocale } from '@/lib/i18n';

function when(iso: string | undefined): string {
  if (!iso) return tr('not yet');
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? tr('not yet') : date.toLocaleString(document.documentElement.lang);
}

function unavailable(reason: string | undefined): string {
  switch (reason) {
    case 'mac-translocated':
      return tr('Move SSH Manager to Applications and reopen it to update in the app.');
    case 'appimage-required':
      return tr('In-app updates require the AppImage on Linux.');
    case 'install-path-unwritable':
      return tr('The installation location is not writable.');
    default:
      return tr('In-app updates are unavailable for this installation.');
  }
}

export function UpdatesPanel() {
  useLocale();
  const { info, busy, error, check, download, install } = useAppUpdate();
  const pending = useWorkspace(s => s.pendingCount);
  if (!info) return null;

  const { supported, status, version, installing } = info;
  const checking = status === 'checking';
  const downloading = status === 'downloading';
  const ready = status === 'ready';
  const canDownload = supported && version && (status === 'available' || status === 'error');
  const percent = info.percent ?? 0;
  const failed = error || info.error;

  return (
    <div className="max-w-3xl space-y-4">
      <div className="rounded-lg border border-border bg-card p-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h2 className="text-sm font-medium">SSH Manager {info.currentVersion}</h2>
          {info.channel === 'preview' && <Badge variant="secondary">{tr('preview build')}</Badge>}
        </div>
        <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
          {info.channel === 'preview'
            ? tr('You are on a preview. You will be offered newer previews and the stable release when it comes out.')
            : tr('You receive stable releases.')}
        </p>
      </div>

      <div className="rounded-lg border border-border bg-card p-4" aria-live="polite">
        {!supported ? (
          <div className="flex flex-wrap items-center gap-3">
            <p className="min-w-0 flex-1 text-sm font-medium">{unavailable(info.reason)}</p>
            <Button size="sm" asChild>
              <a href={info.releases} target="_blank" rel="noreferrer">
                {tr('Download from GitHub Releases')}<ExternalLink aria-hidden="true" />
              </a>
            </Button>
          </div>
        ) : installing ? (
          <p className="flex items-center gap-2 text-sm font-medium">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />{tr('Restarting to update…')}
          </p>
        ) : downloading ? (
          <div>
            <p className="text-sm font-medium">{tr('Downloading version {{version}}… {{percent}}%', { version, percent })}</p>
            <div
              role="progressbar"
              aria-label={tr('Download')}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted"
            >
              <div className="h-full bg-primary transition-[width]" style={{ width: `${percent}%` }} />
            </div>
          </div>
        ) : ready ? (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">{tr('Version {{version}} is ready to install', { version })}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">{tr('The update installs when you choose to restart.')}</p>
              </div>
              <Button
                size="sm"
                disabled={busy}
                aria-describedby={pending > 0 ? 'update-pending-approvals' : undefined}
                onClick={() => void install()}
              >
                <RotateCw aria-hidden="true" />{tr('Restart to update')}
              </Button>
            </div>
            {pending > 0 && (
              <p id="update-pending-approvals" role="alert" className="rounded-md border border-border bg-muted px-3 py-2 text-xs">
                {trn(pending,
                  '{{n}} command is waiting for your decision. Restarting drops it: the agent will be told no.',
                  '{{n}} commands are waiting for your decision. Restarting drops them: the agents will be told no.')}
              </p>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">
                {checking ? tr('Checking for updates…')
                  : failed && !version ? tr('Could not check for updates.')
                  : failed ? tr('Could not complete the update.')
                  : version ? tr('Version {{version}} is available', { version })
                  : info.checkedAt ? tr('No newer release found.') : tr('Not checked yet.')}
              </p>
              {canDownload && !failed && (
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {tr('Downloading does not change anything you are running; you choose when to restart.')}
                </p>
              )}
            </div>
            <Button size="sm" variant="outline" disabled={busy || checking} onClick={() => void check()}>
              {checking ? <Loader2 className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
              {tr('Check now')}
            </Button>
            {canDownload && (
              <Button size="sm" disabled={busy} onClick={() => void download()}>
                <Download aria-hidden="true" />{tr('Download {{version}}', { version })}
              </Button>
            )}
          </div>
        )}

        {supported && (
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border-subtle pt-3 text-xs text-muted-foreground">
            <p>{tr('Last checked')}{': '}{when(info.checkedAt)}</p>
            <a
              className="inline-flex items-center gap-1 text-foreground underline underline-offset-2"
              href={info.releaseUrl ?? info.releases}
              target="_blank"
              rel="noreferrer"
            >
              {info.releaseUrl ? tr('View release page') : tr('All releases')}
              <ExternalLink className="size-3" aria-hidden="true" />
            </a>
          </div>
        )}

        {failed && (
          <p role="alert" className="mt-3 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
            {failed}
          </p>
        )}
      </div>

      {supported && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          {tr('The app checks at startup and every six hours, and sends one notification per new version.')}
        </p>
      )}
    </div>
  );
}
