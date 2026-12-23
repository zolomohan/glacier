/**
 * Builds the landing page into site/dist.
 *
 *   node build.mjs             everything, screenshots included
 *   node build.mjs --keep      keep the screenshots from the last build
 *
 * Colours, type and fonts are copied from the app, so the page follows the
 * app's design without a second copy of it to look after.
 */
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { takeShots } from './shots.mjs';

const site = path.dirname(fileURLToPath(import.meta.url));
const app = path.dirname(site);
const dist = path.join(site, 'dist');
const shots = path.join(dist, 'shots');
const sizesFile = path.join(shots, 'sizes.json');
const keep = process.argv.includes('--keep') && existsSync(sizesFile);

if (!keep) await rm(dist, { recursive: true, force: true });
await mkdir(shots, { recursive: true });

const browser = await chromium.launch();
try {
  if (!keep) {
    // The app's own Vite, serving its browser preview.
    const { createServer } = await import(pathToFileURL(createRequire(path.join(app, 'package.json')).resolve('vite')).href);
    const server = await createServer({ root: app, server: { port: 5199, strictPort: false }, logLevel: 'warn' });
    await server.listen();
    try {
      const sizes = await takeShots(browser, server.resolvedUrls.local[0], shots);
      await writeFile(sizesFile, JSON.stringify(sizes));
    } finally {
      await server.close();
    }
  }
  const sizes = JSON.parse(await readFile(sizesFile, 'utf8'));

  // ---- styles and fonts, from the app
  await mkdir(path.join(dist, 'fonts'), { recursive: true });
  for (const f of await readdir(path.join(app, 'public/fonts'))) {
    if (/^(inter|michroma)/i.test(f)) await cp(path.join(app, 'public/fonts', f), path.join(dist, 'fonts', f));
  }
  await cp(path.join(site, 'fonts'), path.join(dist, 'fonts'), { recursive: true });
  const tokens = (await readFile(path.join(app, 'src/styles/tokens.css'), 'utf8')).replaceAll("url('/fonts/", "url('fonts/");
  await writeFile(path.join(dist, 'style.css'), `${tokens}\n${await readFile(path.join(site, 'style.css'), 'utf8')}`);

  // ---- the page
  const mark = await readFile(path.join(app, 'src/components/Mark.tsx'), 'utf8');
  const bird = [...new Set(mark.match(/<path d="M[^"]+Z" \/>/g))].join('');
  if (!bird) throw new Error('The bird wasn’t found in src/components/Mark.tsx.');

  /** The icon's bird, in its layers. */
  const layer = async (name) => {
    const svg = await readFile(path.join(app, `src-tauri/icons/pgeon.icon/Assets/${name}.svg`), 'utf8');
    return svg.match(/<path[^>]+>/g).join('').replaceAll('<path', `<path class="${name}"`);
  };
  const icon = (await layer('wings')) + (await layer('body'));

  /** `<shot name="app" phone="agent" alt="…">` is a picture for each theme. */
  const picture = (tag) => {
    const { name, phone, alt, eager } = Object.fromEntries([...tag.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    if (!sizes[name] || (phone && !sizes[phone])) throw new Error(`There is no screenshot called ${name} or ${phone}.`);
    const size = (n) => `width="${sizes[n].width}" height="${sizes[n].height}"`;
    return ['light', 'dark']
      .map((t) => {
        const small = phone ? `<source media="(max-width: 700px)" srcset="shots/${phone}-${t}.webp" ${size(phone)}>` : '';
        return `<picture class="in-${t}">${small}<img src="shots/${name}-${t}.webp" ${size(name)} alt="${alt}" loading="${eager ? 'eager' : 'lazy'}" decoding="async"></picture>`;
      })
      .join('');
  };
  const html = (await readFile(path.join(site, 'index.html'), 'utf8')).replaceAll('<!-- bird -->', bird).replace('<!-- icon -->', icon).replace(/<shot [^>]+>/g, picture);
  await writeFile(path.join(dist, 'index.html'), html);
  await writeFile(
    path.join(dist, 'icon.svg'),
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="65 55 425 425"><style>path{fill:#111}@media(prefers-color-scheme:dark){path{fill:#fff}}</style>${bird}</svg>`,
  );

  // ---- the picture shown when the page is linked to
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.goto(pathToFileURL(path.join(dist, 'index.html')).href);
  await page.addStyleTag({ content: '.hero-text p, .actions, .window, .theme { visibility: hidden }' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(dist, 'share.png') });
} finally {
  await browser.close();
}
console.log(`Built ${path.relative(process.cwd(), dist) || dist}`);
