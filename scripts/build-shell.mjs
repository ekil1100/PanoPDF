import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Effect } from 'effect';

const local = 'build/nsh-cli/nsh/bin/nsh' + (process.platform === 'win32' ? '.exe' : '');
const cli = process.env.NSH_BIN || (existsSync(local) ? local : 'nsh');
const build = Effect.try({
  try: () => {
    const version = execFileSync(cli, ['--version'], { encoding: 'utf8' });
    if (!version.startsWith('nsh 0.11.1 ')) throw new Error(`Unexpected NSH version ${version}`);
    execFileSync(cli, ['package', '--target', 'web', 'shell', '-o', 'build/web'], {
      stdio: 'inherit',
    });
    const dir = 'build/web/PanoPDF';
    const html = readFileSync(`${dir}/index.html`, 'utf8');
    const manifest = html.match(
      /<script type="application\/json" id="nsh-app">(.*?)<\/script>/s,
    )?.[1];
    if (!manifest || !JSON.parse(manifest).linked)
      throw new Error('Expected a linked NSH Web bundle');
    writeFileSync(`${dir}/player.json`, manifest);
    writeFileSync(
      `${dir}/runtime.js`,
      `import * as runtime from ${JSON.stringify(JSON.parse(manifest).runtime)}; window.panoRuntime = runtime;`,
    );
  },
  catch: (cause) =>
    new Error('NSH Web build failed. Install Native Shell 0.11.1 and run nsh component add web.', {
      cause,
    }),
});
Effect.runSync(build);
