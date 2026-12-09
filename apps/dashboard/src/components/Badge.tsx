import type { ReactNode } from 'react';
import { Icon, type IconName } from './Icon';

export type BadgeTone =
  'gray' | 'slate' | 'blue' | 'green' | 'emerald' | 'amber' | 'red' | 'purple' | 'indigo' | 'cyan';

const TONE_CLASSES: Record<BadgeTone, string> = {
  gray: 'bg-slate-100 text-slate-700 ring-slate-200',
  slate: 'bg-slate-100 text-slate-600 ring-slate-200',
  blue: 'bg-blue-50 text-blue-700 ring-blue-200',
  indigo: 'bg-indigo-50 text-indigo-700 ring-indigo-200',
  cyan: 'bg-cyan-50 text-cyan-700 ring-cyan-200',
  green: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  emerald: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  amber: 'bg-amber-50 text-amber-700 ring-amber-200',
  red: 'bg-red-50 text-red-700 ring-red-200',
  purple: 'bg-purple-50 text-purple-700 ring-purple-200',
};

export interface BadgeProps {
  children: ReactNode;
  tone?: BadgeTone;
  icon?: IconName;
  className?: string;
  /** Adds a small leading dot (used for health/status indicators). */
  dot?: boolean;
  title?: string;
}

export function Badge({ children, tone = 'gray', icon, className = '', dot, title }: BadgeProps) {
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${TONE_CLASSES[tone]} ${className}`}
    >
      {dot ? (
        <span className="h-1.5 w-1.5 rounded-full bg-current opacity-70" aria-hidden="true" />
      ) : null}
      {icon ? <Icon name={icon} className="h-3.5 w-3.5" /> : null}
      {children}
    </span>
  );
}

const CAMPAIGN_STATUS_TONES: Record<string, BadgeTone> = {
  draft: 'slate',
  scheduled: 'blue',
  queued: 'indigo',
  processing: 'amber',
  paused: 'purple',
  completed: 'green',
  failed: 'red',
  cancelled: 'gray',
};

export function CampaignStatusBadge({ status }: { status: string }) {
  const tone = CAMPAIGN_STATUS_TONES[status] ?? 'slate';
  return (
    <Badge tone={tone} dot>
      {status.charAt(0).toUpperCase() + status.slice(1).replace('_', ' ')}
    </Badge>
  );
}

const CONTACT_STATUS_TONES: Record<string, BadgeTone> = {
  pending: 'amber',
  subscribed: 'green',
  unsubscribed: 'slate',
  bounced: 'red',
  complained: 'red',
};

export function ContactStatusBadge({
  status,
  suppressed,
}: {
  status: string;
  suppressed?: boolean;
}) {
  const tone = CONTACT_STATUS_TONES[status] ?? 'slate';
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <Badge tone={tone} dot>
        {status.charAt(0).toUpperCase() + status.slice(1)}
      </Badge>
      {suppressed ? (
        <Badge tone="red" icon="ban" title="Suppressed — will not receive email">
          Suppressed
        </Badge>
      ) : null}
    </span>
  );
}

const HEALTH_TONES: Record<string, BadgeTone> = {
  healthy: 'green',
  degraded: 'amber',
  unhealthy: 'red',
  unknown: 'slate',
};

export function HealthBadge({ status }: { status: string }) {
  const tone = HEALTH_TONES[status] ?? 'slate';
  return (
    <Badge tone={tone} dot>
      {status.charAt(0).toUpperCase() + status.slice(1)}
    </Badge>
  );
}
