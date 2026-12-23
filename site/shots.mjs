/**
 * The landing page's screenshots, taken from the app itself.
 *
 * The app's browser preview (src/dev/preview.ts) runs on made-up mail, so no
 * real inbox is ever in a picture. Each shot is taken in both themes and saved
 * as `<name>-light.webp` and `<name>-dark.webp`. If the interface changes so
 * much that a step can't be followed, this fails rather than save a wrong
 * picture.
 */
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

/** A Tuesday morning, so times in the pictures don't change on every run. */
const NOW = new Date('2026-12-22T10:24:00');

const catchUp = async (page) => {
  await page.locator('.mail-row', { hasText: 'Contract for the spring project' }).click();
  await page.locator('.example', { hasText: 'Catch me up' }).click();
  await page.getByText('Want me to draft answers').waitFor();
};

const SHOTS = [
  { name: 'app', size: [1440, 900], steps: catchUp },
  // The agent by itself, for phones, where the whole window would be too small to read.
  { name: 'agent', size: [1240, 760], steps: catchUp, crop: '.agent' },
  { name: 'important', size: [1640, 470], crop: '.mail-list-pane' },
  {
    name: 'approve',
    size: [1440, 860],
    steps: async (page) => {
      await page.locator('.example', { hasText: 'Create a smart folder' }).click();
      await page.locator('.apc-actions').waitFor();
    },
    crop: '.agent',
  },
  {
    name: 'folders',
    size: [1440, 1020],
    steps: async (page) => {
      await page.locator('.side-card-close').dispatchEvent('click');
      await page.locator('.side-card').waitFor({ state: 'detached' });
    },
    crop: '.sidebar',
  },
  {
    name: 'claude',
    size: [1440, 1300],
    steps: async (page) => {
      await page.keyboard.press('Control+,');
      await page.locator('.settings').waitFor();
      await page.getByText('Or use an API key').scrollIntoViewIfNeeded();
      await page.locator('.settings-main').evaluate((el) => el.scrollTo(0, el.scrollHeight));
    },
    crop: '.settings-main',
  },
];

async function take(browser, url, out, shot, theme) {
  const [width, height] = shot.size;
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, reducedMotion: 'reduce', locale: 'en-GB' });
  try {
    await context.addInitScript((t) => localStorage.setItem('glacier.appearance', t), theme);
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    await page.clock.setFixedTime(NOW);
    await page.goto(url);
    // The mail loads behind the splash screen, so it comes first.
    await page.locator('.mail-row').first().waitFor({ state: 'attached' });
    await page.locator('.splash').waitFor({ state: 'detached' });
    await shot.steps?.(page);
    // Nothing looks pointed at, and what was fading in has finished.
    await page.mouse.move(0, 0);
    await page.waitForTimeout(700);
    const png = await (shot.crop ? page.locator(shot.crop) : page).screenshot({ animations: 'disabled', caret: 'hide' });
    const webp = await page.evaluate(async (data) => {
      const img = new Image();
      img.src = `data:image/png;base64,${data}`;
      await img.decode();
      const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
      canvas.getContext('2d').drawImage(img, 0, 0);
      return { data: canvas.toDataURL('image/webp', 0.92).split(',')[1], width: img.width / 2, height: img.height / 2 };
    }, png.toString('base64'));
    await writeFile(path.join(out, `${shot.name}-${theme}.webp`), Buffer.from(webp.data, 'base64'));
    return [shot.name, { width: Math.round(webp.width), height: Math.round(webp.height) }];
  } finally {
    await context.close();
  }
}

/** Takes every shot in both themes, and returns each one's size on the page. */
export async function takeShots(browser, url, out) {
  const jobs = SHOTS.flatMap((shot) => ['light', 'dark'].map((theme) => [shot, theme]));
  const sizes = {};
  const worker = async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const [name, size] = await take(browser, url, out, ...job);
      sizes[name] = size;
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return sizes;
}
