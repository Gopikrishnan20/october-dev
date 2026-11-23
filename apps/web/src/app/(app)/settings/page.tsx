'use client';

import { useRouter } from 'next/navigation';
import { type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { UserDto } from '@october/shared';
import { api, ApiError } from '@/lib/api';
import { useSession } from '@/lib/session';
import { Alert, Button, Card, CardHeader, Input } from '@/components/ui';
import { VerifyBanner } from '@/components/verify-banner';

function errText(e: Error | null): string | null {
  if (!e) return null;
  if (e instanceof ApiError) return Object.values(e.fieldErrors)[0] ?? e.message;
  return 'Could not reach the server';
}

export default function SettingsPage() {
  const { data: session } = useSession();
  const qc = useQueryClient();
  const router = useRouter();

  const profile = useMutation({
    mutationFn: (name: string) => api<{ user: UserDto }>('/me', { method: 'PATCH', body: { name } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['session'] }),
  });
  const password = useMutation({
    mutationFn: (body: { currentPassword: string; newPassword: string }) => api('/me/password', { method: 'POST', body }),
  });
  const del = useMutation({
    mutationFn: (pw: string) => api('/me', { method: 'DELETE', body: { password: pw } }),
    onSuccess: () => {
      qc.clear();
      router.replace('/');
    },
  });

  if (!session) return null;

  return (
    <div className="mx-auto max-w-2xl space-y-6 px-4 py-8 sm:px-8">
      <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
      <VerifyBanner />

      <Card>
        <CardHeader title="Profile" description={session.user.email} />
        <form
          className="space-y-4 p-5"
          onSubmit={(e: FormEvent<HTMLFormElement>) => {
            e.preventDefault();
            profile.mutate(String(new FormData(e.currentTarget).get('name')));
          }}
        >
          {profile.error && <Alert>{errText(profile.error)}</Alert>}
          {profile.isSuccess && <Alert kind="success">Profile updated.</Alert>}
          <Input label="Display name" name="name" defaultValue={session.user.name} required />
          <div className="flex justify-end">
            <Button type="submit" loading={profile.isPending}>
              Save
            </Button>
          </div>
        </form>
      </Card>

      <Card>
        <CardHeader title="Password" description="Changing it signs out your other devices." />
        <form
          className="space-y-4 p-5"
          onSubmit={(e: FormEvent<HTMLFormElement>) => {
            e.preventDefault();
            const form = e.currentTarget;
            const f = new FormData(form);
            password.mutate(
              { currentPassword: String(f.get('current')), newPassword: String(f.get('next')) },
              { onSuccess: () => form.reset() },
            );
          }}
        >
          {password.error && <Alert>{errText(password.error)}</Alert>}
          {password.isSuccess && <Alert kind="success">Password changed.</Alert>}
          <Input label="Current password" name="current" type="password" autoComplete="current-password" required />
          <Input label="New password" name="next" type="password" autoComplete="new-password" required hint="At least 10 characters." />
          <div className="flex justify-end">
            <Button type="submit" loading={password.isPending}>
              Change password
            </Button>
          </div>
        </form>
      </Card>

      <Card className="border-danger/40">
        <CardHeader title="Delete account" description="Permanently removes your account, sessions and personal workspace." />
        <form
          className="space-y-4 p-5"
          onSubmit={(e: FormEvent<HTMLFormElement>) => {
            e.preventDefault();
            if (!confirm('Delete your account permanently? This cannot be undone.')) return;
            del.mutate(String(new FormData(e.currentTarget).get('password')));
          }}
        >
          {del.error && <Alert>{errText(del.error)}</Alert>}
          <Input label="Confirm with your password" name="password" type="password" autoComplete="current-password" required />
          <div className="flex justify-end">
            <Button type="submit" variant="danger" loading={del.isPending}>
              Delete account
            </Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
