'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Alert, Button, Card, RoleBadge, Skeleton } from '@/components/ui';
import { VerifyBanner } from '@/components/verify-banner';

interface Preview {
  projectName: string;
  role: string;
  email: string;
  invitedBy: string | null;
}

function AcceptInvite() {
  const token = useSearchParams().get('token') ?? '';
  const router = useRouter();
  const qc = useQueryClient();
  const preview = useQuery({
    queryKey: ['invite', token],
    queryFn: () => api<Preview>(`/invitations/preview?token=${encodeURIComponent(token)}`),
    enabled: !!token,
  });
  const accept = useMutation({
    mutationFn: () => api<{ projectId: string }>('/invitations/accept', { method: 'POST', body: { token } }),
    onSuccess: ({ projectId }) => {
      void qc.invalidateQueries({ queryKey: ['projects'] });
      router.replace(`/projects/${projectId}`);
    },
  });

  if (!token) return <Alert>This invitation link is missing its token.</Alert>;
  if (preview.isPending) return <Skeleton className="h-28" />;
  if (preview.isError) return <Alert>{preview.error.message}</Alert>;

  const p = preview.data;
  return (
    <Card className="p-6">
      <p className="text-sm text-muted">{p.invitedBy ?? 'A teammate'} invited you to join</p>
      <h1 className="mt-1 text-xl font-semibold">{p.projectName}</h1>
      <p className="mt-2 flex items-center gap-2 text-sm text-muted">
        as <RoleBadge role={p.role} />
      </p>
      {accept.error && (
        <div className="mt-4">
          <Alert>{accept.error.message}</Alert>
        </div>
      )}
      <Button className="mt-6 w-full" loading={accept.isPending} onClick={() => accept.mutate()}>
        Accept invitation
      </Button>
    </Card>
  );
}

export default function InvitePage() {
  return (
    <div className="mx-auto max-w-md space-y-4 px-4 py-16">
      <VerifyBanner />
      <Suspense>
        <AcceptInvite />
      </Suspense>
    </div>
  );
}
