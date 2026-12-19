import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { intentsService } from '@/services/intents';
import { GateAttachmentFiles, GateAttachments, GateAttachmentHistory } from './GateAttachments';
import type { useGateAttachments } from '@/hooks/useGateAttachments';

it('shows the uploader and lets a decision maker remove another person’s file', async () => {
  const remove = vi.fn();
  const upload = {
    files: [
      {
        attachmentId: 'other-file',
        filename: 'design.pdf',
        size: 42,
        uploadedBy: 'other',
        uploadedByName: 'Ada',
      },
      {
        attachmentId: 'question-file',
        filename: 'question.pdf',
        size: 42,
        questionIndex: 0,
      },
    ],
    busy: false,
    progress: null,
    error: null,
    remove,
    upload: vi.fn(),
    attachmentIds: ['other-file'],
  } as unknown as ReturnType<typeof useGateAttachments>;
  const { rerender } = render(<GateAttachments upload={upload} disabled={false} />);
  expect(screen.getByText('Attachments (optional)')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Attach files' })).toBeEnabled();
  expect(screen.getByText('Uploaded by Ada')).toBeInTheDocument();
  expect(screen.queryByText('question.pdf')).not.toBeInTheDocument();
  expect(
    screen.getByText(
      'PDF, DOCX, XLSX, text, Markdown, CSV, HTML, or images (PNG, JPEG, WebP, SVG). Up to 50 files, 5 MB each, 25 MB total.',
    ),
  ).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Remove design.pdf' }));
  expect(remove).toHaveBeenCalledWith('other-file');
  rerender(<GateAttachments upload={upload} disabled />);
  expect(screen.getByRole('button', { name: 'Remove design.pdf' })).toBeDisabled();
});

it.each([null, 0])(
  'opens files from attachment scope %s through the owning intent',
  async (questionIndex) => {
    const getFileUrl = vi.fn().mockResolvedValue({ url: 'https://files.test/diagram.png' });
    const upload = {
      files: [
        {
          attachmentId: 'a1',
          filename: 'diagram.png',
          mimeType: 'image/png',
          size: 42,
          questionIndex,
          uploadedByName: 'Ada',
        },
      ],
      busy: false,
      getFileUrl,
      remove: vi.fn(),
      upload: vi.fn(),
    } as unknown as ReturnType<typeof useGateAttachments>;
    render(
      questionIndex === null ? (
        <GateAttachments upload={upload} disabled />
      ) : (
        <GateAttachmentFiles upload={upload} disabled questionIndex={questionIndex} />
      ),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Preview diagram.png' }));
    expect(getFileUrl).toHaveBeenCalledWith('a1', true);
    expect(await screen.findByRole('dialog', { name: 'diagram.png' })).toBeInTheDocument();
  },
);

it('downloads a saved hosted answer with its original filename and releases its object URL', async () => {
  const read = vi
    .spyOn(intentsService, 'attachmentDownload')
    .mockResolvedValue({ url: 'blob:answer', expiresIn: 0 });
  const revoke = vi.fn();
  const original = URL.revokeObjectURL;
  URL.revokeObjectURL = revoke;
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  try {
    render(
      <GateAttachmentHistory
        projectId="p"
        intentId="i"
        files={[
          {
            attachmentId: 'a',
            filename: 'brief.pdf',
            mimeType: 'application/pdf',
            size: 3,
            uploadedBy: 'Ada',
            uploadedAt: '2026-01-01',
          },
        ]}
      />,
    );
    vi.useFakeTimers();
    screen.getByRole('button', { name: /brief.pdf/ }).click();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledWith('p', 'i', 'a');
    expect(click.mock.instances[0]).toMatchObject({ download: 'brief.pdf', href: 'blob:answer' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(revoke).toHaveBeenCalledWith('blob:answer');
  } finally {
    vi.useRealTimers();
    URL.revokeObjectURL = original;
    read.mockRestore();
    click.mockRestore();
  }
});
