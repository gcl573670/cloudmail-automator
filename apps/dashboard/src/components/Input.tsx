import type { InputHTMLAttributes, Ref, SelectHTMLAttributes, TextareaHTMLAttributes } from 'react';
import { useFieldContext } from './FormField';
import { Icon } from './Icon';

const CONTROL_CLASSES =
  'w-full rounded-lg border bg-white px-3 py-2 text-sm text-slate-900 shadow-sm transition placeholder:text-slate-400 focus:outline-none focus:ring-2 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500';

function controlState(invalid: boolean, disabled: boolean | undefined): string {
  if (disabled) return 'border-slate-200 bg-slate-50 text-slate-400';
  if (invalid) return 'border-red-400 focus:border-red-500 focus:ring-red-100';
  return 'border-slate-300 focus:border-blue-500 focus:ring-blue-100';
}

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  invalid?: boolean;
  /** React 19 passes `ref` as a normal prop. */
  ref?: Ref<HTMLInputElement>;
}

export function Input({ className = '', invalid, ...rest }: InputProps) {
  const field = useFieldContext();
  const isInvalid = invalid ?? field?.invalid ?? false;
  return (
    <input
      id={rest.id ?? field?.id}
      aria-describedby={rest['aria-describedby'] ?? field?.describedBy}
      aria-invalid={isInvalid || undefined}
      className={`${CONTROL_CLASSES} ${controlState(isInvalid, rest.disabled)} ${className}`}
      {...rest}
    />
  );
}

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  invalid?: boolean;
  /** React 19 passes `ref` as a normal prop. */
  ref?: Ref<HTMLTextAreaElement>;
}

export function Textarea({ className = '', invalid, ...rest }: TextareaProps) {
  const field = useFieldContext();
  const isInvalid = invalid ?? field?.invalid ?? false;
  return (
    <textarea
      id={rest.id ?? field?.id}
      aria-describedby={rest['aria-describedby'] ?? field?.describedBy}
      aria-invalid={isInvalid || undefined}
      className={`${CONTROL_CLASSES} min-h-24 resize-y ${controlState(isInvalid, rest.disabled)} ${className}`}
      {...rest}
    />
  );
}

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  invalid?: boolean;
}

export function Select({ className = '', invalid, children, ...rest }: SelectProps) {
  const field = useFieldContext();
  const isInvalid = invalid ?? field?.invalid ?? false;
  return (
    <div className="relative">
      <select
        id={rest.id ?? field?.id}
        aria-describedby={rest['aria-describedby'] ?? field?.describedBy}
        aria-invalid={isInvalid || undefined}
        className={`${CONTROL_CLASSES} appearance-none pr-9 ${controlState(
          isInvalid,
          rest.disabled,
        )} ${className}`}
        {...rest}
      >
        {children}
      </select>
      <Icon
        name="chevronDown"
        className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
      />
    </div>
  );
}
