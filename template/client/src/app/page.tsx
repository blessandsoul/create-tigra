import type React from 'react';
import type { Metadata } from 'next';

import Image from 'next/image';

import { ThemeToggle } from '@/components/common/ThemeToggle';
import { Button } from '@/components/ui/button';
import { CopyCommand } from '@/features/welcome/components/CopyCommand';
import { StackStatus } from '@/features/welcome/components/StackStatus';

import { APP_NAME } from '@/lib/constants/app.constants';

export const metadata: Metadata = {
  title: APP_NAME,
  description: `Welcome to ${APP_NAME} — generated with create-tigra`,
};

/*
 * The welcome page of a freshly generated project. Left: what the project is and a live check of the API, database
 * and Redis. Right: three steps to a first page of your own.
 *
 * To replace it: put your own home page in this file and delete src/features/welcome/ (used only by this page).
 */
export default function WelcomePage(): React.ReactElement {
  return (
    <main className="relative min-h-dvh">
      <ThemeToggle className="absolute top-5 right-5 z-10" />

      {/*
        Layout. grid-cols-1 is minmax(0, 1fr): without it the single phone column grows to the widest command line and
        html/body (overflow-x: hidden) cut the page off on the right.
        From lg up both columns share three rows (1fr / auto / 1fr) through subgrid: the two content blocks sit in the
        middle row, so the pair is centred vertically and both blocks share one centre line (the steps keep their own
        40px spacing; stretching them to the left block's height left gaps far too wide). The credit sits at the bottom
        of the last row: the outer rows stay equal (pair exactly centred) whenever there is room for it, and on a
        short, narrow screen the last row grows to fit it instead of the credit covering the buttons.
      */}
      <div className="grid min-h-dvh grid-cols-1 lg:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)] lg:grid-rows-[1fr_auto_1fr]">
        <section className="flex flex-col gap-10 border-b border-border px-6 pt-20 pb-10 sm:px-10 lg:row-span-3 lg:grid lg:grid-rows-subgrid lg:gap-0 lg:border-r lg:border-b-0 lg:px-14 lg:py-8">
          <div className="flex flex-col gap-5 lg:row-start-2">
            {/* The template's logo. public/logo.png and the favicon (src/app/icon.png) are the same greyscale file;
                dark mode inverts it here. */}
            <Image
              src="/logo.png"
              alt={`${APP_NAME} logo`}
              width={112}
              height={112}
              priority
              className="size-14 object-contain dark:invert"
            />

            <h1 className="text-[2.5rem] leading-[0.98] font-semibold tracking-[-0.045em] text-balance md:text-5xl lg:text-[3.5rem]">
              {APP_NAME} is ready to build on.
            </h1>
            <p className="max-w-[40ch] text-[15.5px] leading-relaxed text-muted-foreground">
              Everything it needs is checked below. Then three steps take you to your own first page.
            </p>

            <StackStatus />

            <div className="flex flex-wrap gap-2.5">
              <Button asChild size="lg" className="rounded-full">
                <a href="https://github.com/blessandsoul/create-tigra" target="_blank" rel="noopener noreferrer">
                  Read the docs
                </a>
              </Button>
              <Button asChild size="lg" variant="outline" className="rounded-full">
                <a href="https://github.com/blessandsoul/create-tigra/issues" target="_blank" rel="noopener noreferrer">
                  Report an issue
                </a>
              </Button>
            </div>
          </div>

          {/* Credit for the scaffold (create-tigra), not for the generated app. Goes away with this page. */}
          <div className="space-y-1 text-xs text-muted-foreground lg:row-start-3 lg:self-end lg:pt-4">
            <p>Generated with create-tigra</p>
            <p>Created by Tornike Epitashvili, CTO of aiNOW LLC</p>
          </div>
        </section>

        {/* The steps keep a readable width (max-w-xl), centred in their column. */}
        <div className="flex justify-center px-6 py-10 sm:px-10 lg:row-span-3 lg:grid lg:grid-rows-subgrid lg:justify-items-center lg:px-14 lg:py-8">
          <ol className="flex w-full max-w-xl flex-col gap-10 lg:row-start-2 lg:self-center">
            {/* The template ships the sign-in forms but no pages (see the client README), so step 1 names the files to
                create rather than linking to pages that do not exist yet. */}
            <Step number={1} title="Add sign-up and sign-in pages">
              <p>
                The forms are ready. Put <Code>RegisterForm</Code> in <Code>src/app/(auth)/register/page.tsx</Code> and{' '}
                <Code>LoginForm</Code> in <Code>src/app/(auth)/login/page.tsx</Code>. The client README lists every page
                the app expects.
              </p>
            </Step>

            <Step number={2} title="Make yourself an admin">
              <p>Sign up, then give your account the admin role from the server folder.</p>
              <CopyCommand command="npm run make-admin -- you@example.com" />
            </Step>

            <Step number={3} title="Make this page yours">
              <p>
                Replace <Code>src/app/page.tsx</Code> with your own home page and delete <Code>src/features/welcome</Code>.
              </p>
              <CopyCommand command="code client/src/app/page.tsx" />
            </Step>
          </ol>
        </div>
      </div>
    </main>
  );
}

/** A file name or identifier inside a step's text. */
function Code({ children }: { children: React.ReactNode }): React.ReactElement {
  // overflow-wrap:anywhere lets a long path such as src/app/(auth)/register/page.tsx break on a narrow phone.
  return (
    <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[12.5px] [overflow-wrap:anywhere] text-foreground">
      {children}
    </code>
  );
}

/** One numbered step. The numbers are real: the steps are meant to be done in this order. */
function Step({ number, title, children }: { number: number; title: string; children: React.ReactNode }): React.ReactElement {
  return (
    <li className="grid grid-cols-[30px_minmax(0,1fr)] gap-x-4 gap-y-1.5">
      <span
        aria-hidden="true"
        className="row-span-3 grid size-[30px] place-items-center rounded-full border border-border text-[13px] font-semibold"
      >
        {number}
      </span>
      <h2 className="text-[17px] font-semibold tracking-[-0.015em]">
        <span className="sr-only">Step {number}: </span>
        {title}
      </h2>
      <div className="col-start-2 text-[14.5px] leading-relaxed text-muted-foreground">{children}</div>
    </li>
  );
}
