'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useState, type FormEvent } from 'react';
import { api, ApiError } from '@/lib/api';
import { Alert, Button, Input } from '@/components/ui';

function ResetForm() {
  const token = useSearchParams().get('token') ?? '';
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    if (form.get('password') !== form.get('confirm')) return setError('Passwords do not match');
    setLoading(true);
    setError(null);
    try {
      await api('/auth/password-reset/confirm', { method: 'POST', body: { token, password: form.get('password') } });
      setDone(true);
    } catch (err) {
      setError(err instanceof ApiError ? (err.fieldErrors.password ?? err.message) : 'Could not reach the server');
    } finally {
      setLoading(false);
    }
  }

  if (!token) return <Alert>This reset link is missing its token. Request a new one.</Alert>;
  if (done)
    return (
      <>
        <Alert kind="success">Password updated. All other sessions were signed out.</Alert>
        <Link href="/sign-in" className="mt-4 block text-center text-sm text-accent hover:underline">
          Sign in
        </Link>
      </>
    );
  return (
    <form onSubmit={onSubmit} className="space-y-4">
      {error && <Alert>{error}</Alert>}
      <Input label="New password" name="password" type="password" autoComplete="new-password" required hint="At least 10 characters." />
      <Input label="Confirm password" name="confirm" type="password" autoComplete="new-password" required />
      <Button type="submit" className="w-full" loading={loading}>
        Update password
      </Button>
    </form>
  );
}

export default function ResetPasswordPage() {
  return (
    <>
      <h1 className="mb-6 text-xl font-semibold">Choose a new password</h1>
      <Suspense>
        <ResetForm />
      </Suspense>
    </>
  );
}
