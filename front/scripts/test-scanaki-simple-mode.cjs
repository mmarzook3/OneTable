// Run with Playwright, Chrome and a temporary acceptance account only.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');

(async () => {
  const { BASE_URL, LOGIN_EMAIL, LOGIN_PASSWORD, CHROME_PATH, ROLE } = process.env;
  assert(/^scanaki-qr-tracking-[a-f0-9]+@scanaki\.uk$/.test(LOGIN_EMAIL));
  assert(['owner', 'kitchen'].includes(ROLE));
  const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
  try {
    const page = await browser.newPage({ baseURL: BASE_URL, viewport: { width: 1440, height: 950 } });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.name));
    await page.goto('/login');
    await page.locator('input[type=email]').fill(LOGIN_EMAIL);
    await page.locator('input[type=password]').fill(LOGIN_PASSWORD);
    await page.locator('button[type=submit]').click();
    await page.waitForURL(url => !url.pathname.startsWith('/login'));
    const me = await (await page.request.get('/api/users/me')).json();
    assert.equal(me.role, ROLE);
    assert.equal(me.email, LOGIN_EMAIL);
    await page.goto('/dashboard');
    const toggle = page.getByTestId('staff-mode');
    const nav = page.locator('#staff-sidebar-nav');
    async function simple() {
      await toggle.waitFor();
      assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
      assert.ok(await nav.locator('a').count() <= 6);
      await nav.locator('a[href="/staff/orders"]').waitFor();
      assert.equal(await page.locator('a:is([href="/inventory"],[href="/talk"],[href="/reservations"],[href="/my-shift"])').count(), 0);
      assert.equal(await nav.locator('a[href="/settings"]').count(), ROLE === 'owner' ? 1 : 0);
      if (ROLE === 'owner') await page.locator('.action-card[href="/reports"]').waitFor();
      if (ROLE === 'kitchen') await nav.locator('a[href="/kitchen"]').waitFor();
      if (process.env.DISABLED_TABLES) assert.equal(await page.locator('a[href="/tables"]').count(), 0);
    }
    await simple();
    await toggle.click();
    await nav.locator('a[href="/talk"]').waitFor();
    await page.reload();
    await nav.locator('a[href="/talk"]').waitFor();
    await toggle.click();
    await simple();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await page.locator('.menu-toggle').first().click();
    await simple();
    await toggle.click();
    await nav.locator('a[href="/talk"]').waitFor();
    assert.deepEqual(errors, []);
    console.log('PASS', ROLE, 'default, permissions, toggle, persistence, mobile');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error.name, error.message.split('\n')[0]); process.exitCode = 1; });
