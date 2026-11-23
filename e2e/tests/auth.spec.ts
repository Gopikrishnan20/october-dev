import { expect, test } from '@playwright/test';
import { PASSWORD, signUpUI, uniq } from './helpers';

test('sign up, sign out, reject a wrong password, sign back in', async ({ page }) => {
  const email = `${uniq('ada')}@example.test`;
  await signUpUI(page, 'Ada Lovelace', email);
  await expect(page.getByText(`Verify ${email}`, { exact: false })).toBeVisible();

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/sign-in/);

  // Protected pages bounce to sign-in and remember where you were going.
  await page.goto('/settings');
  await expect(page).toHaveURL(/\/sign-in\?next=%2Fsettings/);

  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('wrong-password-1');
  await page.getByRole('button', { name: 'Sign in' }).click();
  // (Next.js also renders an empty role=alert route announcer.)
  await expect(page.getByRole('alert').filter({ hasText: 'Incorrect' })).toHaveText('Incorrect email or password');

  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByLabel('Display name')).toHaveValue('Ada Lovelace');
});

test('security headers are present on pages', async ({ page }) => {
  const res = await page.goto('/sign-in');
  const h = res!.headers();
  expect(h['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(h['x-content-type-options']).toBe('nosniff');
  expect(h['x-frame-options']).toBe('DENY');
  expect(h['x-powered-by']).toBeUndefined();
});
