# Security policy

create-tigra generates the authentication, sessions, rate limits, uploads and deployment setup of other people's
applications, so a vulnerability here can end up in many projects. Please report it privately.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a
vulnerability**. Only the maintainer sees the report.

Please include:

- what an attacker can do, and which version or commit you tested;
- the steps to reproduce it on a freshly generated project, or the template file and line involved;
- whether it needs the email-verification module or another module.

Do not open a public issue or pull request for it, and do not test against applications you do not own.

The report stays private until a fix is released.

## What is in scope

- The CLI (`bin/`, `lib/`), the scaffold (`template/`) and the modules (`modules/`).
- Fixes go into the latest major version (5.x).

Problems in a dependency itself (Next.js, Fastify, Prisma and others) belong to that project. If create-tigra uses
it in an unsafe way, that is in scope here.

## After a fix

Generated projects never update themselves. Every security fix is listed in [CHANGELOG.md](CHANGELOG.md) with what to
change in an existing project, so you can port it into apps you already generated.
