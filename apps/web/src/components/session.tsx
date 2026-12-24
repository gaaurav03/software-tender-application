'use client';

import { createContext, useContext, type ReactNode } from 'react';
import type { Role } from '@tf/domain';
import type { Loadable } from '@/lib/api';
import type { Me } from '@/lib/types';

const Ctx = createContext<Loadable<Me> | null>(null);
export const SessionProvider = ({ value, children }: { value: Loadable<Me>; children: ReactNode }) => <Ctx.Provider value={value}>{children}</Ctx.Provider>;

export function useSession() {
  const v = useContext(Ctx);
  if (!v) throw new Error('useSession outside SessionProvider');
  return v;
}

const RANK: Record<Role, number> = { member: 1, reviewer: 2, admin: 3 };
/** Interface hint only; the API checks roles on every request. */
export function useCan(need: Role) {
  const s = useSession();
  return !!s.data && RANK[s.data.user.role] >= RANK[need];
}
