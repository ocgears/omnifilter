// Live GPU-stepped animations: Water ripple and Reaction-diffusion, touch
// interaction, freezing a frame into the result card & gallery (nonReproducible),
// and recording an animated GIF.
const { test, expect } = require('@playwright/test');
const { setUp, choosePhoto, photos, hasGpu, expectAccessible } = require('./helpers');

setUp();

const card = (page) => page.locator('of-result-card');

async function dragCanvas(page, canvas) {
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  const cx = box.x + box.width * 0.5;
  const cy = box.y + box.height * 0.5;
  await page.mouse.move(cx - box.width * 0.15, cy);
  await page.mouse.down();
  await page.mouse.move(cx + box.width * 0.15, cy + box.height * 0.1, { steps: 6 });
  await page.mouse.up();
}

test('water ripple responds to touch and freezes into a non-reproducible kept photo', async ({ page }) => {
  await page.goto('/');
  await choosePhoto(page, 240, 160);

  if (!(await hasGpu(page))) {
    await expect(page.locator('.animate-mode')).toHaveCount(0);
    return;
  }

  await page.locator('.animate-mode').getByRole('button', { name: 'Water ripple' }).click();
  const canvas = page.locator('of-animation-view canvas.result');
  await expect(canvas).toBeVisible();
  await expect(page.locator('of-animation-view .status')).not.toContainText('Starting');

  const before = await canvas.screenshot();
  await dragCanvas(page, canvas);
  await expect.poll(async () => !(await canvas.screenshot()).equals(before), { timeout: 10000 }).toBe(true);
  await expectAccessible(page, 'in Water ripple animate mode');

  await page.locator('of-animation-view').getByRole('button', { name: 'Keep this frame' }).click();
  await expect(card(page)).toBeVisible();
  await expect(card(page).locator('.summary')).toContainText('frozen frame');
  await expect(card(page).getByRole('link', { name: 'Save' }))
    .toHaveAttribute('download', /^omnifilter-water-ripple-.+\.png$/);

  await card(page).getByRole('button', { name: /^Keep in / }).click();
  await expect(card(page)).toHaveCount(0);
  await expect(photos(page)).toHaveCount(1);
  await expect(photos(page).first().locator('.label')).toHaveText('Water ripple');
  await expect(photos(page).first().getByRole('button', { name: 'Use settings' })).toHaveCount(0);
});

test('an animation is stirred with the keyboard alone', async ({ page }) => {
  await page.goto('/');
  await choosePhoto(page, 240, 160);
  test.skip(!(await hasGpu(page)), 'this browser has no WebGPU or WebGL2');
  const mode = page.locator('.animate-mode').getByRole('button', { name: 'Reaction-diffusion' });
  await mode.focus();
  await page.keyboard.press('Enter');
  const view = page.locator('of-animation-view');
  const canvas = view.locator('canvas.result');
  await expect(canvas).toBeVisible();
  const pause = view.getByRole('button', { name: 'Pause' });
  if (await pause.isVisible()) await pause.press('Enter');
  await canvas.focus();
  await page.keyboard.press('ArrowRight');
  await expect(view.locator('.pointer')).toBeVisible();
  const before = await canvas.screenshot();
  // There and back, so the pointer drawn over the picture ends where it was.
  await page.keyboard.down('Space');
  for (const key of ['ArrowRight', 'ArrowRight', 'ArrowLeft', 'ArrowLeft']) await page.keyboard.press(key);
  await page.keyboard.up('Space');
  await expect(canvas).toBeFocused();
  await expect.poll(async () => !(await canvas.screenshot()).equals(before), { timeout: 10000 }).toBe(true);
  await expectAccessible(page, 'while stirring with the keyboard');
  await page.keyboard.press('Tab');
  await expect(view.getByRole('button', { name: 'Play' })).toBeFocused();
});

test('reaction-diffusion responds to touch and exports a valid animated GIF', async ({ page }) => {
  await page.goto('/');
  await choosePhoto(page, 240, 160);
  test.skip(!(await hasGpu(page)), 'this browser has no WebGPU or WebGL2');

  await page.locator('.animate-mode').getByRole('button', { name: 'Reaction-diffusion' }).click();
  const canvas = page.locator('of-animation-view canvas.result');
  await expect(canvas).toBeVisible();
  await expect(page.locator('of-animation-view .status')).not.toContainText('Starting');

  // Pause first so the pixel change proves the drag itself seeded the grid,
  // and starting Record GIF auto-resumes stepping.
  const pauseBtn = page.locator('of-animation-view').getByRole('button', { name: 'Pause' });
  if (await pauseBtn.isVisible()) await pauseBtn.click();
  const before = await canvas.screenshot();
  await dragCanvas(page, canvas);
  await expect.poll(async () => !(await canvas.screenshot()).equals(before), { timeout: 10000 }).toBe(true);

  await page.locator('of-animation-view').getByRole('button', { name: 'Record GIF' }).click();
  await expect(page.locator('of-animation-view').getByRole('button', { name: 'Stop GIF' })).toBeVisible();
  await expect(page.locator('of-animation-view .status')).toContainText('Recording GIF');
  await dragCanvas(page, canvas);
  await page.waitForTimeout(350);

  await page.locator('of-animation-view').getByRole('button', { name: 'Stop GIF' }).click();
  await expect(card(page)).toBeVisible({ timeout: 30000 });
  await expect(card(page).locator('.summary')).toContainText('animated GIF');
  await expect(card(page).locator('.keep-note')).toContainText('Animated GIFs are saved directly to your device.');
  await expect(card(page).getByRole('button', { name: /^Keep in / })).toHaveCount(0);
  await expect(card(page).getByRole('link', { name: 'Save' }))
    .toHaveAttribute('download', /^omnifilter-reaction-diffusion-.+\.gif$/);

  const gifCheck = await card(page).locator('img').evaluate(async (img) => {
    const bytes = new Uint8Array(await (await fetch(img.src)).arrayBuffer());
    const header = String.fromCharCode(...bytes.slice(0, 6));
    return { header: header, trailer: bytes[bytes.length - 1], length: bytes.length };
  });
  expect(gifCheck.header).toBe('GIF89a');
  expect(gifCheck.trailer).toBe(0x3b);
  expect(gifCheck.length).toBeGreaterThan(32);
  await expectAccessible(page, 'with GIF result card');
});
