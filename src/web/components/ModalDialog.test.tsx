import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConfirmDialog } from './ModalDialog.js';

function show(busy?: boolean): { onCancel: jest.Mock; onConfirm: jest.Mock } {
  const onCancel = jest.fn();
  const onConfirm = jest.fn();
  render(
    <ConfirmDialog
      title="Remove?"
      message="Sure?"
      confirmLabel="Remove"
      {...(busy === undefined ? {} : { busy })}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />,
  );
  return { onCancel, onConfirm };
}

describe('ConfirmDialog', () => {
  it('without busy: Escape and Cancel close it, Confirm confirms', async () => {
    const user = userEvent.setup();
    const { onCancel, onConfirm } = show();
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('gives Cancel the first focus', () => {
    show(false);
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  });

  it('while busy: ignores Escape and disables Cancel and Confirm', () => {
    const { onCancel } = show(true);
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeDisabled();
  });
});
