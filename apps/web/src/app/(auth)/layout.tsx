import Link from 'next/link';
import { Logo } from '@/components/ui';

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center px-4 py-12">
      <Link href="/" className="mb-8" aria-label="October Dev home">
        <Logo className="text-lg" />
      </Link>
      <div className="w-full max-w-sm animate-fade-in rounded-xl border border-border bg-surface p-6 shadow-2xl shadow-black/30">
        {children}
      </div>
    </div>
  );
}
