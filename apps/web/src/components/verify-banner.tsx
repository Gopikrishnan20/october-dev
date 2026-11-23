'use client';

import { useMutation } from '@tanstack/react-query';
import { MailWarning } from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import { useSession } from '@/lib/session';
import { Button } from './ui';

export function VerifyBanner() {
  const { data } = useSession();
  const resend = useMutation({ mutationFn: () => api('/auth/resend-verification', { method: 'POST' }) });
  if (!data || data.user.emailVerified) return null;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-accent/30 bg-accent/10 px-4 py-3 text-sm">
      <MailWarning className="size-4 text-accent" aria-hidden />
      <p className="flex-1">
        Verify <strong>{data.user.email}</strong> to accept project invitations.
        {resend.isSuccess && <span className="text-success"> New link sent.</span>}
        {resend.isError && (
          <span className="text-danger"> {resend.error instanceof ApiError ? resend.error.message : 'Failed to send.'}</span>
        )}
      </p>
      <Button size="sm" variant="secondary" loading={resend.isPending} onClick={() => resend.mutate()}>
        Resend email
      </Button>
    </div>
  );
}
