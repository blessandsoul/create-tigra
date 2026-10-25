import { cookies, headers } from 'next/headers';
import type { Metadata, Viewport } from 'next';
import type React from 'react';
import { Inter, JetBrains_Mono } from 'next/font/google';

import { Providers } from './providers';
import { InputModalityTracker } from '@/components/common/InputModalityTracker';
import { APP_NAME } from '@/lib/constants/app.constants';
import { SESSION_MARKER_COOKIE } from '@/lib/utils/session-marker';
import './globals.css';

const inter = Inter({
  variable: '--font-inter',
  subsets: ['latin'],
});

const jetbrainsMono = JetBrains_Mono({
  variable: '--font-jetbrains-mono',
  subsets: ['latin'],
});

export const metadata: Metadata = {
  title: APP_NAME,
  description: 'A full-stack application built with Next.js and Fastify',
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>): Promise<React.ReactElement> {
  // Read the per-request nonce set by the proxy (src/proxy.ts). next-themes injects an inline
  // anti-FOUC <script> via dangerouslySetInnerHTML that Next does NOT auto-nonce,
  // so under our 'strict-dynamic' CSP it must be passed the nonce explicitly or
  // the browser refuses it (causing a flash / hydration mismatch).
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  // Whether this request carries the server's session marker, so the first
  // render already knows "signed out" from "not known yet" (store/index.ts).
  // Every page is already rendered per request (the nonce above), so reading a
  // cookie here changes no caching.
  const hasSession = Boolean((await cookies()).get(SESSION_MARKER_COOKIE)?.value);

  return (
    // The font preset consumes these next/font variables from :root. Keep the
    // generated classes on <html>; variables introduced only on <body> cannot
    // resolve the root-scoped Tailwind font tokens.
    // data-input: focus rings are keyboard-only. The page starts in pointer mode, so nothing shows a ring before the
    // first key press; InputModalityTracker switches it (lib/input-modality.ts, globals.css "Focus rings").
    <html
      lang="en"
      className={`${inter.variable} ${jetbrainsMono.variable}`}
      data-input="pointer"
      suppressHydrationWarning
    >
      <body className="font-sans antialiased">
        <Providers nonce={nonce} hasSession={hasSession}>{children}</Providers>
        <InputModalityTracker />
      </body>
    </html>
  );
}
