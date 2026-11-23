'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '@/lib/api';
import { Alert } from '@/components/ui';
import { Loader2 } from 'lucide-react';

function Verify() {
  const token = useSearchParams().get('token') ?? '';
  const qc = useQueryClient();
  const [state, setState] = useState<'pending' | 'ok' | 'error'>('pending');
  const [message, setMessage] = useState('');
  const ran = useRef(false);

  useEffect(() => {
    // Tokens are single-use; guard against StrictMode's double effect.
    if (ran.current) return;
    ran.current = true;
    if (!token) {
      setState('error');
      setMessage('This link is missing its token.');
      return;
    }
    api('/auth/verify-email', { method: 'POST', body: { token } })
      .then(() => {
        setState('ok');
        void qc.invalidateQueries({ queryKey: ['session'] });
      })
      .catch((err) => {
        setState('error');
        setMessage(err instanceof ApiError ? err.message : 'Could not reach the server');
      });
  }, [token, qc]);

  if (state === 'pending')
    return (
      <p className="flex items-center gap-2 text-sm text-muted">
        <Loader2 className="size-4 animate-spin" /> Verifying…
      </p>
    );
  return (
    <>
      {state === 'ok' ? <Alert kind="success">Your email is verified.</Alert> : <Alert>{message}</Alert>}
      <Link href="/dashboard" className="mt-4 block text-center text-sm text-accent hover:underline">
        Go to dashboard
      </Link>
    </>
  );
}

export default function VerifyEmailPage() {
  return (
    <>
      <h1 className="mb-6 text-xl font-semibold">Email verification</h1>
      <Suspense>
        <Verify />
      </Suspense>
    </>
  );
}
