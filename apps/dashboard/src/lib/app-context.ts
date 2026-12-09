import { createContext, useContext } from 'react';
import type { Settings, User } from './types';

export interface AppValue {
  user: User | null;
  settings: Settings | null;
  /** Re-fetch `GET /api/settings` (used after saving settings). */
  refreshSettings: () => Promise<void>;
  logout: () => Promise<void>;
}

export const AppContext = createContext<AppValue | null>(null);

export function useApp(): AppValue {
  const value = useContext(AppContext);
  if (!value) throw new Error('useApp must be used inside <AppContext.Provider>');
  return value;
}
