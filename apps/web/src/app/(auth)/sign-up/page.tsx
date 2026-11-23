'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { SignUpInput, type SessionDto } from '@october/shared';
import { api, ApiError } from '@/lib/api';
import { Alert, Button, Input } from '@/components/ui';
import { OAuthButtons } from '@/components/oauth-buttons';

export default function SignUpPage() {
  const router = useRouter();
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const raw = { name: form.get('name'), email: form.get('email'), password: form.get('password') };
    // Same schema the API uses — instant feedback, server still re-validates.
    const parsed = SignUpInput.safeParse(raw);
    if (!parsed.success) {
      setFields(Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), i.message])));
      return;
    }
    setFields({});
    setError(null);
    setLoading(true);
    try {
      const session = await api<SessionDto>('/auth/sign-up', { method: 'POST', body: parsed.data });
      qc.setQueryData(['session'], session);
      router.push('/dashboard');
    } catch (err) {
      if (err instanceof ApiError) {
        setFields(err.fieldErrors);
        setError(err.message);
      } else setError('Could not reach the server');
      setLoading(false);
    }
  }

  return (
    <>
      <h1 className="text-xl font-semibold">Create your account</h1>
      <p className="mt-1 mb-6 text-sm text-muted">You&apos;ll get a personal workspace to start a project.</p>
      <OAuthButtons />
      <form onSubmit={onSubmit} className="space-y-4" noValidate>
        {error && <Alert>{error}</Alert>}
        <Input label="Name" name="name" autoComplete="name" required error={fields.name} autoFocus />
        <Input label="Email" name="email" type="email" autoComplete="email" required error={fields.email} />
        <Input
          label="Password"
          name="password"
          type="password"
          autoComplete="new-password"
          required
          error={fields.password}
          hint="At least 10 characters."
        />
        <Button type="submit" className="w-full" loading={loading}>
          Create account
        </Button>
      </form>
      <p className="mt-6 text-center text-sm text-muted">
        Already have an account?{' '}
        <Link href="/sign-in" className="text-accent hover:underline">
          Sign in
        </Link>
      </p>
    </>
  );
}
