import type { ReactNode, TdHTMLAttributes, ThHTMLAttributes } from 'react';
import { Icon } from './Icon';

export interface TableProps {
  children: ReactNode;
  className?: string;
  /** Visually hidden table description for screen readers. */
  caption?: string;
}

/** Responsive table wrapper (horizontally scrollable on small screens). */
export function Table({ children, className = '', caption }: TableProps) {
  return (
    <div className="w-full overflow-x-auto cm-scrollbar-thin">
      <table className={`min-w-full border-separate border-spacing-0 text-sm ${className}`}>
        {caption ? <caption className="sr-only">{caption}</caption> : null}
        {children}
      </table>
    </div>
  );
}

export function THead({ children }: { children: ReactNode }) {
  return (
    <thead className="bg-slate-50">
      <tr className="border-b border-slate-200">{children}</tr>
    </thead>
  );
}

export function TBody({ children }: { children: ReactNode }) {
  return <tbody className="divide-y divide-slate-100">{children}</tbody>;
}

export interface ThProps extends ThHTMLAttributes<HTMLTableCellElement> {
  align?: 'left' | 'center' | 'right';
  sortable?: boolean;
  active?: boolean;
  direction?: 'asc' | 'desc';
  onSort?: () => void;
}

export function Th({
  children,
  sortable = false,
  active = false,
  direction = 'asc',
  onSort,
  className = '',
  align = 'left',
  ...rest
}: ThProps) {
  const alignClass =
    align === 'right' ? 'text-right' : align === 'center' ? 'text-center' : 'text-left';
  if (!sortable) {
    return (
      <th
        scope="col"
        aria-sort={rest['aria-sort'] ?? 'none'}
        className={`whitespace-nowrap px-4 py-2.5 text-xs font-semibold uppercase tracking-wide text-slate-500 ${alignClass} ${className}`}
        {...rest}
      >
        {children}
      </th>
    );
  }
  return (
    <th
      scope="col"
      aria-sort={active ? (direction === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={`whitespace-nowrap px-4 py-2.5 text-xs font-semibold uppercase tracking-wide text-slate-500 ${alignClass} ${className}`}
      {...rest}
    >
      <button
        type="button"
        onClick={onSort}
        className={`inline-flex items-center gap-1 rounded px-1 py-0.5 uppercase tracking-wide transition hover:text-slate-800 ${
          active ? 'text-blue-700' : ''
        }`}
      >
        {children}
        <span aria-hidden="true" className="flex h-3 w-3 items-center justify-center">
          <Icon
            name="chevronDown"
            className={`h-3 w-3 ${active ? (direction === 'asc' ? 'rotate-180' : '') : 'opacity-30'}`}
          />
        </span>
      </button>
    </th>
  );
}

export interface TdProps extends TdHTMLAttributes<HTMLTableCellElement> {
  align?: 'left' | 'center' | 'right';
}

export function Td({ children, className = '', align = 'left', ...rest }: TdProps) {
  const alignClass =
    align === 'right' ? 'text-right' : align === 'center' ? 'text-center' : 'text-left';
  return (
    <td className={`px-4 py-3 align-middle text-slate-700 ${alignClass} ${className}`} {...rest}>
      {children}
    </td>
  );
}

/** Table row that highlights on hover and can be keyboard-activated. */
export function Tr({
  children,
  onClick,
  className = '',
  selected = false,
}: {
  children: ReactNode;
  onClick?: () => void;
  className?: string;
  selected?: boolean;
}) {
  const interactive = Boolean(onClick);
  return (
    <tr
      onClick={onClick}
      tabIndex={interactive ? 0 : undefined}
      onKeyDown={
        interactive
          ? (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onClick?.();
              }
            }
          : undefined
      }
      className={`${interactive ? 'cursor-pointer' : ''} transition hover:bg-slate-50 ${
        selected ? 'bg-blue-50/60' : ''
      } ${className}`}
    >
      {children}
    </tr>
  );
}
