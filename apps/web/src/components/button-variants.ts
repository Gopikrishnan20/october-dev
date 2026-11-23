import { cva } from 'class-variance-authority';

// Plain module (no 'use client') so server components can style links as buttons.
export const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 rounded-md text-sm font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 cursor-pointer',
  {
    variants: {
      variant: {
        primary: 'bg-accent text-accent-fg hover:brightness-110',
        secondary: 'bg-surface-2 text-fg border border-border hover:bg-border/60',
        ghost: 'text-muted hover:text-fg hover:bg-surface-2',
        danger: 'bg-danger/15 text-danger border border-danger/40 hover:bg-danger/25',
      },
      size: { sm: 'h-8 px-3', md: 'h-9 px-4', lg: 'h-11 px-6 text-base' },
    },
    defaultVariants: { variant: 'primary', size: 'md' },
  },
);
