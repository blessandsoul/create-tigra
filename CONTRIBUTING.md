# Contributing to create-tigra

Thanks for wanting to make create-tigra better. Bug fixes, new modules, core features, docs, tests and ideas are all
welcome. Every pull request is reviewed by the maintainer, who merges it or explains why not. Everyone taking part
follows the [Code of Conduct](CODE_OF_CONDUCT.md).

- [Before you start](#before-you-start)
- [How the repository is laid out](#how-the-repository-is-laid-out)
- [Making a change](#making-a-change)
- [Testing your change](#testing-your-change)
- [Opening a pull request](#opening-a-pull-request)
- [Security issues](#security-issues)

## Before you start

**Small fix?** Open the pull request directly.

**Bigger change?** Open an issue first and describe what you want to change and why: a new core feature, a different
library or stack piece, a new deploy target, or anything that changes what every generated project gets. A short
conversation up front saves you from spending a week on something that cannot be merged as it is.

**One thing the template will not take: UI pages.** The client ships the wiring (the API client, the sign-in flow,
the forms, the security headers), not screens. Every app looks different, so pages belong to each project. Components
and hooks that pages use are welcome.

## How the repository is laid out

```text
bin/create-tigra.js   the CLI: asks the questions, copies template/, fills placeholders, writes .env files
template/             the scaffold every new project starts from: server/, client/, AGENTS.md, .github/
modules/              optional features added with `create-tigra add <module>`
lib/patchers/         the code that applies a module to a project
docs/                 guides for porting fixes into projects made with older versions
scripts/              repository checks (for example the first-migration check)
```

Generated projects never update themselves, so a fix only reaches new projects. If a change matters for existing
projects too, say so in the pull request: it goes into `CHANGELOG.md` with porting notes.

## Making a change

- **Change `template/`, not a generated app.** Generate a project to test, but make the change in the template (or in
  `modules/` and `lib/patchers/` for a module).
- **Explain the why in comments.** Important or non-obvious code gets a short comment: what it is for, what must stay
  true, the edge case it handles. Keep comments accurate when behaviour changes.
- **Keep the agent files in sync.** `template/AGENTS.md`, `template/server/AGENTS.md` and `template/client/AGENTS.md`
  are the rules agents and people follow in generated projects. If your change adds a convention or changes one,
  update them. The root `AGENTS.md` holds the rules for changing this repository.
- **Changed the database schema?** Regenerate the first migration and check it:

  ```bash
  cd template/server
  npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script > prisma/migrations/0_init/migration.sql
  cd ../..
  npm run check:init-migration
  ```

- **Touched a Dockerfile?** The libvips stage must stay byte-identical in `template/server/Dockerfile` and
  `template/client/Dockerfile`.
- **Added or updated a dependency?** Write the lockfile with npm 11.19 or newer (`npm -v`); the Docker images install
  with `npm ci` under npm 11.19.1. Say in the pull request why the dependency is needed.

## Testing your change

Generate a project from your branch twice: once without modules and once with all of them. The CLI asks three
questions (email verification, performance metrics, error and warning tracking). Answer them by hand, or let
`scripts/scaffold-fixture.mjs` answer them (CI uses it too):

```bash
node bin/create-tigra.js my-test                       # interactive: answer the questions
node scripts/scaffold-fixture.mjs my-test no no no     # no modules
node scripts/scaffold-fixture.mjs my-test-all yes yes yes  # email verification, metrics, error tracking
```

Then, in each generated project:

```bash
cd my-test/server
npm ci
npx prisma generate
npm run lint && npm run typecheck && npm run test:coverage && npm run build
npm run test:integration   # needs Docker (Testcontainers), or see server/docs/testing.md

cd ../client
npm ci
npm run lint && npm run typecheck && npm run test:coverage && npm run build
```

Changed a module? Also run `npx create-tigra add <module>` from a generated project (use
`node <path-to-your-clone>/bin/create-tigra.js add <module>`) and run the same checks.

CI (`.github/workflows/ci.yml`) runs all of this on your pull request: the template's own checks, then fresh projects
of both kinds with their full gate.

## Opening a pull request

- One topic per pull request.
- Commit subjects follow [Conventional Commits](https://www.conventionalcommits.org/) with a scope, as in the
  history: `fix(template): …`, `feat(client): …`, `docs(deploy): …`.
- Say what changed, why, and how you tested it (which project kinds, which checks). The pull request template asks for
  exactly that.
- Releases, version numbers and the changelog are the maintainer's job; you do not need to bump anything.

**Written with an AI assistant?** Welcome, on the same terms as any other pull request: the checks above ran, you can
explain the change in your own words, and you can answer review questions about it.

## Security issues

Do not open a public issue for a vulnerability. Report it privately as described in [SECURITY.md](SECURITY.md).

## License

By contributing, you agree that your contribution is licensed under the [MIT License](LICENSE) of this project.
