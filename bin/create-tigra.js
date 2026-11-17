#!/usr/bin/env node

import { Command } from 'commander';
import prompts from 'prompts';
import chalk from 'chalk';
import ora from 'ora';
import fs from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import { projectPath, stageScaffold } from '../lib/project-files.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'));
const VERSION = packageJson.version;

const TEMPLATE_DIR = path.join(__dirname, '..', 'template');

// Non-secret placeholder written into the COMMITTED server/.env.example.
// The real secret replaces it only in the git-ignored server/.env.
const JWT_SECRET_PLACEHOLDER = 'CHANGE_ME_generate_with_openssl_rand_hex_48';

// Files that contain template variables and need replacement
const FILES_TO_REPLACE = [
  'AGENTS.md',
  // The project's own README: its name, database and local ports.
  'README.md',
  'server/package.json',
  'server/.env.example',
  'server/docker-compose.yml',
  'client/package.json',
  // The shipped lockfiles carry {{PROJECT_NAME}} in their root "name" fields.
  'server/package-lock.json',
  'client/package-lock.json',
  'client/.env.example',
  'client/.env.example.production',
  'server/postman/collection.json',
  'server/postman/environment.json',
];

// Directories/files to skip when copying
const SKIP_PATTERNS = [
  'node_modules',
  '.next',
  'dist',
  'out',
  '.npmignore',
  // package-lock.json is NOT skipped: new projects get the template's tested
  // lockfiles, written with the npm in the Dockerfiles' image, so the first
  // `npm ci` (locally and in Docker) installs exactly the versions we tested.
  // Without them every project resolved fresh versions on first install.
  'pnpm-lock.yaml',
  'yarn.lock',
];

function toKebabCase(str) {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function toSnakeCase(str) {
  return str.replace(/-/g, '_');
}

function toTitleCase(str) {
  return str
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function validateProjectName(name) {
  if (!name || name.trim().length === 0) {
    return 'Project name cannot be empty';
  }
  const kebab = toKebabCase(name);
  if (kebab.length === 0) {
    return 'Project name must contain at least one alphanumeric character';
  }
  if (kebab.length > 214) {
    return 'Project name is too long (max 214 characters)';
  }
  return true;
}

// The generated apps need newer tools than this CLI itself (which runs on Node
// 22.12+): Node 24+ (their package.json engines and Docker images) and npm
// 11.19+ (the npm in those images; an older npm writes lockfiles that the
// image's `npm ci` rejects at deploy time). Warn, never stop: the project is
// still created, and the tools can be updated before the first `npm ci`.
const APP_MIN_NODE_MAJOR = 24;
const APP_MIN_NPM = { major: 11, minor: 19 };

function appRuntimeWarnings() {
  const warnings = [];
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (nodeMajor < APP_MIN_NODE_MAJOR) {
    warnings.push(`Node ${process.versions.node} found: the new project needs Node ${APP_MIN_NODE_MAJOR} or newer.`);
  }
  // npm names itself in npm_config_user_agent ("npm/11.6.1 node/v24.11.0 ...")
  // when it launches this CLI (npx, npm create, npm run). Launched any other
  // way, npm is not checked rather than spawning it.
  const npm = /\bnpm\/(\d+)\.(\d+)\./.exec(process.env.npm_config_user_agent ?? '');
  if (npm) {
    const major = Number(npm[1]);
    const minor = Number(npm[2]);
    if (major < APP_MIN_NPM.major || (major === APP_MIN_NPM.major && minor < APP_MIN_NPM.minor)) {
      warnings.push(
        `npm ${major}.${minor} found: use npm ${APP_MIN_NPM.major}.${APP_MIN_NPM.minor} or newer ` +
          `(npm install -g npm@${APP_MIN_NPM.major}), or the Docker build rejects your lockfiles.`,
      );
    }
  }
  return warnings;
}

function shouldSkip(filePath) {
  const parts = filePath.split(path.sep);
  return parts.some((part) => {
    const name = part.toLowerCase();
    return SKIP_PATTERNS.includes(name) ||
      (/^\.env(?:\.|$)/.test(name) && !['.env.example', '.env.example.production'].includes(part));
  });
}

async function copyTemplate(templateDir, targetDir) {
  const entries = await fs.readdir(templateDir, { withFileTypes: true });

  for (const entry of entries) {
    const srcPath = path.join(templateDir, entry.name);
    const relativePath = path.relative(TEMPLATE_DIR, srcPath);

    if (shouldSkip(relativePath)) {
      continue;
    }

    // The repository stores the gitignore without a leading dot so npm reliably
    // includes it in the published template; generated projects receive the dotfile.
    let destName = entry.name;
    if (entry.name === 'gitignore') destName = '.gitignore';

    const destPath = path.join(targetDir, destName);

    if (entry.isDirectory()) {
      await projectPath(targetDir, destName, 'directory');
      await fs.mkdir(destPath);
      await copyTemplate(srcPath, destPath);
    } else if (entry.isFile()) {
      await projectPath(targetDir, destName, 'file');
      await fs.copyFile(srcPath, destPath, fs.constants.COPYFILE_EXCL);
    } else {
      throw new Error(`Unsupported scaffold template entry: ${relativePath}`);
    }
  }
}

function replaceVariables(content, variables) {
  let result = content;
  for (const [key, value] of Object.entries(variables)) {
    result = result.replaceAll(`{{${key}}}`, value);
  }
  return result;
}

// When stdin is closed/non-interactive, `prompts` never settles its promise:
// the event loop drains and Node exits 0 mid-await — no scaffold, no error.
// That silently "succeeds" in CI. Track the in-flight prompt and fail loudly.
let activePromptMessage = null;

process.on('exit', (code) => {
  if (activePromptMessage !== null && code === 0) {
    // writeSync: stderr writes via console.error can be lost in an 'exit'
    // handler when stderr is a pipe (async on Windows).
    fs.writeSync(
      2,
      `\n  Aborted: the prompt "${activePromptMessage}" was not answered ` +
        `(stdin is closed or non-interactive).\n` +
        `  Run in an interactive terminal, or pipe answers via stdin.\n\n`,
    );
    process.exitCode = 1;
  }
});

async function ask(question) {
  activePromptMessage = question.message;
  const response = await prompts(question, {
    onCancel: () => {
      console.error(chalk.red('\n  Cancelled.\n'));
      process.exit(1);
    },
  });
  activePromptMessage = null;
  if (response[question.name] === undefined) {
    console.error(
      chalk.red(`\n  Aborted: no answer received for "${question.message}".\n`),
    );
    process.exit(1);
  }
  return response;
}

function registerAddCommand(program) {
  program
    .command('add <module>')
    .description('Add a module to an existing Tigra project')
    .action(async (moduleName) => {
      console.log();
      console.log(chalk.bold('  Create Tigra') + chalk.dim(` v${VERSION}`) + chalk.dim(' — add module'));
      console.log();

      const projectDir = await fs.realpath(process.cwd());

      // Detect if we're inside a Tigra project
      const { stat: hasServer } = await projectPath(projectDir, 'server/src/modules/auth', 'directory');
      const { stat: hasClient } = await projectPath(projectDir, 'client/src/features/auth', 'directory');

      if (!hasServer || !hasClient) {
        console.error(chalk.red('  This does not appear to be a Tigra project.'));
        console.error(chalk.dim('  Run this command from the root of your project (the folder containing server/ and client/).'));
        console.log();
        process.exit(1);
      }

      const availableModules = ['email-verification', 'metrics', 'diagnostics'];

      if (!availableModules.includes(moduleName)) {
        console.error(chalk.red(`  Unknown module: "${moduleName}"`));
        console.log();
        console.log(chalk.dim('  Available modules:'));
        for (const m of availableModules) {
          console.log(chalk.cyan(`    - ${m}`));
        }
        console.log();
        process.exit(1);
      }

      if (moduleName === 'metrics') {
        const spinner = ora('Adding performance metrics module...').start();
        try {
          const { applyMetricsModule } = await import('../lib/patchers/metrics.patcher.js');
          const installed = await applyMetricsModule(projectDir);
          spinner.succeed(installed ? 'Performance metrics module added!' : 'Performance metrics is already installed.');
          if (installed) {
            console.log('  Apply the Prisma migration and regenerate the client from server/.');
            console.log('  See server/docs/performance.md for settings and the admin API.');
          }
        } catch (error) {
          spinner.fail('Failed to add performance metrics');
          console.error(chalk.red(`\n  ${error.message}\n`));
          process.exit(1);
        }
        return;
      }

      if (moduleName === 'diagnostics') {
        const spinner = ora('Adding error and warning diagnostics...').start();
        try {
          const { applyDiagnosticsModule } = await import('../lib/patchers/diagnostics.patcher.js');
          const installed = await applyDiagnosticsModule(projectDir);
          spinner.succeed(installed ? 'Diagnostics module added!' : 'Diagnostics is already installed.');
          if (installed) console.log('  Apply the Prisma migration and regenerate the client from server/. See server/docs/diagnostics.md.');
        } catch (error) {
          spinner.fail('Failed to add diagnostics');
          console.error(chalk.red(`\n  ${error.message}\n`));
          process.exit(1);
        }
        return;
      }

      if (moduleName === 'email-verification') {
        const spinner = ora('Adding email verification module...').start();

        try {
          const { applyEmailVerificationModule } = await import(
            '../lib/patchers/email-verification.patcher.js'
          );
          // Also switches REQUIRE_USER_VERIFICATION on (env.ts default + every
          // server env file), exactly as at scaffold time.
          const installed = await applyEmailVerificationModule(projectDir);
          if (!installed) {
            spinner.succeed('Email verification is already installed in this project.');
            return;
          }

          spinner.succeed('Email verification module added!');
        } catch (error) {
          spinner.fail('Failed to add email verification module');
          console.error(chalk.red(`\n  ${error.message}\n`));
          process.exit(1);
        }

        const dim = chalk.dim;
        const cyan = chalk.cyan;
        const green = chalk.green;

        console.log();
        console.log(green('  ✓ ') + 'Files added:');
        console.log(dim('    server/src/modules/auth/verification.service.ts'));
        console.log(dim('    server/src/modules/auth/verification.controller.ts'));
        console.log(dim('    client/src/features/auth/services/verification.service.ts'));
        console.log(dim('    client/src/features/auth/hooks/useVerification.ts'));
        console.log();
        console.log(green('  ✓ ') + 'Files patched:');
        console.log(dim('    auth.routes.ts, auth.schemas.ts, auth.service.ts, jobs/index.ts'));
        console.log(dim('    rate-limit.config.ts, api-endpoints.ts, error.ts, useAuth.ts'));
        console.log(dim('    postman/collection.json'));
        console.log();
        console.log(green('  ✓ ') + 'REQUIRE_USER_VERIFICATION=true in server/.env');
        console.log();
        console.log(dim('  Next steps:'));
        console.log(cyan('    1 ') + 'Set ' + chalk.bold('RESEND_API_KEY') + ' in server/.env');
        console.log(cyan('    2 ') + 'Restart the server');
        console.log();
      }
    });
}

async function main() {
  const program = new Command();

  // Define the add subcommand BEFORE the default command so Commander recognizes it
  program
    .name('create-tigra')
    .description('Create a production-ready full-stack app with Next.js + Fastify + Prisma + Redis')
    .version(VERSION);

  // ─── Add module subcommand ────────────────────────────────────
  registerAddCommand(program);

  // ─── Default: scaffold new project ────────────────────────────
  program
    .argument('[project-name]', 'Name for your new project')
    .action(async (projectNameArg) => {
      console.log();
      console.log(chalk.bold('  Create Tigra') + chalk.dim(` v${VERSION}`));
      console.log();
      const runtimeWarnings = appRuntimeWarnings();
      for (const warning of runtimeWarnings) {
        console.log(chalk.yellow(`  ! ${warning}`));
      }
      if (runtimeWarnings.length > 0) console.log();

      let projectName = projectNameArg;

      if (!projectName) {
        const response = await ask({
          type: 'text',
          name: 'projectName',
          message: 'What is your project name?',
          validate: validateProjectName,
        });
        projectName = response.projectName;
      }

      // Validate and normalize
      const validation = validateProjectName(projectName);
      if (validation !== true) {
        console.error(chalk.red(`\n  ${validation}\n`));
        process.exit(1);
      }

      projectName = toKebabCase(projectName);

      const parent = await fs.realpath(process.cwd());
      const { file: targetDir, stat: targetStat } = await projectPath(parent, projectName, 'directory');

      // Check if directory exists and is non-empty
      if (targetStat) {
        const files = await fs.readdir(targetDir);
        if (files.length > 0) {
          console.error(chalk.red(`\n  Directory "${projectName}" already exists and is not empty.\n`));
          process.exit(1);
        }
      }

      // Ask about email verification
      const { enableVerification } = await ask({
        type: 'toggle',
        name: 'enableVerification',
        message: 'Enable email verification for new users?',
        initial: false,
        active: 'Yes',
        inactive: 'No',
        hint: 'Users must verify email before accessing the app',
      });

      const { enableMetrics } = await ask({
        type: 'toggle',
        name: 'enableMetrics',
        message: 'Enable performance metrics?',
        initial: false,
        active: 'Yes',
        inactive: 'No',
        hint: 'Collect request, runtime and browser measurements',
      });

      const { enableDiagnostics } = await ask({
        type: 'toggle',
        name: 'enableDiagnostics',
        message: 'Enable error and warning tracking?',
        initial: false,
        active: 'Yes',
        inactive: 'No',
        hint: 'Store grouped server diagnostics for agents',
      });

      // Generate random port offset (1-200) so multiple projects don't conflict
      const portOffset = crypto.randomInt(1, 201);

      // Derive all variables.
      // SECURITY: everything in this map is written into COMMITTED files
      // (.env.example, docker-compose.yml, ...) — never put a real secret here.
      // JWT_SECRET gets an instructional placeholder; the real secret is
      // generated below and written ONLY to the git-ignored .env.
      const variables = {
        PROJECT_NAME: projectName,
        PROJECT_NAME_SNAKE: toSnakeCase(projectName),
        PROJECT_DISPLAY_NAME: toTitleCase(projectName),
        DATABASE_NAME: `${toSnakeCase(projectName)}_db`,
        JWT_SECRET: JWT_SECRET_PLACEHOLDER,
        MYSQL_PORT: String(3306 + portOffset),
        PHPMYADMIN_PORT: String(8080 + portOffset),
        REDIS_PORT: String(6379 + portOffset),
        REDIS_COMMANDER_PORT: String(8081 + portOffset),
      };

      // Copy template
      const spinner = ora('Scaffolding project...').start();

      try {
        await stageScaffold(parent, projectName, async (stage) => {
          await copyTemplate(TEMPLATE_DIR, stage);

          // Replace template variables in specific files
          for (const filePath of FILES_TO_REPLACE) {
            const fullPath = path.join(stage, filePath);
            if (await fs.pathExists(fullPath)) {
              const content = await fs.readFile(fullPath, 'utf-8');
              const replaced = replaceVariables(content, variables);
              await fs.writeFile(fullPath, replaced, 'utf-8');
            }
          }

          // Generate .env from .env.example (so users don't have to copy manually).
          // The real JWT secret is injected HERE and only here — .env is
          // git-ignored, while .env.example is committed and must keep the
          // CHANGE_ME placeholder.
          const jwtSecret = crypto.randomBytes(48).toString('hex');
          for (const envExample of ['server/.env.example', 'client/.env.example']) {
            const examplePath = path.join(stage, envExample);
            const envPath = path.join(stage, envExample.replace('.env.example', '.env'));
            if (await fs.pathExists(examplePath)) {
              const content = await fs.readFile(examplePath, 'utf-8');
              await fs.writeFile(
                envPath,
                content.replaceAll(JWT_SECRET_PLACEHOLDER, jwtSecret),
                { encoding: 'utf-8', mode: 0o600, flag: 'wx' },
              );
            }
          }

          // Apply email verification module if selected. The template ships with
          // REQUIRE_USER_VERIFICATION off everywhere (no verify route without the
          // module); the patcher switches it on in env.ts and every env file.
          if (enableVerification) {
            const { applyEmailVerificationModule } = await import('../lib/patchers/email-verification.patcher.js');
            await applyEmailVerificationModule(stage);
          }
          if (enableMetrics) {
            const { applyMetricsModule } = await import('../lib/patchers/metrics.patcher.js');
            await applyMetricsModule(stage);
          }
          if (enableDiagnostics) {
            const { applyDiagnosticsModule } = await import('../lib/patchers/diagnostics.patcher.js');
            await applyDiagnosticsModule(stage);
          }
        });

        spinner.succeed('Project scaffolded successfully!');
      } catch (error) {
        spinner.fail('Failed to scaffold project');
        console.error(chalk.red(`\n  ${error.message}\n`));
        process.exit(1);
      }

      // Print next steps
      const dim = chalk.dim;
      const bold = chalk.bold;
      const cyan = chalk.cyan;
      const green = chalk.green;
      const line = dim('  ─────────────────────────────────────────');

      console.log();
      console.log(green.bold('  ✓ Created ') + cyan.bold(projectName) + dim(` at ${targetDir}`));
      console.log();
      console.log('  ┌─────────────────────────────────────────┐');
      console.log('  │' + bold('            Getting Started              ') + '│');
      console.log('  └─────────────────────────────────────────┘');
      console.log();
      console.log(bold('  SERVER') + dim('                    cd ') + cyan(`${projectName}/server`));
      console.log();
      console.log(cyan('    1 ') + 'Install & start infrastructure');
      // `npm ci`, not `npm install`: it installs the shipped lockfile as-is.
      // `npm install` on an older local npm rewrites the lockfile into a shape
      // the image's npm then rejects at deploy time.
      console.log(dim('      npm ci'));
      console.log(dim('      npm run docker:up'));
      console.log();
      console.log(cyan('    2 ') + 'Set up database');
      console.log(dim('      npm run prisma:generate'));
      // No `--name init`: the template ships prisma/migrations/0_init, so this
      // only applies it (creating the tables) unless the schema was changed.
      console.log(dim('      npm run prisma:migrate:dev'));
      console.log();
      console.log(cyan('    3 ') + 'Start the server');
      console.log(dim('      npm run dev'));
      console.log();
      console.log(bold('  CLIENT') + dim('  (new terminal)    cd ') + cyan(`${projectName}/client`));
      console.log();
      console.log(cyan('    4 ') + 'Start the client');
      console.log(dim('      npm ci'));
      console.log(dim('      npm run dev'));
      console.log();
      console.log(line);
      console.log();
      console.log(dim('  App           ') + cyan('http://localhost:3000'));
      console.log(dim('  API           ') + cyan('http://localhost:8000'));
      console.log(dim('  DB/Redis UIs  ') + 'optional — start with ' + cyan('npm run docker:tools'));
      console.log(dim('    phpMyAdmin  ') + cyan(`http://localhost:${variables.PHPMYADMIN_PORT}`));
      console.log(dim('    Redis CMD   ') + cyan(`http://localhost:${variables.REDIS_COMMANDER_PORT}`));
      console.log();
      console.log(line);
      console.log();
      if (enableVerification) {
        console.log(dim('  Email verification: ') + green('enabled'));
        console.log(dim('  Set RESEND_API_KEY in server/.env to send emails'));
        console.log();
      }
      if (enableMetrics) {
        console.log(dim('  Performance metrics: ') + green('enabled after migration'));
        console.log(dim('  See server/docs/performance.md for the admin API and collection settings'));
        console.log();
      }
      if (enableDiagnostics) {
        console.log(dim('  Error and warning diagnostics: ') + green('enabled after migration'));
        console.log(dim('  See server/docs/diagnostics.md for agent read commands'));
        console.log();
      }
      console.log(dim('  Tip: ') + 'npm run docker:down' + dim(' to stop infrastructure'));
      console.log();
      console.log(dim('  Happy coding! 🚀'));
      console.log();
    });

  program.parse();
}

main();
