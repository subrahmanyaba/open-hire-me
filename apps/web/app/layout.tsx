import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { headers } from 'next/headers';
import './globals.css';
import { Providers } from '@/components/providers';
import { themeInitScript } from '@/components/theme';

export const metadata: Metadata = {
  title: { default: 'TalentOS · Agentic Talent Platform', template: '%s · TalentOS' },
  description: 'Recruiter command center and candidate experience simulator',
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Per-request CSP nonce from middleware.ts (reading headers makes every page dynamic, which a nonce requires).
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body className="min-h-screen bg-background font-sans text-foreground antialiased">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
