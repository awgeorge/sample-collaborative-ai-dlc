import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { useCollaborativeReviewFeedback } from './useCollaborativeReviewFeedback';

const save = vi.hoisted(() => vi.fn());
vi.mock('@/services/intents', () => ({ intentsService: { saveGateDraft: save } }));
vi.mock('@/contexts/SpacePermissionsContext', () => ({
  useSpacePermissions: () => ({ readOnly: false }),
}));
const room = vi.hoisted(() => ({
  doc: null as Y.Doc | null,
  synced: true,
  documentReadOnly: false,
  localRevision: 0,
  flushDocument: vi.fn(),
}));
vi.mock('./useYjsDocument', () => ({ useYjsDocument: () => room }));
const props = { projectId: 'p', intentId: 'i', humanTaskId: 'one', userName: 'Sam', enabled: true };
const advance = async () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(2500);
  });

beforeEach(() => {
  vi.useFakeTimers();
  save.mockReset().mockResolvedValue({});
  room.flushDocument.mockReset().mockResolvedValue(undefined);
  Object.assign(room, {
    doc: new Y.Doc(),
    synced: true,
    documentReadOnly: false,
    localRevision: 0,
  });
});
afterEach(() => vi.useRealTimers());

it('waits for initial sync and keeps concurrent recovery of the same backup idempotent', async () => {
  room.synced = false;
  const hook = () => useCollaborativeReviewFeedback({ ...props, draftFeedback: 'Revise' });
  const a = renderHook(hook);
  expect(a.result.current.getFeedback()).toBe('');
  room.synced = true;
  a.rerender();
  const first = room.doc!;
  room.doc = new Y.Doc();
  const b = renderHook(hook);
  act(() => Y.applyUpdate(room.doc!, Y.encodeStateAsUpdate(first)));
  expect(b.result.current.feedback).toBe('Revise');
  await advance();
  expect(save).not.toHaveBeenCalled();
});

it.each(['newer text', ''])(
  'preserves checkpoint contents %j when a stale backup arrives',
  (value) => {
    const text = room.doc!.getText('feedback');
    text.insert(0, 'earlier');
    text.delete(0, text.length);
    if (value) text.insert(0, value);
    const editor = renderHook(() =>
      useCollaborativeReviewFeedback({ ...props, draftFeedback: 'stale' }),
    );
    expect(editor.result.current.getFeedback()).toBe(value);
  },
);

it('saves the merged checkpoint and an explicit clear, only after local changes', async () => {
  const h = renderHook(() => useCollaborativeReviewFeedback({ ...props, draftFeedback: null }));
  const text = room.doc!.getText('feedback');
  act(() => text.insert(0, 'Shared'));
  await advance();
  expect(save).not.toHaveBeenCalled();
  room.flushDocument.mockImplementationOnce(async () => {
    text.insert(text.length, ' merged');
  });
  act(() => h.result.current.setFeedback('Shared edits'));
  room.localRevision++;
  h.rerender();
  await advance();
  expect(save).toHaveBeenCalledWith('p', 'i', 'one', { feedback: 'Shared edits merged' });
  act(() => h.result.current.setFeedback(''));
  room.localRevision++;
  h.rerender();
  await advance();
  expect(save).toHaveBeenLastCalledWith('p', 'i', 'one', { feedback: '' });
  expect(room.flushDocument).toHaveBeenCalledTimes(2);
});

it('finishes a pending save against its original gate when switching reviews', async () => {
  let release!: () => void;
  room.flushDocument.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  const h = renderHook(
    ({ humanTaskId, draftFeedback }) =>
      useCollaborativeReviewFeedback({ ...props, humanTaskId, draftFeedback }),
    { initialProps: { humanTaskId: 'one', draftFeedback: 'First' } },
  );
  act(() => h.result.current.setFeedback('First edited'));
  room.localRevision++;
  h.rerender({ humanTaskId: 'one', draftFeedback: 'First' });
  await advance();
  expect(save).not.toHaveBeenCalled();
  Object.assign(room, { doc: new Y.Doc(), localRevision: 0 });
  h.rerender({ humanTaskId: 'two', draftFeedback: 'Next' });
  await act(async () => {
    release();
  });
  expect(h.result.current.feedback).toBe('Next');
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith('p', 'i', 'one', { feedback: 'First edited' });
});

it.each(['legacy', 'read-only', 'closed'])(
  'skips hydration and backup for %s reviews',
  async (kind) => {
    room.documentReadOnly = kind === 'read-only';
    const h = renderHook(() =>
      useCollaborativeReviewFeedback({
        ...props,
        enabled: kind !== 'closed',
        draftFeedback: kind === 'legacy' ? undefined : 'unavailable',
      }),
    );
    expect(h.result.current.getFeedback()).toBe('');
    room.localRevision++;
    h.rerender();
    await advance();
    h.unmount();
    expect(room.flushDocument).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  },
);
