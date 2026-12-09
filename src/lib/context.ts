import type { Context } from 'hono';
import type { Env } from '../env';
import type { AuthContext } from '../security/session';

/** Per-request values shared between middleware and handlers. */
export interface Variables {
  requestId: string;
  auth: AuthContext;
}

/** The Hono environment shape used by every route in this application. */
export type AppEnv = { Bindings: Env; Variables: Variables };

/** Convenience alias so handlers can write `AppContext` instead of generics. */
export type AppContext = Context<AppEnv>;
