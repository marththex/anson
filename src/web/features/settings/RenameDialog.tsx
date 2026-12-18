import { useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { api, useLatest } from '../../api/client.js';
import {
  ErrorSummary,
  TextField,
  errorFor,
  formText,
  useFormProblems,
} from '../../components/FormParts.js';
import { ModalDialog } from '../../components/ModalDialog.js';
import type { AdminUserRow } from './UsersTab.js';

const NAME_MESSAGE = 'Enter a name of up to 200 characters.';

/** Admin edit of another user's display name (REQ-ACC-07#1). Errors stay inside the dialog. */
export function RenameDialog({
  user,
  onClose,
  onSaved,
}: {
  user: AdminUserRow;
  onClose: () => void;
  onSaved: (user: AdminUserRow) => void;
}): ReactNode {
  const formId = useId().replace(/:/g, '');
  const begin = useLatest();
  const [form, { formRef, summaryRef }] = useFormProblems(formId);
  const [busy, setBusy] = useState(false);

  const onSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const displayName = formText(new FormData(event.currentTarget), 'displayName').trim();
    if (!displayName || displayName.length > 200) {
      form.fail([{ name: 'displayName', message: NAME_MESSAGE }]);
      return;
    }
    if (displayName === user.displayName) {
      onClose();
      return;
    }
    form.clear();
    setBusy(true);
    const current = begin();
    const result = await api.request<{ user: AdminUserRow }>(
      'PATCH',
      `/api/admin/users/${user.id}`,
      {
        body: { displayName },
      },
    );
    if (!current()) return;
    setBusy(false);
    if (result.ok) {
      onSaved(result.value.user);
      return;
    }
    const { code } = result.error;
    if (code === 'validation_failed') form.fail([{ name: 'displayName', message: NAME_MESSAGE }]);
    else if (code === 'not_found') form.fail([], 'That user no longer exists. Close this dialog.');
    else if (code === 'forbidden') form.fail([], 'Only an admin can rename users.');
    else form.fail([], 'Could not save the name. Try again.');
  };

  return (
    <ModalDialog title={`Rename ${user.displayName}`} onClose={onClose}>
      <form
        ref={formRef}
        noValidate
        className="auth-form"
        aria-busy={busy}
        onSubmit={(event) => void onSubmit(event)}
      >
        <ErrorSummary
          formId={formId}
          problems={form.problems}
          general={form.general}
          summaryRef={summaryRef}
        />
        <TextField
          formId={formId}
          name="displayName"
          label="Display name"
          maxLength={200}
          defaultValue={user.displayName}
          error={errorFor(form.problems, 'displayName')}
        />
        <div className="dialog-actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" aria-disabled={busy || undefined}>
            Save name
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}
