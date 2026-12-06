import { cloneElement, useEffect, useId, useState, type ReactElement } from 'react';
import { ChevronDown, LockKeyhole, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { servers as api, state, type ServerConfig } from '@/lib/api';
import { tr, useLocale } from '@/lib/i18n';
import { translateError } from '@/lib/connection-error';
import { useServersStore } from '@/stores/servers.store';
import { ConnectionTestResult, useConnectionTest } from './ConnectionTest';
import { TSSHHostPicker } from './TSSHHostPicker';

export type ServerPermissions = Pick<ServerConfig, 'mode' | 'approval' | 'allowPatterns' | 'denyPatterns'>;
export const DEFAULT_SERVER_PERMISSIONS: ServerPermissions = { mode: 'readonly', approval: 'never' };
const BLANK: ServerConfig = { id: '', name: '', host: '', port: 22, username: '', ...DEFAULT_SERVER_PERMISSIONS };
const inputClass = 'w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs focus-visible:outline-2 focus-visible:outline-ring';
const selectClass = 'w-full rounded-md border border-input bg-card px-3 py-2 text-sm text-card-foreground shadow-xs focus-visible:outline-2 focus-visible:outline-ring';

export function ServerDialog({ server, prefill, onClose, onSaved }: {
  server: ServerConfig | null;
  prefill?: Partial<ServerConfig>;
  onClose: () => void;
  onSaved: () => void;
}) {
  useLocale();
  const [draft, setDraft] = useState<ServerConfig>(server ?? { ...BLANK, ...prefill });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const connection = useConnectionTest(draft, Boolean(server));
  const isTssh = draft.backend === 'tssh';
  const canConnect = Boolean(draft.host.trim()) && (isTssh || (
    Boolean(draft.username.trim()) && Number.isInteger(draft.port) && draft.port >= 1 && draft.port <= 65535
  ));
  const existingServers = useServersStore(store => store.servers);
  const update = (patch: Partial<ServerConfig>) => setDraft(current => ({ ...current, ...patch }));
  const set = <K extends keyof ServerConfig>(key: K, value: ServerConfig[K]) => update({ [key]: value });

  // An agent key (the public key of one identity the SSH agent holds) cannot be combined with a
  // password, a private key or agent forwarding: the engine refuses the connection. The form
  // makes the choice once, here, instead of letting the connection fail later.
  const usesAgentKey = !isTssh && Boolean(draft.agentPublicKeyPath?.trim());
  const hasOtherCredential = Boolean(draft.password || draft.privateKey?.trim() || draft.forwardAgent);
  const willDropSaved = usesAgentKey && Boolean(draft.hasPassword || server?.privateKey?.trim());
  const [agentSocket, setAgentSocket] = useState<boolean | null>(null);
  useEffect(() => {
    if (!usesAgentKey || agentSocket !== null) return;
    void state.options().then(options => setAgentSocket(options.agentSocket !== false)).catch(() => {});
  }, [usesAgentKey, agentSocket]);

  const save = async () => {
    setSaving(true); setError(null);
    try { await api.save(draft); onSaved(); }
    catch (cause) { setError((cause as Error).message); }
    finally { setSaving(false); }
  };

  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><LockKeyhole className="h-5 w-5 text-primary" />{server ? tr("Edit {{v0}}", { v0: server.name }) : tr("Add a server")}</DialogTitle>
          <DialogDescription>{isTssh
            ? tr("Use a host alias you already connect to with tssh. Its address and authentication stay in your tssh configuration.")
            : tr("Credentials stay encrypted on this machine. Leave a password or passphrase blank to keep its saved value.")}</DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={event => { event.preventDefault(); void save(); }}>
          <fieldset disabled={saving || connection.testing} className="contents">
            <div className="grid grid-cols-2 gap-3">
              <Field label={tr("Name")}><Input required value={draft.name} disabled={Boolean(server)} placeholder="production"
                onChange={e => set('name', e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''))} /></Field>
              <Field label={tr("Group")}><Input value={draft.category ?? ''} placeholder={tr("optional")} onChange={e => set('category', e.target.value)} /></Field>
            </div>
            <Field label={tr("Connection backend")}><select className={selectClass} value={draft.backend ?? 'ssh2'}
              onChange={event => set('backend', event.target.value as ServerConfig['backend'])}>
              <option value="ssh2">{tr("Built-in SSH")}</option><option value="tssh">tssh</option>
            </select></Field>
            {isTssh ? <>
              <Field label={tr("tssh host alias")} hint={tr("Hosts are read by tssh from your existing configuration. Selecting one does not copy credentials.")}>
                <TSSHHostPicker value={draft.host} tsshPath={draft.tsshPath} tsshConfigPath={draft.tsshConfigPath}
                  onChange={value => set('host', value)} onSelect={host => {
                    const base = host.alias.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'tssh_server';
                    let suggested = base;
                    for (let suffix = 2; existingServers.some(item => item.name === suggested); suffix++) {
                      suggested = `${base}_${suffix}`;
                    }
                    update({ host: host.alias, name: draft.name || suggested, category: draft.category || host.group });
                  }} />
              </Field>
              <Field label={tr("tssh executable")} hint={tr("Optional. Set an absolute path if tssh is not in the application's PATH.")}>
                <Input value={draft.tsshPath ?? ''} placeholder="/opt/homebrew/bin/tssh" onChange={e => set('tsshPath', e.target.value)} />
              </Field>
              <Field label={tr("tssh config file")} hint={tr("Optional. Leave blank to use tssh's usual configuration.")}>
                <Input value={draft.tsshConfigPath ?? ''} placeholder="~/.ssh/config" onChange={e => set('tsshConfigPath', e.target.value)} />
              </Field>
              <p className="text-xs leading-relaxed text-muted-foreground">{tr("Supports MCP commands, interactive terminals and SFTP files. Trust host keys in tssh first; MCP commands require unattended authentication.")}</p>
              {server && server.backend !== 'tssh' && <p className="text-xs text-warning">{tr("Saving with tssh clears this entry's previous SSH login fields. Authentication will use your tssh configuration.")}</p>}
            </> : <>
              <div className="grid grid-cols-[1fr_6rem] gap-3">
                <Field label={tr("Host")}><Input required value={draft.host} placeholder="example.com" onChange={e => set('host', e.target.value)} /></Field>
                <Field label={tr("Port")}><Input required type="number" min={1} max={65535} value={draft.port || ''} onChange={e => set('port', Number(e.target.value))} /></Field>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Field label={tr("User")}><Input required value={draft.username} autoComplete="off" onChange={e => set('username', e.target.value)} /></Field>
                <Field label={tr("Password")}><Input type="password" autoComplete="new-password" disabled={usesAgentKey}
                  placeholder={usesAgentKey ? tr("Not used with an agent key") : server ? tr("unchanged") : tr("optional")} onChange={e => set('password', e.target.value)} /></Field>
              </div>
              <Field label={tr("Private key")}><Input value={usesAgentKey ? '' : draft.privateKey ?? ''} disabled={usesAgentKey}
                placeholder={usesAgentKey ? tr("Not used with an agent key") : "~/.ssh/id_ed25519"} onChange={e => set('privateKey', e.target.value)} /></Field>
              <Field label={tr("Key passphrase")}><Input type="password" autoComplete="new-password" placeholder={server ? tr("unchanged") : tr("if your key is encrypted")} onChange={e => set('passphrase', e.target.value)} /></Field>
              <Field label={tr("Agent public key")}
                hint={hasOtherCredential && !usesAgentKey
                  ? tr("Clear the password, the private key and agent forwarding to use an agent key.")
                  : tr("Use one identity held by your SSH agent: the private key never reaches this application. Path of its .pub file.")}>
                <Input value={draft.agentPublicKeyPath ?? ''} disabled={hasOtherCredential && !usesAgentKey} placeholder="~/.ssh/id_ed25519.pub"
                  onChange={e => set('agentPublicKeyPath', e.target.value)} /></Field>
              {usesAgentKey && agentSocket === false && <p role="status" className="text-xs text-destructive">
                {tr("No SSH agent is visible to this application (SSH_AUTH_SOCK is empty): the connection will fail until one is running.")}</p>}
              {willDropSaved && <p role="status" className="text-xs text-muted-foreground">
                {tr("Saving removes the password and the private key saved for this server: an agent key cannot be combined with them.")}</p>}
            </>}
            <Field label={tr("Default directory")}><Input value={draft.defaultDirectory ?? ''} placeholder="/var/www" onChange={e => set('defaultDirectory', e.target.value)} /></Field>

            <ServerPermissionsFields value={draft} onChange={update} />

            <details className="rounded-lg border border-border">
              <summary className="flex cursor-pointer list-none items-center justify-between p-3 text-sm font-medium">{tr("Advanced connection settings")} <ChevronDown className="h-4 w-4" /></summary>
              <div className="grid gap-3 border-t border-border p-3">
                <Field label={tr("Description")}><Input value={draft.description ?? ''} onChange={e => set('description', e.target.value)} /></Field>
                {!isTssh && <>
                  <Field label={tr("Jump server")} hint={tr("Name of another configured server to connect through.")}><Input value={draft.proxyJump ?? ''} placeholder="bastion" onChange={e => set('proxyJump', e.target.value)} /></Field>
                  <Field label={tr("Proxy command")}><Input value={draft.proxyCommand ?? ''} placeholder="ssh -W %h:%p bastion" onChange={e => set('proxyCommand', e.target.value)} /></Field>
                </>}
                <Field label={tr("Remote platform")}><select className={selectClass} value={draft.platform ?? 'linux'} onChange={e => set('platform', e.target.value)}>
                  <option value="linux">Linux / Unix</option><option value="windows">Windows</option><option value="darwin">macOS</option>
                </select></Field>
                {!isTssh && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={usesAgentKey ? false : draft.forwardAgent ?? false} disabled={usesAgentKey} onChange={e => set('forwardAgent', e.target.checked)} /> {tr("Forward the SSH agent")}</label>}
                <Field label={tr("Audit log path")}><Input value={draft.auditLog ?? ''} placeholder="/path/to/audit.jsonl" onChange={e => set('auditLog', e.target.value)} /></Field>
              </div>
            </details>
          </fieldset>
          {error && <p role="alert" className="text-sm text-destructive">{translateError(error)}</p>}
          <ConnectionTestResult result={connection.result} />
          <p className="text-xs text-muted-foreground">{tr("Test connection runs a read-only login check without saving this form.")}</p>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>{tr("Cancel")}</Button>
            <Button type="button" variant="outline" disabled={saving || connection.testing || !canConnect}
              onClick={() => void connection.test()}>{connection.testing ? tr("Testing…") : tr("Test connection")}</Button>
            <Button type="submit" disabled={saving || connection.testing || !draft.name || !canConnect}>{saving ? tr("Saving…") : tr("Save")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ServerPermissionsFields({ value, onChange, disabled }: {
  value: ServerPermissions;
  onChange: (patch: Partial<ServerPermissions>) => void;
  disabled?: boolean;
}) {
  useLocale();
  return <fieldset disabled={disabled} className="grid gap-3 rounded-lg border border-border bg-sidebar p-3">
    <legend className="flex items-center gap-1.5 px-1 text-sm font-medium"><ShieldCheck className="h-4 w-4" /> {tr("Agent permissions")}</legend>
    <div className="grid grid-cols-2 gap-3">
      <Field label={tr("Mode")}><select className={selectClass} value={value.mode ?? 'unrestricted'} onChange={e => onChange({ mode: e.target.value as ServerConfig['mode'] })}>
        <option value="unrestricted">{tr("Unrestricted")}</option><option value="readonly">{tr("Read only")}</option><option value="restricted">{tr("Restricted")}</option>
      </select></Field>
      <Field label={tr("Approval")}><select className={selectClass} value={value.approval ?? 'never'} onChange={e => onChange({ approval: e.target.value as ServerConfig['approval'] })}>
        <option value="never">{tr("Off")}</option><option value="destructive">{tr("Destructive requests")}</option><option value="always">{tr("Every request")}</option>
      </select></Field>
    </div>
    <p className="text-xs leading-relaxed text-muted-foreground">{value.approval && value.approval !== 'never'
      ? tr("Requests needing approval wait for you. If the control plane is unavailable, they are refused.")
      : tr("Agents can work without this interface. Turn on approval when you want to review their requests.")}</p>
    {value.mode === 'restricted' && <>
      <Patterns label={tr("Allowed command patterns")} value={value.allowPatterns} onChange={allowPatterns => onChange({ allowPatterns })} />
      <p className="text-xs text-muted-foreground">{tr("One regular expression per line. With no allowed patterns, all commands are refused.")}</p>
    </>}
    {(value.mode !== 'unrestricted' || (value.denyPatterns?.length ?? 0) > 0) &&
      <Patterns label={tr("Denied command patterns")} value={value.denyPatterns} onChange={denyPatterns => onChange({ denyPatterns })} />}
  </fieldset>;
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactElement<{ id?: string }> }) {
  useLocale();
  const id = useId();
  return <div className="grid gap-1.5"><label htmlFor={id} className="text-sm font-medium">{label}</label>{cloneElement(children, { id })}{hint && <p className="text-xs text-muted-foreground">{hint}</p>}</div>;
}
function Patterns({ label, value, onChange }: { label: string; value?: string[]; onChange: (value: string[]) => void }) {
  useLocale();
  // Keep the editable text until blur: splitting on each keystroke eats the newline.
  const [text, setText] = useState((value ?? []).join('\n'));
  return <Field label={label}><textarea className={`${inputClass} min-h-20 font-mono text-xs`} value={text}
    onChange={e => setText(e.target.value)} onBlur={() => onChange(text.split('\n').map(line => line.trim()).filter(Boolean))} /></Field>;
}
