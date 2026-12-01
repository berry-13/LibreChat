import { useCallback } from 'react';
import { useAtom, useSetAtom } from 'jotai';
import { useBlocker, useBeforeUnload } from 'react-router-dom';
import { Alert, Button, OGDialog, OGDialogTemplate, useLocalize } from '@librechat/client';
import { playgroundSession, exitPlayground, hasUnsavedChanges } from './state';
import { Collapse } from '~/components/ui';

export default function Bar({ conversationId }: { conversationId?: string | null }) {
  const localize = useLocalize();
  const [session] = useAtom(playgroundSession);
  const exit = useSetAtom(exitPlayground);
  const open = !!session && session.conversationId === conversationId;
  return (
    <>
      <Collapse open={open}>
        <Alert role="status" variant="neutral" icon={false}>
          <div className="flex items-center justify-between gap-2">
            {localize('com_ui_playground')}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={session?.saving}
              onClick={exit}
            >
              {localize('com_ui_playground_exit')}
            </Button>
          </div>
        </Alert>
      </Collapse>
      {open && hasUnsavedChanges(session.editor) && <Discard />}
    </>
  );
}

function Discard() {
  const localize = useLocalize();
  const [session, setSession] = useAtom(playgroundSession);
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) => currentLocation.pathname !== nextLocation.pathname,
  );
  useBeforeUnload(
    useCallback((event) => {
      event.preventDefault();
      event.returnValue = '';
    }, []),
  );
  if (!session || (!session.leaving && blocker.state !== 'blocked')) return null;
  return (
    <OGDialog
      open
      onOpenChange={(visible) => {
        if (visible) return;
        if (blocker.state === 'blocked') blocker.reset();
        setSession({ ...session, leaving: false });
      }}
    >
      <OGDialogTemplate
        title={localize('com_ui_playground_discard')}
        selection={
          <Button
            variant="destructive"
            onClick={() => {
              if (blocker.state === 'blocked') blocker.proceed();
              setSession(null);
            }}
          >
            {localize('com_ui_playground_discard_exit')}
          </Button>
        }
      />
    </OGDialog>
  );
}
