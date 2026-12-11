import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { Snackbar, Alert, Button, Slide, type SlideProps } from '@mui/material';
import type { TransitionProps } from '@mui/material/transitions';

type ToastSeverity = 'success' | 'error' | 'warning' | 'info';

interface Toast {
  id: number;
  message: string;
  severity: ToastSeverity;
  action?: ToastAction;
}

/** Optional button on a toast (e.g. "Retry" after a rolled-back save). */
export interface ToastAction {
  label: string;
  onClick: () => void;
}

interface ToastContextValue {
  toast: {
    success: (msg: string) => void;
    error: (msg: string, action?: ToastAction) => void;
    warning: (msg: string) => void;
    info: (msg: string) => void;
  };
}

const ToastContext = createContext<ToastContextValue>({
  toast: {
    success: () => {},
    error: (_msg?: string, _action?: ToastAction) => {},
    warning: () => {},
    info: () => {},
  },
});

export function useToast() {
  return useContext(ToastContext).toast;
}

function SlideUp(props: SlideProps) {
  return <Slide {...props} direction="up" />;
}

let toastId = 0;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);

  const remove = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const add = useCallback((message: string, severity: ToastSeverity, action?: ToastAction) => {
    const id = ++toastId;
    setToasts((prev) => [...prev, { id, message, severity, action }]);
  }, []);

  const toastApi = {
    success: (msg: string) => add(msg, 'success'),
    error: (msg: string, action?: ToastAction) => add(msg, 'error', action),
    warning: (msg: string) => add(msg, 'warning'),
    info: (msg: string) => add(msg, 'info'),
  };

  return (
    <ToastContext.Provider value={{ toast: toastApi }}>
      {children}
      {toasts.map((t, idx) => (
        <Snackbar
          key={t.id}
          open
          autoHideDuration={t.action ? 10000 : 4000}
          onClose={() => remove(t.id)}
          anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
          TransitionComponent={SlideUp as React.ComponentType<TransitionProps>}
          sx={{ bottom: { xs: 16, sm: 24 + idx * 70 } }}
        >
          <Alert
            onClose={() => remove(t.id)}
            severity={t.severity}
            role={t.severity === 'error' ? 'alert' : 'status'}
            action={
              t.action ? (
                <Button
                  color="inherit"
                  size="small"
                  onClick={() => {
                    t.action?.onClick();
                    remove(t.id);
                  }}
                >
                  {t.action.label}
                </Button>
              ) : undefined
            }
            variant="filled"
            sx={{ width: '100%', boxShadow: 3 }}
          >
            {t.message}
          </Alert>
        </Snackbar>
      ))}
    </ToastContext.Provider>
  );
}
