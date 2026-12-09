import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Icon, type IconName } from './Icon';

export type ToastTone = 'success' | 'error' | 'info' | 'warning';

export interface ToastItem {
  id: number;
  tone: ToastTone;
  message: string;
  detail?: string;
}

export interface ToastApi {
  success: (message: string, detail?: string) => void;
  error: (message: string, detail?: string) => void;
  info: (message: string, detail?: string) => void;
  warning: (message: string, detail?: string) => void;
  dismiss: (id: number) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function useToast(): ToastApi {
  const value = useContext(ToastContext);
  if (!value) throw new Error('useToast must be used inside <ToastProvider>');
  return value;
}

const TONE_STYLES: Record<ToastTone, { classes: string; icon: IconName }> = {
  success: { classes: 'border-emerald-200 bg-emerald-50 text-emerald-800', icon: 'check' },
  error: { classes: 'border-red-200 bg-red-50 text-red-800', icon: 'alert' },
  warning: { classes: 'border-amber-200 bg-amber-50 text-amber-800', icon: 'alert' },
  info: { classes: 'border-blue-200 bg-blue-50 text-blue-800', icon: 'info' },
};

const DURATION: Record<ToastTone, number> = {
  success: 4500,
  info: 5000,
  warning: 7000,
  error: 9000,
};

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const timers = useRef<number[]>([]);

  const dismiss = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const push = useCallback(
    (tone: ToastTone, message: string, detail?: string) => {
      const id = nextId.current;
      nextId.current += 1;
      setToasts((current) => [...current.slice(-3), { id, tone, message, detail }]);
      const timer = window.setTimeout(() => dismiss(id), DURATION[tone]);
      timers.current.push(timer);
    },
    [dismiss],
  );

  useEffect(() => {
    const active = timers.current;
    return () => {
      active.forEach((timer) => window.clearTimeout(timer));
    };
  }, []);

  const api = useRef<ToastApi>({
    success: (message, detail) => push('success', message, detail),
    error: (message, detail) => push('error', message, detail),
    info: (message, detail) => push('info', message, detail),
    warning: (message, detail) => push('warning', message, detail),
    dismiss,
  });
  useEffect(() => {
    api.current = {
      success: (message, detail) => push('success', message, detail),
      error: (message, detail) => push('error', message, detail),
      info: (message, detail) => push('info', message, detail),
      warning: (message, detail) => push('warning', message, detail),
      dismiss,
    };
  }, [push, dismiss]);

  return (
    <ToastContext.Provider value={api.current}>
      {children}
      <div
        className="pointer-events-none fixed inset-x-0 top-0 z-[70] flex flex-col items-center gap-2 px-4 pt-4 sm:inset-x-auto sm:right-4 sm:items-end"
        aria-live="polite"
        aria-atomic="false"
      >
        {toasts.map((toast) => {
          const style = TONE_STYLES[toast.tone];
          return (
            <div
              key={toast.id}
              role={toast.tone === 'error' ? 'alert' : 'status'}
              className={`pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-lg border p-3.5 shadow-lg ${style.classes}`}
            >
              <Icon name={style.icon} className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">{toast.message}</p>
                {toast.detail ? <p className="mt-0.5 text-xs opacity-80">{toast.detail}</p> : null}
              </div>
              <button
                type="button"
                onClick={() => dismiss(toast.id)}
                aria-label="Dismiss notification"
                className="-m-1 rounded p-1 opacity-60 transition hover:opacity-100"
              >
                <Icon name="close" className="h-4 w-4" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}
