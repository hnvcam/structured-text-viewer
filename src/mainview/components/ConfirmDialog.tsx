import { useCallback, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Button } from '@/components/ui/button';

export interface DialogAction<T extends string> {
  value: T;
  label: string;
  variant?: 'default' | 'outline' | 'destructive';
}

interface DialogRequest {
  title: string;
  message: string;
  actions: DialogAction<string>[];
  // Returned when the dialog is dismissed (Escape, clicking outside).
  dismissValue: string;
  resolve: (value: string) => void;
}

// A modal question with a few buttons, answered asynchronously:
//   const choice = await ask({ title, message, actions, dismissValue })
// (Native window.confirm isn't reliably available in the webview.)
export function useConfirmDialog() {
  const [request, setRequest] = useState<DialogRequest | null>(null);
  const requestRef = useRef<DialogRequest | null>(null);

  const ask = useCallback(
    <T extends string>(opts: { title: string; message: string; actions: DialogAction<T>[]; dismissValue: T }): Promise<T> =>
      new Promise<T>((resolve) => {
        // A newer question replaces (and dismisses) an unanswered one.
        requestRef.current?.resolve(requestRef.current.dismissValue);
        const req: DialogRequest = { ...opts, resolve: resolve as (v: string) => void };
        requestRef.current = req;
        setRequest(req);
      }),
    []
  );

  const answer = (value: string) => {
    const req = requestRef.current;
    requestRef.current = null;
    setRequest(null);
    req?.resolve(value);
  };

  const element = (
    <Dialog.Root open={request !== null} onOpenChange={(open) => !open && request && answer(request.dismissValue)}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-lg border bg-background p-5 shadow-lg focus:outline-none">
          <Dialog.Title className="text-base font-semibold">{request?.title}</Dialog.Title>
          <Dialog.Description className="mt-2 whitespace-pre-line text-sm text-muted-foreground">
            {request?.message}
          </Dialog.Description>
          <div className="mt-5 flex justify-end gap-2">
            {request?.actions.map((a, i) => (
              <Button
                key={a.value}
                variant={a.variant ?? 'outline'}
                size="sm"
                autoFocus={i === request.actions.length - 1}
                onClick={() => answer(a.value)}
              >
                {a.label}
              </Button>
            ))}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );

  return { ask, dialog: element };
}
