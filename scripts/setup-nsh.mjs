import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';

// Release asset digests for longbridge/nsh v0.11.1. Keep the CLI local to this checkout.
const digests = {
  'linux-arm64': 'e5e0d2682134d42f060d3e081e18db92f96632b795269995d5ddeb85867a2e23',
  'linux-x86_64': '2458511b198e31e2c561a5ca4ac34bc84d0f4bcf3359eff6980d3c23385087b5',
  'macos-arm64': 'd9256eac09a4ace10a65efadf1b0251a7bd8da655676c7fa828d42bcad7ecbbd',
  'macos-x86_64': 'e55aea7dc651340f83a15d0a3e35955ccd40bd8e31e25bb5a3bed71bae8aa607',
  'windows-arm64': 'b78a87133f4de4ce191f59957b5bffda5e6de70e1ff722b3b099801c599d24d2',
  'windows-x86_64': '1fd76c6694523373cdcc0e7fdc9c9c18d3e8d4e8bd88e7c925d0a51134435be6',
};
const os = { darwin: 'macos', win32: 'windows', linux: 'linux' }[process.platform];
const target = `${os}-${process.arch === 'x64' ? 'x86_64' : process.arch}`;
const dir = 'build/nsh-cli';
const cli = join(dir, 'nsh/bin', os === 'windows' ? 'nsh.exe' : 'nsh');
const setup = Effect.try({
  try: () => {
    if (!digests[target]) throw new Error(`Unsupported NSH host ${target}`);
    if (!existsSync(cli)) {
      mkdirSync(dir, { recursive: true });
      const asset = `nsh-${target}.${os === 'windows' ? 'zip' : 'tar.gz'}`;
      const archive = join(dir, asset);
      const url = `https://github.com/longbridge/nsh/releases/download/v0.11.1/${asset}`;
      execFileSync('curl', ['-fsSL', '--retry', '2', url, '-o', archive], { stdio: 'inherit' });
      const hash = createHash('sha256').update(readFileSync(archive)).digest('hex');
      if (hash !== digests[target]) throw new Error(`Corrupt NSH archive ${asset}`);
      const tar = os === 'windows' ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
      execFileSync(tar, ['-xf', archive, '-C', dir], { stdio: 'inherit' });
      unlinkSync(archive);
    }
    execFileSync(cli, ['component', 'add', 'web'], { stdio: 'inherit' });
  },
  catch: (cause) => new Error('Cannot prepare the project-local NSH CLI', { cause }),
});
Effect.runSync(setup);
