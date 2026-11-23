'use client';

import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { buttonVariants } from './ui';

const LABELS = { github: 'Continue with GitHub', google: 'Continue with Google' } as const;

/** Renders only the OAuth providers the API reports as configured. */
export function OAuthButtons() {
  const { data } = useQuery({
    queryKey: ['oauth-providers'],
    queryFn: () => api<{ oauthProviders: Array<'github' | 'google'> }>('/auth/providers'),
    staleTime: Infinity,
  });
  const providers = data?.oauthProviders ?? [];
  if (providers.length === 0) return null;
  return (
    <div className="space-y-2">
      {providers.map((p) => (
        <a key={p} href={`/api/auth/oauth/${p}/start`} className={buttonVariants({ variant: 'secondary', className: 'w-full' })}>
          {LABELS[p]}
        </a>
      ))}
      <div className="flex items-center gap-3 py-2 text-xs text-subtle">
        <span className="h-px flex-1 bg-border" />
        or
        <span className="h-px flex-1 bg-border" />
      </div>
    </div>
  );
}
