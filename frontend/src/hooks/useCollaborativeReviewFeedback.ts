import { useCallback, useEffect, useState } from 'react';
import { simpleDiffStringWithCursor } from 'lib0/diff';
import { intentsService } from '@/services/intents';
import { seedYjsDocumentIfEmpty } from '@/lib/yjsSeed';
import { useAutoSave } from '@/hooks/useAutoSave';
import { useYjsDocument } from '@/hooks/useYjsDocument';
import { generateColor } from '@/utils/colors';

export function useCollaborativeReviewFeedback({
  projectId,
  intentId,
  humanTaskId,
  userName,
  enabled,
  draftFeedback,
}: {
  projectId: string;
  intentId: string;
  humanTaskId: string;
  userName: string;
  enabled: boolean;
  draftFeedback?: string | null;
}) {
  const docId = enabled ? `intent-review-${intentId}-${humanTaskId}` : null;
  const {
    doc,
    synced,
    awareness,
    remoteUsers,
    documentReadOnly,
    localRevision,
    flushDocument,
    beforeDisconnect,
  } = useYjsDocument(docId, userName, generateColor(userName || humanTaskId), {
    intentId,
    projectId,
  });
  const [feedback, setFeedbackState] = useState('');

  useEffect(() => {
    setFeedbackState('');
  }, [docId]);

  useEffect(() => {
    if (!doc || !docId) return;
    const text = doc.getText('feedback');
    const update = () => setFeedbackState(text.toString());
    text.observe(update);
    update();
    return () => text.unobserve(update);
  }, [doc, docId]);

  const canBackup = enabled && draftFeedback !== undefined && !documentReadOnly;
  const backupEnabled = canBackup && synced;
  useEffect(() => {
    if (!backupEnabled || !draftFeedback) return;
    // A cleared checkpoint still has Yjs history. Only an untouched room
    // can be initialized from the gate, including on simultaneous joins.
    seedYjsDocumentIfEmpty(doc, (seed) => seed.getText('feedback').insert(0, draftFeedback));
  }, [backupEnabled, doc, draftFeedback]);

  // Native-textarea fallback for isolated tests. The production editor binds
  // directly to this Y.Text and does not call this whole-value setter.
  const setFeedback = useCallback(
    (value: string, cursorPos?: number) => {
      if (!doc || !docId) {
        setFeedbackState(value);
        return;
      }
      const text = doc.getText('feedback');
      const current = text.toString();
      if (current === value) return;
      const diff = simpleDiffStringWithCursor(current, value, cursorPos ?? value.length);
      doc.transact(() => {
        if (diff.remove > 0) text.delete(diff.index, diff.remove);
        if (diff.insert) text.insert(diff.index, diff.insert);
      });
    },
    [doc, docId],
  );

  const getFeedback = useCallback(
    () => (doc && docId ? doc.getText('feedback').toString() : feedback),
    [doc, docId, feedback],
  );

  useAutoSave(
    () => (backupEnabled ? { feedback: getFeedback() } : null),
    async () => {
      await flushDocument();
      // Include edits that arrived while waiting for the checkpoint.
      const draft = { feedback: getFeedback() };
      await intentsService.saveGateDraft(projectId, intentId, humanTaskId, draft);
      return draft;
    },
    [canBackup ? localRevision : 0],
    {
      enabled: backupEnabled,
      skipInitial: true,
      resetKey: doc,
      beforeDisconnect: canBackup ? beforeDisconnect : undefined,
    },
  );

  return {
    feedback,
    documentReadOnly,
    feedbackText: docId ? doc.getText('feedback') : undefined,
    setFeedback,
    getFeedback,
    synced,
    awareness,
    remoteUsers,
  };
}
