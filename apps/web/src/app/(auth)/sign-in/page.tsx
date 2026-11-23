'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { SessionDto } from '@october/shared';
import { api, ApiError } from '@/lib/api';
import { Alert, Button, Input } from '@/components/ui';
import { OAuthButtons } from '@/components/oauth-buttons';

function safeNext(next: string | null): string {
  // Only allow same-site relative paths to prevent open redirects.
  return next && next.startsWith('/') && !next.startsWith('//') ? next : '/dashboard';
}

function SignInForm() {
  const router = useRouter();
  const params = useSearchParams();
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setLoading(true);
    setError(null);
    try {
      const session = await api<SessionDto>('/auth/sign-in', {
        method: 'POST',
        body: { email: form.get('email'), password: form.get('password') },
      });
      qc.setQueryData(['session'], session);
      router.push(safeNext(params.get('next')));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reach the server');
      setLoading(false);
    }
  }

  return (
    <>
      <h1 className="text-xl font-semibold">Welcome back</h1>
      <p className="mt-1 mb-6 text-sm text-muted">Sign in to your October Dev workspace.</p>
      <OAuthButtons />
      <form onSubmit={onSubmit} className="space-y-4" noValidate>
        {error && <Alert>{error}</Alert>}
        <Input label="Email" name="email" type="email" autoComplete="email" required autoFocus />
        <Input label="Password" name="password" type="password" autoComplete="current-password" required />
        <Button type="submit" className="w-full" loading={loading}>
          Sign in
        </Button>
      </form>
      <div className="mt-6 flex justify-between text-sm">
        <Link href="/forgot-password" className="text-muted hover:text-fg">
          Forgot password?
        </Link>
        <Link href="/sign-up" className="text-accent hover:underline">
          Create account
        </Link>
      </div>
    </>
  );
}

export default function SignInPage() {
  return (
    <Suspense>
      <SignInForm />
    </Suspense>
  );
}
