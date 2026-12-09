/**
 * Shared helper surface for adapter modules.
 * Keeps each adapter's imports short and consistent.
 */
export { callProviderApi } from './http';
export type {
  HealthCheckContext,
  HealthResult,
  OutboundMessage,
  ProviderAdapter,
  SendContext,
  SendResult,
  QuotaReport,
} from '../providers/types';

export function now(): string {
  return new Date().toISOString();
}
