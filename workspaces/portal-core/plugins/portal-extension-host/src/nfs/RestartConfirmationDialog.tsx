import { useRef, useState } from 'react';
import {
  Alert,
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  Text,
} from '@backstage/ui';

export function RestartConfirmationDialog({
  requiresSignIn,
  onCancel,
  onConfirm,
}: {
  requiresSignIn?: boolean;
  onCancel(): void;
  onConfirm(): Promise<void>;
}) {
  const submitting = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();

  async function confirm() {
    if (submitting.current) return;
    submitting.current = true;
    setPending(true);
    setError(undefined);
    try {
      await onConfirm();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save settings.');
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return (
    <Dialog
      isOpen
      onOpenChange={open => {
        if (!open && !submitting.current) onCancel();
      }}
      isKeyboardDismissDisabled={pending}
    >
      <DialogHeader>Restart Portal to apply these changes?</DialogHeader>
      <DialogBody>
        <Text as="p">
          The Portal may be briefly unavailable while your changes take effect.
        </Text>
        {requiresSignIn && (
          <Text as="p">You’ll need to sign in again after the restart.</Text>
        )}
        {error && <Alert status="danger" title={error} />}
      </DialogBody>
      <DialogFooter>
        <Button
          // eslint-disable-next-line jsx-a11y/no-autofocus -- Focus the safe action in the user-opened modal.
          autoFocus
          variant="secondary"
          onPress={onCancel}
          isDisabled={pending}
        >
          Cancel
        </Button>
        <Button variant="primary" onPress={confirm} isPending={pending}>
          Save and restart
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
