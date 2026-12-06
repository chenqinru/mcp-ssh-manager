import { useState } from 'react';
import { servers, type ServerConfig } from '@/lib/api';
import { tr, useLocale } from '@/lib/i18n';
import { translateError } from '@/lib/connection-error';

type TestResult = { ok: true; tookMs: number } | { ok: false; message: string };

export function useConnectionTest(config: ServerConfig, useSavedConfig: boolean) {
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<{ config: ServerConfig; result: TestResult } | null>(null);
  const test = async () => {
    setTesting(true);
    setTested(null);
    try {
      const answer = await servers.testConnection(config, useSavedConfig);
      setTested({ config, result: { ok: true, tookMs: answer.tookMs } });
    } catch (error) {
      setTested({ config, result: { ok: false, message: (error as Error).message } });
    } finally {
      setTesting(false);
    }
  };
  return { testing, result: tested?.config === config ? tested.result : null, test };
}

export function ConnectionTestResult({ result }: { result: TestResult | null }) {
  useLocale();
  if (!result) return null;
  return <p role={result.ok ? 'status' : 'alert'} className={`break-words text-sm ${result.ok ? 'text-success' : 'text-destructive'}`}>
    {result.ok ? tr('Connection successful · {{ms}} ms', { ms: result.tookMs })
      : tr('Connection failed: {{error}}', { error: translateError(result.message) })}
  </p>;
}
