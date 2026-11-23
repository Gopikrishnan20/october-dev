import { expect, test } from '@playwright/test';
import { createProjectUI, markVerified, signUpUI, uniq } from './helpers';

test('two people in separate browser sessions collaborate in real time', async ({ browser }) => {
  const adaCtx = await browser.newContext();
  const graceCtx = await browser.newContext();
  const ada = await adaCtx.newPage();
  const grace = await graceCtx.newPage();
  const graceEmail = `${uniq('grace')}@example.test`;

  // Ada creates the project and invites Grace as a developer.
  await signUpUI(ada, 'Ada Lovelace', `${uniq('ada')}@example.test`);
  const projectId = await createProjectUI(ada, 'ShopFlow', 'E-commerce app');
  await expect(ada.getByRole('status').filter({ hasText: 'Live' })).toBeVisible();
  await ada.getByPlaceholder('dev@company.com').fill(graceEmail);
  await ada.getByLabel('Role').selectOption('DEVELOPER');
  await ada.getByRole('button', { name: 'Invite' }).click();
  const acceptUrl = (await ada.locator('code').filter({ hasText: '/invite?token=' }).textContent())!;
  expect(acceptUrl).toContain('/invite?token=');

  // Grace signs up in her own session and accepts.
  await signUpUI(grace, 'Grace Hopper', graceEmail);
  await markVerified(graceEmail);
  await grace.goto(new URL(acceptUrl).pathname + new URL(acceptUrl).search);
  await expect(grace.getByRole('heading', { name: 'ShopFlow' })).toBeVisible();
  await grace.getByRole('button', { name: 'Accept invitation' }).click();
  await expect(grace).toHaveURL(new RegExp(`/projects/${projectId}$`));

  // Ada sees Grace join and come online without reloading.
  await expect(ada.getByLabel(/Online: .*Grace Hopper/)).toBeVisible();
  await expect(ada.getByText('2 online now')).toBeVisible();
  await expect(ada.getByText('joined as developer')).toBeVisible();

  // Ada edits the description; Grace's open page updates live.
  await ada.getByLabel('Description').fill('E-commerce app with auth, catalog, cart and checkout');
  await ada.getByRole('button', { name: 'Save changes' }).click();
  await expect(grace.getByText('E-commerce app with auth, catalog, cart and checkout')).toBeVisible();

  // Permissions are visible in the UI: developers can't invite or change settings.
  await expect(grace.getByRole('heading', { name: 'Invite teammates' })).toHaveCount(0);
  await expect(grace.getByRole('heading', { name: 'Project settings' })).toHaveCount(0);

  // Grace leaves; Ada's presence list updates.
  await graceCtx.close();
  await expect(ada.getByText('1 online now')).toBeVisible();
  await adaCtx.close();
});
