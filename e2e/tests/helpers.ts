import { randomBytes } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { expect, type Page } from '@playwright/test';
import { E2E } from '../playwright.config';

export const db = new PrismaClient({ datasourceUrl: E2E.databaseUrl });

export const PASSWORD = 'e2e-password-123';
export const uniq = (tag: string) => `${tag}-${randomBytes(3).toString('hex')}`;

export async function signUpUI(page: Page, name: string, email: string) {
  await page.goto('/sign-up');
  await page.getByLabel('Name').fill(name);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole('heading', { name: `Hi, ${name.split(' ')[0]}` })).toBeVisible();
}

/**
 * Email delivery is out of scope for the browser suite (the dev mailer logs links);
 * the harness marks the address verified directly in the e2e database.
 */
export async function markVerified(email: string) {
  await db.user.update({ where: { email }, data: { emailVerifiedAt: new Date() } });
}

export async function createProjectUI(page: Page, name: string, description = '') {
  await page.goto('/dashboard');
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByLabel('Name').fill(name);
  if (description) await page.getByLabel('Description').fill(description);
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page).toHaveURL(/\/projects\/[a-z0-9]+$/);
  await expect(page.getByRole('heading', { name })).toBeVisible();
  return page.url().split('/projects/')[1]!;
}

export async function addFakeKeyUI(page: Page, label: string) {
  await page.goto('/providers');
  await page.getByLabel('Label').fill(label);
  await page.getByLabel('API key').fill(`fake-${randomBytes(6).toString('hex')}`);
  await page.getByRole('button', { name: 'Save key' }).click();
  await expect(page.getByText('Key saved.')).toBeVisible();
}

export async function addAgentUI(page: Page, projectId: string, name: string) {
  await page.goto(`/projects/${projectId}/agents`);
  await page.getByRole('button', { name: 'Add your agent' }).first().click();
  await page.getByRole('radio', { name: 'API key' }).click();
  await page.getByLabel('Name').fill(name);
  // Model list comes from the provider; the dev echo model loads asynchronously.
  await expect(page.getByLabel('Model', { exact: true })).toHaveValue('dev-echo');
  await page.getByRole('button', { name: 'Add agent' }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
}
