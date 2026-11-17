import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = fileURLToPath(new URL('../bin/create-tigra.js', import.meta.url));

/** Answer only when each prompt is ready so the prompt library has time to
 * switch its stdin listener before the next answer. */
export function runScaffold(cwd, args, answers = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, stdio: 'pipe', windowsHide: true });
    let output = '';
    let answered = 0;
    child.stdin.on('error', () => {}); // A rejected target can close stdin before an answer.
    // Windows disk scans can delay a staged copy during concurrent build checks.
    const timer = setTimeout(() => child.kill(), 120_000);
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const next = answers[answered];
      if (next && output.includes(next[0])) {
        answered++;
        child.stdin.write(next[1] ? '1\n' : '\n');
        if (answered === answers.length) child.stdin.end();
      }
      // Let an older CLI finish too, so the missing prompt is an assertion,
      // rather than a subprocess timeout caused by its open stdin.
      if (output.includes('Scaffolding project')) child.stdin.end();
    });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output, answered });
    });
  });
}

export function createFixture(cwd, name, email, metrics, diagnostics = false) {
  return runScaffold(cwd, [name], [
    ['Enable email verification for new users?', email],
    ['Enable performance metrics?', metrics],
    ['Enable error and warning tracking?', diagnostics],
  ]);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [name, email, metrics, diagnostics] = process.argv.slice(2);
  const result = await createFixture(process.cwd(), name, email === 'yes', metrics === 'yes', diagnostics === 'yes');
  process.stdout.write(result.output);
  process.exitCode = result.code === 0 && result.answered === 3 ? 0 : 1;
}
