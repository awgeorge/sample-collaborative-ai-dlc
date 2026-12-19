import { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { intentExecutionDisabledReason } from '@/lib/intentActions';
import { Alert } from '@/components/ui/alert';
import { IntentActionsMenu } from './IntentActionsMenu';
import { intentsService, type Intent } from '@/services/intents';

// Recover the listener for the displayed run. A stage retry uses rewind instead.
export function useHostedRecovery(intent: Intent | undefined | null, reload: () => Promise<void>) {
  const version = intent?.hostedCopilot?.runVersion;
  const [result, setResult] = useState<{ version: string; pending?: boolean; error?: string }>();
  if (
    !version ||
    !intent ||
    intentExecutionDisabledReason(intent) ||
    !['CREATED', 'RUNNING', 'WAITING'].includes(intent.status)
  )
    return null;

  const current = result?.version === version ? result : null;
  const request = async () => {
    setResult({ version, pending: true });
    try {
      await intentsService.recover(intent.projectId, intent.id, version);
      setResult({ version });
    } catch (error) {
      setResult({
        version,
        error: error instanceof Error ? error.message : 'Could not request recovery',
      });
      return;
    }
    // The provider reports refresh errors separately from an accepted request.
    await reload().catch(() => {});
  };
  const pending = Boolean(current?.pending);
  return {
    action: { onClick: () => void request(), pending, disabled: pending },
    item: (
      <IntentActionsMenu.Item disabled={pending} onSelect={() => void request()}>
        <RefreshCw aria-hidden="true" />
        Recover run
      </IntentActionsMenu.Item>
    ),
    notice: current && !pending && (
      <Alert
        live
        tone={current.error ? 'danger' : 'info'}
        title={current.error ?? 'Recovery requested. The controller will check the saved run.'}
      />
    ),
  };
}
