import { tr } from './i18n';

/** Local diagnostics get context; preserve exact tool/network details for troubleshooting. */
export function translateError(message: string): string {
  if (message === 'Could not read tssh hosts. Check tssh version and config path.') {
    return tr('Could not read tssh hosts. Check tssh version and config path.');
  }
  if (message.startsWith('Cannot start tssh')) {
    return tr('Cannot start tssh. Check its executable path. Details: {{detail}}', { detail: message });
  }
  if (message.startsWith('Command timeout after')) {
    return tr('Connection or command timed out. Details: {{detail}}', { detail: message });
  }
  if (/host key/i.test(message)) {
    return tr('Host key verification failed. Verify the server identity and trust settings. Details: {{detail}}', { detail: message });
  }
  if (/authentication/i.test(message)) {
    return tr('Authentication failed. Check credentials or the SSH Agent. Details: {{detail}}', { detail: message });
  }
  return message;
}
