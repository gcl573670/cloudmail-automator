/** Shared API types, mirroring docs/API.md. */

export interface User {
  id: string;
  email: string;
  role: string;
  status: string;
  lastLoginAt: string | null;
  createdAt: string;
}

export interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export type ContactStatus = 'pending' | 'subscribed' | 'unsubscribed' | 'bounced' | 'complained';

export interface ListRef {
  id: string;
  name: string;
}

export interface Contact {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  company: string | null;
  status: ContactStatus;
  tags: string[];
  customFields: Record<string, string>;
  source: string | null;
  consentAt: string | null;
  consentSource: string | null;
  subscribedAt: string | null;
  unsubscribedAt: string | null;
  suppressed: boolean;
  suppressionReason: string | null;
  lists: ListRef[];
  createdAt: string;
  updatedAt: string;
}

export interface ListStats {
  total: number;
  subscribed: number;
  pending: number;
  unsubscribed: number;
  suppressed: number;
}

export interface MailingList {
  id: string;
  name: string;
  description: string | null;
  stats: ListStats;
  createdAt?: string;
  updatedAt?: string;
}

export interface Template {
  id: string;
  name: string;
  description: string;
  category: string;
  subject: string;
  html: string;
  text: string;
  variables: string[];
  createdAt: string;
  updatedAt: string;
}

export type CampaignStatus =
  'draft' | 'scheduled' | 'queued' | 'processing' | 'paused' | 'completed' | 'failed' | 'cancelled';

export interface Campaign {
  id: string;
  name: string;
  subject: string;
  templateId: string;
  templateName: string | null;
  listIds: string[];
  lists: ListRef[];
  senderName: string;
  senderEmail: string;
  replyTo: string | null;
  status: CampaignStatus;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  pausedAt: string | null;
  cancelReason: string | null;
  errorMessage: string | null;
  totalRecipients: number;
  sentCount: number;
  failedCount: number;
  skippedCount: number;
  progress: { processed: number; total: number; percent: number };
  createdAt: string;
  updatedAt: string;
}

/**
 * Per-recipient rows are not described in docs/API.md; fields beyond
 * id/email/status are rendered defensively.
 */
export interface CampaignRecipient {
  id: string;
  email: string;
  status: string;
  error?: string | null;
  errorMessage?: string | null;
  provider?: string | null;
  sentAt?: string | null;
  deliveredAt?: string | null;
  failedAt?: string | null;
  createdAt?: string;
}

export type HealthStatus = 'healthy' | 'degraded' | 'unhealthy' | 'unknown' | string;

export interface Provider {
  id: string;
  slug: string;
  name: string;
  enabled: boolean;
  priority: number;
  config: { fromEmail?: string; fromName?: string; [key: string]: unknown };
  secretRef: string;
  hasCredential: boolean;
  dailyLimit: number | null;
  monthlyLimit: number | null;
  rateLimitPerMinute: number | null;
  healthStatus: HealthStatus;
  lastHealthAt: string | null;
  lastHealthDetail: string | null;
  sentToday: number;
  sentThisMonth: number;
  remainingToday: number | null;
}

export interface CapacityProvider {
  slug: string;
  name?: string;
  enabled: boolean;
  verifiedDailyCapacity: number;
  remainingToday: number | null;
  estimatedMonthlyCostUsd: number;
}

export interface Capacity {
  targetDailyLimit: number;
  maxDailyLimit: number;
  usedToday: number;
  remainingToday: number;
  verifiedCapacity: number;
  shortfall: number;
  budgetUsd: number;
  estimatedMonthlyCostUsd: number;
  providers: CapacityProvider[];
  notes: string[];
}

export interface Settings {
  targetDailyLimit: number;
  maxDailyLimit: number;
  emergencyStop: boolean;
  globalPause: boolean;
  defaultSenderName: string;
  defaultSenderEmail: string;
  replyTo: string;
  sendingWindowStart: string;
  sendingWindowEnd: string;
  timezone: string;
  monthlyBudgetUsd: number;
  costAlertThresholdUsd: number;
}

export interface AuditEntry {
  id: string;
  actorUserId: string | null;
  actorType: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  metadata: Record<string, unknown>;
  ipAddress: string | null;
  createdAt: string;
}

export interface ActivityEntry {
  id: string;
  action: string;
  actorType: string;
  targetType: string | null;
  targetId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface HistoryPoint {
  day: string;
  sent: number;
  delivered: number;
  bounced: number;
}

export interface CampaignPerformance {
  campaignId: string;
  name: string;
  status: CampaignStatus;
  sent: number;
  failed: number;
  delivered: number;
  bounced: number;
}

export interface DashboardStats {
  contacts: {
    total: number;
    active: number;
    unsubscribed: number;
    suppressed: number;
    pending: number;
  };
  lists: { total: number };
  campaigns: {
    total: number;
    draft: number;
    scheduled: number;
    queued: number;
    processing: number;
    paused: number;
    completed: number;
    failed: number;
    cancelled: number;
  };
  sending: {
    sentToday: number;
    sentThisMonth: number;
    delivered: number;
    bounced: number;
    complained: number;
    unsubscribed: number;
  };
  capacity: {
    targetDailyLimit: number;
    maxDailyLimit: number;
    usedToday: number;
    remainingToday: number;
    providers: {
      slug: string;
      name: string;
      enabled: boolean;
      healthStatus: HealthStatus;
      sentToday: number;
      dailyLimit: number | null;
      remainingToday: number | null;
      estimatedCapacity: number;
    }[];
  };
  activity: ActivityEntry[];
  history: HistoryPoint[];
  campaignPerformance: CampaignPerformance[];
}

export interface ValidationIssue {
  code: string;
  message: string;
  location: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  variables: string[];
}

export interface PreviewResult {
  subject: string;
  html: string;
  text: string;
  missingVariables: string[];
  truncated: boolean;
}

export interface ImportResult {
  total: number;
  imported: number;
  updated: number;
  duplicates: number;
  suppressed: number;
  invalid: number;
  pending: number;
  subscribed: number;
  errors: { line: number; email: string; reason: string }[];
}

export interface SetupStatus {
  needsSetup: boolean;
  hasCronSecret: boolean;
}

export interface SetupResult {
  user: User;
  csrfToken: string;
}

export interface LoginResult {
  user: User;
  csrfToken: string;
}

export interface MeResult {
  user: User;
  csrfToken: string;
}
