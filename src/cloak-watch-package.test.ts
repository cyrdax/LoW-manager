import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { matchesGlob } from 'node:path';
import test from 'node:test';
import { load } from 'js-yaml';

async function readJson(path: URL): Promise<Record<string, any>> {
  return JSON.parse(await readFile(path, 'utf8')) as Record<string, any>;
}

test('cloak watch remains isolated from the Railway package', async () => {
  const root = await readJson(new URL('../package.json', import.meta.url));
  const desktop = await readJson(
    new URL('../desktop/cloak-watch/package.json', import.meta.url),
  );

  assert.equal(root.workspaces, undefined);
  assert.equal(root.dependencies?.electron, undefined);
  assert.equal(root.devDependencies?.electron, undefined);
  assert.equal(desktop.main, 'dist/main/index.js');
  assert.equal(desktop.dependencies.chokidar, '5.0.0');
  assert.equal(desktop.devDependencies.electron, '44.4.5');
  assert.equal(desktop.devDependencies['electron-builder'], '26.15.3');
  assert.deepEqual(desktop.repository, {
    type: 'git',
    url: 'https://github.com/cyrdax/LoW-manager.git',
    directory: 'desktop/cloak-watch',
  });
  assert.equal(desktop.scripts['publish:mac'], undefined);
  assert.equal(desktop.scripts['publish:win'], undefined);
  assert.equal(desktop.build.publish, undefined);
});

test('main pushes only build installers for desktop or packaging changes', async () => {
  const source = await readFile(new URL('../.github/workflows/cloak-watch.yml', import.meta.url), 'utf8');
  const workflow = load(source) as Record<string, any>;
  const paths: string[] | undefined = workflow.on.push.paths;
  const triggersBuild = (path: string) => !paths || paths.some(pattern => matchesGlob(path, pattern));

  assert.equal(triggersBuild('web/src/App.tsx'), false);
  assert.equal(triggersBuild('src/server.ts'), false);
  assert.equal(triggersBuild('desktop/cloak-watch/src/main/index.ts'), true);
  assert.equal(triggersBuild('desktop/cloak-watch/package-lock.json'), true);
  assert.equal(triggersBuild('.github/workflows/cloak-watch.yml'), true);
  assert.equal(triggersBuild('src/cloak-watch-package.test.ts'), true);
});

test('cloak watch release workflow verifies and packages both desktop platforms natively', async () => {
  const source = await readFile(
    new URL('../.github/workflows/cloak-watch.yml', import.meta.url),
    'utf8',
  );
  const workflow = load(source) as Record<string, any>;

  assert.deepEqual(workflow.on.push.tags, ['cloak-watch-v*']);
  assert.equal(workflow.permissions.contents, 'read');
  assert.deepEqual(
    workflow.jobs.package.strategy.matrix.include.map(
      ({ os, package_script }: { os: string; package_script: string }) => ({
        os,
        package_script,
      }),
    ),
    [
      { os: 'macos-latest', package_script: 'package:mac' },
      { os: 'windows-latest', package_script: 'package:win' },
    ],
  );
  assert.equal(workflow.jobs.package['runs-on'], '${{ matrix.os }}');

  const commands = workflow.jobs.package.steps
    .map(({ run }: { run?: string }) => run)
    .filter(Boolean);
  assert.ok(commands.includes('npm ci'));
  assert.ok(commands.includes('npm test'));
  assert.ok(commands.includes('npm run typecheck'));
  assert.ok(commands.includes('npm run ${{ matrix.package_script }}'));
  assert.equal(commands.filter((command: string) => command === 'npm run ${{ matrix.package_script }}').length, 1);

  const release = workflow.jobs.release;
  assert.equal(release.needs, 'package');
  assert.equal(release.if, "startsWith(github.ref, 'refs/tags/cloak-watch-v')");
  assert.equal(release.permissions.contents, 'write');
  const releaseCommands = release.steps
    .map(({ run }: { run?: string }) => run)
    .filter(Boolean)
    .join('\n');
  assert.match(releaseCommands, /cloak-watch-v\$\{VERSION\}/);
  assert.match(releaseCommands, /gh release view/);
  assert.match(releaseCommands, /gh release create/);
  assert.equal((releaseCommands.match(/gh release create/g) ?? []).length, 1);
  assert.match(releaseCommands, /isDraft/);
  assert.match(releaseCommands, /gh release upload/);
  assert.match(releaseCommands, /--clobber/);
});
