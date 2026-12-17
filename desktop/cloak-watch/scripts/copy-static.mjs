import { copyFile, mkdir, writeFile } from 'node:fs/promises';

const ui = new URL('../dist/ui/', import.meta.url);
await mkdir(ui, { recursive: true });

for (const file of ['index.html', 'styles.css', 'renderer.js', 'preload.cjs']) {
  await copyFile(new URL(`../src/ui/${file}`, import.meta.url), new URL(file, ui));
}

await copyFile(new URL('../build/icon.png', import.meta.url), new URL('../dist/icon.png', import.meta.url));

const clientId = process.env.CLOAK_WATCH_EVE_CLIENT_ID?.trim();
if (clientId) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(clientId)) throw new Error('Invalid public EVE client ID');
  await writeFile(new URL('../dist/eve-client-id.txt', import.meta.url), clientId, 'utf8');
}
