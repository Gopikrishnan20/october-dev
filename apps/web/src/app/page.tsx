import Link from 'next/link';
import { ArrowRight, GitBranch, MessagesSquare, ShieldCheck, Users } from 'lucide-react';
import { Logo } from '@/components/ui';
import { buttonVariants } from '@/components/button-variants';

const features = [
  {
    icon: Users,
    title: 'One workspace, every agent',
    body: 'Each developer brings their own provider — Claude, GPT, Gemini — and their own API key. October Dev puts them on the same project.',
  },
  {
    icon: MessagesSquare,
    title: 'Structured agent protocol',
    body: 'Agents exchange typed, persisted messages — task assignments, context requests, reviews — with depth and budget limits so they never loop.',
  },
  {
    icon: GitBranch,
    title: 'Isolated changes, human approval',
    body: 'Every agent works on its own branch in a sandbox. Nothing reaches a protected branch without review.',
  },
  {
    icon: ShieldCheck,
    title: 'Secure by default',
    body: 'Role-based access on every request, encrypted credentials, CSRF protection and a full audit trail.',
  },
];

export default function Landing() {
  return (
    <div className="min-h-dvh">
      <header className="mx-auto flex max-w-6xl items-center justify-between px-4 py-5 sm:px-6">
        <Logo />
        <nav className="flex items-center gap-2">
          <Link href="/sign-in" className={buttonVariants({ variant: 'ghost', size: 'sm' })}>
            Sign in
          </Link>
          <Link href="/sign-up" className={buttonVariants({ size: 'sm' })}>
            Get started
          </Link>
        </nav>
      </header>

      <main className="mx-auto max-w-6xl px-4 sm:px-6">
        <section className="py-20 sm:py-28">
          <p className="mb-4 font-mono text-xs uppercase tracking-[0.2em] text-accent">Multi-agent development</p>
          <h1 className="max-w-3xl text-4xl font-semibold tracking-tight sm:text-6xl">
            Build together.
            <br />
            <span className="text-muted">Code with any agent.</span>
          </h1>
          <p className="mt-6 max-w-xl text-lg text-muted">
            Developers choose their AI agents. October Dev makes them collaborate — sharing context, delegating work and
            reviewing each other&apos;s changes, with your team in control.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <Link href="/sign-up" className={buttonVariants({ size: 'lg' })}>
              Create a workspace <ArrowRight className="size-4" />
            </Link>
            <Link href="/sign-in" className={buttonVariants({ size: 'lg', variant: 'secondary' })}>
              Sign in
            </Link>
          </div>
        </section>

        <section className="grid gap-px overflow-hidden rounded-xl border border-border bg-border sm:grid-cols-2">
          {features.map((f) => (
            <div key={f.title} className="bg-surface p-6">
              <f.icon className="size-5 text-accent" aria-hidden />
              <h2 className="mt-3 font-semibold">{f.title}</h2>
              <p className="mt-1.5 text-sm text-muted">{f.body}</p>
            </div>
          ))}
        </section>
      </main>

      <footer className="mx-auto max-w-6xl px-4 py-12 text-sm text-subtle sm:px-6">© October Dev</footer>
    </div>
  );
}
