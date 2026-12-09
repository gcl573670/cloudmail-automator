import type { ChangeEvent, InputHTMLAttributes, ReactNode } from 'react';

const CHECKBOX_CLASSES =
  'h-4 w-4 shrink-0 rounded border-slate-300 text-blue-600 accent-blue-600 transition focus:ring-2 focus:ring-blue-100 focus:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-50';

export interface CheckboxProps extends InputHTMLAttributes<HTMLInputElement> {
  label?: ReactNode;
}

/** Bare checkbox (label provided separately or via `label`). */
export function Checkbox({ className = '', label, ...rest }: CheckboxProps) {
  const input = <input type="checkbox" className={`${CHECKBOX_CLASSES} ${className}`} {...rest} />;
  if (label === undefined) return input;
  return (
    <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-slate-700">
      {input}
      <span>{label}</span>
    </label>
  );
}

export interface CheckboxRowProps {
  id: string;
  label: ReactNode;
  checked: boolean;
  onChange: (event: ChangeEvent<HTMLInputElement>) => void;
  description?: ReactNode;
  disabled?: boolean;
  className?: string;
}

/** Checkbox with a clickable label block (used in forms, filters and pickers). */
export function CheckboxRow({
  id,
  label,
  checked,
  onChange,
  description,
  disabled,
  className = '',
}: CheckboxRowProps) {
  return (
    <div className={className}>
      <label htmlFor={id} className="flex cursor-pointer items-start gap-2.5">
        <input
          id={id}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={onChange}
          className={`${CHECKBOX_CLASSES} mt-0.5`}
        />
        <span className="min-w-0">
          <span className="block text-sm text-slate-700">{label}</span>
          {description ? (
            <span className="mt-0.5 block text-xs text-slate-500">{description}</span>
          ) : null}
        </span>
      </label>
    </div>
  );
}
