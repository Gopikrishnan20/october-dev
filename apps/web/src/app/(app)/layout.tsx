'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { KeyRound, LayoutDashboard, LogOut, Settings } from 'lucide-react';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';
import { Avatar, Logo, Skeleton } from '@/components/ui';
import { cn } from '@/lib/utils';

const nav = [
  { href: '/dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { href: '/providers', label: 'AI providers', icon: KeyRound },
  { href: '/settings', label: 'Settings', icon: Settings },
];

export default function AppLayout({ children }: { children: React.ReactNode }) {
  const session = useSession();
  const router = useRouter();
  const pathname = usePathname();
  const qc = useQueryClient();

  useEffect(() => {
    if (session.isSuccess && !session.data) {
      const next = typeof window !== 'undefined' ? window.location.pathname + window.location.search : pathname;
      router.replace(`/sign-in?next=${encodeURIComponent(next)}`);
    }
  }, [session.isSuccess, session.data, router, pathname]);

  async function signOut() {
    await api('/auth/sign-out', { method: 'POST' }).catch(() => undefined);
    qc.clear();
    router.replace('/sign-in');
  }

  if (session.isError) {
    return (
      <div className="flex min-h-dvh items-center justify-center p-6 text-center text-sm text-muted">
        Can&apos;t reach the October Dev API. Check that it&apos;s running, then reload.
      </div>
    );
  }

  if (!session.data) {
    return (
      <div className="mx-auto max-w-5xl space-y-4 p-8" aria-busy>
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }

  const { user } = session.data;
  return (
    <div className="flex min-h-dvh flex-col md:flex-row">
      <aside className="flex shrink-0 items-center justify-between border-b border-border bg-surface px-4 py-3 md:w-60 md:flex-col md:items-stretch md:justify-start md:border-r md:border-b-0 md:py-5">
        <Link href="/dashboard" className="md:mb-8 md:px-2">
          <Logo />
        </Link>
        <nav className="flex gap-1 md:flex-col" aria-label="Main">
          {nav.map((n) => (
            <Link
              key={n.href}
              href={n.href}
              className={cn(
                'flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors',
                pathname.startsWith(n.href) ? 'bg-surface-2 text-fg' : 'text-muted hover:bg-surface-2 hover:text-fg',
              )}
            >
              <n.icon className="size-4" aria-hidden />
              <span className="hidden sm:inline">{n.label}</span>
            </Link>
          ))}
        </nav>
        <div className="hidden items-center gap-2.5 border-t border-border px-2 pt-4 md:mt-auto md:flex">
          <Avatar name={user.name} src={user.avatarUrl} size={28} />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{user.name}</p>
            <p className="truncate text-xs text-subtle">{user.email}</p>
          </div>
          <button onClick={signOut} className="rounded p-1.5 text-muted hover:bg-surface-2 hover:text-fg" aria-label="Sign out">
            <LogOut className="size-4" />
          </button>
        </div>
      </aside>
      <main className="min-w-0 flex-1">{children}</main>
    </div>
  );
}
