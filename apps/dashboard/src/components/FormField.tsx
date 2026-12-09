import { createContext, useContext, useId } from 'react';
import type { ReactNode } from 'react';

interface FieldContextValue {
  id: string;
  describedBy: string | undefined;
  invalid: boolean;
}

const FieldContext = createContext<FieldContextValue | null>(null);

/** Internal: controls pick up id / aria wiring from their FormField. */
export function useFieldContext(): FieldContextValue | null {
  return useContext(FieldContext);
}

export interface FormFieldProps {
  label: ReactNode;
  children: ReactNode;
  /** Rendered under the label as helper text. */
  hint?: ReactNode;
  /** Rendered under the control as an alert; sets `aria-invalid`. */
  error?: ReactNode;
  required?: boolean;
  /** Use when the control needs its own id (e.g. `<label htmlFor>` elsewhere). */
  htmlFor?: string;
  className?: string;
  /** Extra content aligned to the right of the label (e.g. a character counter). */
  labelAction?: ReactNode;
}

export function FormField({
  label,
  children,
  hint,
  error,
  required = false,
  htmlFor,
  className = '',
  labelAction,
}: FormFieldProps) {
  const autoId = useId();
  const id = htmlFor ?? autoId;
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;

  return (
    <div className={className}>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <label htmlFor={id} className="block text-sm font-medium text-slate-700">
          {label}
          {required ? (
            <span className="ml-0.5 text-red-600" aria-hidden="true">
              *
            </span>
          ) : null}
        </label>
        {labelAction}
      </div>
      <FieldContext.Provider value={{ id, describedBy, invalid: Boolean(error) }}>
        {children}
      </FieldContext.Provider>
      {hint ? (
        <p id={hintId} className="mt-1.5 text-xs text-slate-500">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} role="alert" className="mt-1.5 text-xs font-medium text-red-600">
          {error}
        </p>
      ) : null}
    </div>
  );
}
