import { fireEvent, render, screen } from '@testing-library/react';
import { BusyConfirmDialog } from './BusyConfirmDialog.js';

function show(busy: boolean): { onCancel: jest.Mock } {
  const onCancel = jest.fn();
  render(
    <BusyConfirmDialog
      title="Remove?"
      message="Sure?"
      confirmLabel="Remove"
      busy={busy}
      onConfirm={() => undefined}
      onCancel={onCancel}
    />,
  );
  return { onCancel };
}

describe('BusyConfirmDialog', () => {
  it('closes on Escape when idle', () => {
    const { onCancel } = show(false);
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('ignores Escape and disables Cancel while the action runs', () => {
    const { onCancel } = show(true);
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeDisabled();
  });
});
