import type { TextRef } from '@aalis/schema-i18n';
import { useState } from 'react';
import { useToast } from '../components/Toast';
import { useSessionClient } from '../connection';
import { tr } from '../language';
import { SESSION_PROTOCOL, useProvider } from '../plugins/list';
import type { SessionClient } from '../protocol/session-client';

/** 每个按钮独立等待，失败时指向负责会话协议的实例。 */
export function useSessionAction(action: TextRef, request: (client: SessionClient) => Promise<unknown>) {
  const client = useSessionClient();
  const toast = useToast();
  const source = useProvider(SESSION_PROTOCOL);
  const [busy, setBusy] = useState(false);
  const onClick = async () => {
    setBusy(true);
    try {
      await request(client);
    } catch (err) {
      toast({ kind: 'danger', text: tr('actionFailed', { action, error: (err as Error).message }), source });
    } finally {
      setBusy(false);
    }
  };
  return { busy, onClick };
}
