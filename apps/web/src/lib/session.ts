'use client';

import { useQuery } from '@tanstack/react-query';
import type { SessionDto } from '@october/shared';
import { api, ApiError } from './api';

export function useSession() {
  return useQuery<SessionDto | null>({
    queryKey: ['session'],
    queryFn: async () => {
      try {
        return await api<SessionDto>('/auth/session');
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      }
    },
    staleTime: 60_000,
  });
}
