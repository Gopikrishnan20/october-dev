import { execFileSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { E2E } from '../playwright.config';
import { addAgentUI, addFakeKeyUI, createProjectUI, signUpUI, uniq } from './helpers';

// Uses the development echo model (no real provider calls), enabled only for this local stack.

test('stream in the agent console and see usage attributed', async ({ page }) => {
  await signUpUI(page, 'Ada Lovelace', `${uniq('console')}@example.test`);
  const projectId = await createProjectUI(page, 'Console');
  await addFakeKeyUI(page, 'Echo key');

  await page.goto(`/projects/${projectId}/console`);
  await expect(page.getByLabel('Model', { exact: true })).toHaveValue('dev-echo');
  await page.getByLabel('Message').fill('hello from the browser');
  await page.getByLabel('Message').press('Enter');
  // Streams in word by word, then shows token usage.
  await expect(page.getByText('Echo: hello from the browser')).toBeVisible();
  await expect(page.getByText(/\d+ in · \d+ out/)).toBeVisible();

  await page.getByRole('link', { name: 'Usage' }).click();
  await expect(page.getByRole('heading', { name: 'By person' })).toBeVisible();
  // First table is "By person" (the recent-requests table lists her too).
  await expect(page.getByRole('table').first().getByRole('cell', { name: 'Ada Lovelace' })).toBeVisible();
});

test('agents complete dependent tasks in order, live on the board', async ({ page }) => {
  await signUpUI(page, 'Ada Lovelace', `${uniq('board')}@example.test`);
  const projectId = await createProjectUI(page, 'Board');
  await addFakeKeyUI(page, 'Echo key');
  await addAgentUI(page, projectId, 'Claude');

  await page.goto(`/projects/${projectId}/tasks`);
  for (const [title, dep] of [
    ['Build auth', null],
    ['Build login page', 'Build auth'],
  ] as const) {
    await page.getByRole('button', { name: 'New task' }).click();
    await page.getByLabel('Title').fill(title);
    await page.getByLabel('Assign to agent').selectOption({ index: 1 }); // 0 is "Unassigned"
    if (dep) await page.getByRole('button', { name: dep, exact: true }).click();
    await page.getByRole('button', { name: 'Create task' }).click();
    await expect(page.getByRole('link', { name: title })).toBeVisible();
  }

  // Run the dependent first: it waits, then starts automatically after its dependency.
  const card = (title: string) => page.locator('div.rounded-md').filter({ has: page.getByRole('link', { name: title }) });
  await card('Build login page').getByRole('button', { name: 'Run' }).click();
  await expect(page.getByRole('region', { name: 'Waiting' }).getByRole('link', { name: 'Build login page' })).toBeVisible();
  await card('Build auth').getByRole('button', { name: 'Run' }).click();
  const done = page.getByRole('region', { name: 'Done' });
  await expect(done.getByRole('link', { name: 'Build auth' })).toBeVisible();
  await expect(done.getByRole('link', { name: 'Build login page' })).toBeVisible();

  // The task page shows the structured conversation and timeline.
  await done.getByRole('link', { name: 'Build login page' }).click();
  await expect(page.getByText('Task assigned')).toBeVisible();
  await expect(page.getByText(/Dev echo completed "Build login page"/).first()).toBeVisible();
  await expect(page.getByText('called publish_context')).toBeVisible();
});

test('an agent change is reviewed, approved and merged into the repository', async ({ page }) => {
  await signUpUI(page, 'Ada Lovelace', `${uniq('code')}@example.test`);
  const projectId = await createProjectUI(page, 'Code');
  await addFakeKeyUI(page, 'Echo key');
  await addAgentUI(page, projectId, 'Claude');

  await page.goto(`/projects/${projectId}/code`);
  await page.getByLabel('Name').fill('shopflow');
  await page.getByLabel('Clone URL or path').fill(E2E.remote);
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByRole('heading', { name: /shopflow/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'README.md' })).toBeVisible();

  await page.goto(`/projects/${projectId}/tasks`);
  await page.getByRole('button', { name: 'New task' }).click();
  await page.getByLabel('Title').fill('Document checkout');
  await page.getByLabel('Assign to agent').selectOption({ index: 1 });
  await expect(page.getByLabel('Repository')).toHaveValue(/.+/);
  await page.getByRole('button', { name: 'Create task' }).click();
  await page.locator('div.rounded-md').filter({ has: page.getByRole('link', { name: 'Document checkout' }) }).getByRole('button', { name: 'Run' }).click();
  await expect(page.getByRole('region', { name: 'Needs approval' }).getByRole('link', { name: 'Document checkout' })).toBeVisible();

  await page.getByRole('link', { name: 'Code', exact: true }).click();
  await page.getByRole('link', { name: /Document checkout/ }).click();
  await expect(page.getByRole('tab', { name: /october-notes\/document-checkout\.md/ })).toBeVisible();
  // Monaco diff editor rendered the new file.
  await expect(page.locator('.monaco-diff-editor')).toBeVisible();

  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText('Approved', { exact: true })).toBeVisible();
  page.once('dialog', (d) => void d.accept());
  await page.getByRole('button', { name: 'Merge' }).click();
  await expect(page.getByText('Merged', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Revert' })).toBeVisible();

  // The merge really landed on the remote's main branch.
  const file = execFileSync('git', ['show', 'main:october-notes/document-checkout.md'], { cwd: E2E.remote, encoding: 'utf8' });
  expect(file).toContain('# Document checkout');
});
