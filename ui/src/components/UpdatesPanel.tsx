import { ExternalLink, Loader2, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { useAppUpdate } from '@/stores/appUpdate.store';
import { tr, useLocale } from '@/lib/i18n';

function when(iso: string | undefined): string {
  if (!iso) return tr('not yet');
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? tr('not yet') : date.toLocaleString(document.documentElement.lang);
}

/** Shown when the desktop control plane provides upstream release notices. */
export function UpdatesPanel() {
  useLocale();
  const { info, busy, error, check } = useAppUpdate();
  if (!info) return null;

  const checking = info.status === 'checking';
  const failed = error || info.error;

  return (
    <div className="max-w-3xl space-y-4">
      <div className="rounded-lg border border-border bg-card p-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h2 className="text-sm font-medium">SSH Manager {info.currentVersion}</h2>
          {info.channel === 'preview' && <Badge variant="secondary">{tr('preview build')}</Badge>}
        </div>
        <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
          {tr('The app checks GitHub for new upstream releases. Review the release notes to decide which changes to merge.')}
        </p>
      </div>

      <div className="rounded-lg border border-border bg-card p-4" aria-live="polite">
        <div className="flex flex-wrap items-center gap-3">
          <p className="min-w-0 flex-1 text-sm font-medium">
            {checking ? tr('Checking for updates…')
              : failed ? tr('Could not check for updates.')
              : info.version ? tr('Upstream version {{version}} is available', { version: info.version })
              : info.checkedAt ? tr('No newer upstream release found.') : tr('Not checked yet.')}
          </p>
          <Button size="sm" variant="outline" disabled={busy || checking} onClick={() => void check()}>
            {checking ? <Loader2 className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
            {tr('Check now')}
          </Button>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border-subtle pt-3 text-xs text-muted-foreground">
          <p>{tr('Last checked')}{': '}{when(info.checkedAt)}</p>
          {info.releaseUrl && (
            <a
              className="inline-flex items-center gap-1 text-foreground underline underline-offset-2"
              href={info.releaseUrl}
              target="_blank"
              rel="noreferrer"
            >
              {tr('View upstream release')}
              <ExternalLink className="size-3" aria-hidden="true" />
            </a>
          )}
        </div>

        {failed && (
          <p role="alert" className="mt-3 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
            {failed}
          </p>
        )}
      </div>

      <p className="text-xs leading-relaxed text-muted-foreground">
        {tr('The app checks at startup and every six hours, and sends one notification per new version.')}
      </p>
    </div>
  );
}
