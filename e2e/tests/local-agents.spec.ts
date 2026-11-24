import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createProjectUI, signUpUI, uniq } from './helpers';

const MCP_BIN = join(import.meta.dirname, '..', '..', 'apps', 'mcp', 'dist', 'index.js');

test('a local agent set up in the UI completes a task through the real stdio MCP server', async ({ page }) => {
  await signUpUI(page, 'Ada Lovelace', `${uniq('local')}@example.test`);
  const projectId = await createProjectUI(page, 'Subscriptions');

  // Add "My Claude" as a local Claude Code agent: no API key involved.
  await page.goto(`/projects/${projectId}/agents`);
  await page.getByRole('button', { name: 'Add your agent' }).first().click();
  await expect(page.getByRole('radio', { name: /My own Claude Code \/ Codex/ })).toHaveAttribute('aria-checked', 'true');
  await page.getByLabel('Name').fill('My Claude');
  await page.getByLabel('Model (label)').fill('Opus');
  await page.getByRole('button', { name: 'Create and get setup' }).click();

  // Setup is shown once: a `claude mcp add` command carrying the token (no embedded JSON, so it survives any shell).
  const setup = (await page.locator('pre').filter({ hasText: 'claude mcp add --transport stdio' }).textContent())!;
  const m = setup.match(/--env OCTOBER_URL=(\S+) --env OCTOBER_TOKEN=(\S+) october -- node (\S+)$/)!;
  const json = { env: { OCTOBER_URL: m[1]!, OCTOBER_TOKEN: m[2]! } };
  expect(json.env.OCTOBER_TOKEN).toMatch(/^oda_/);
  expect(m[3]).toMatch(/apps\/mcp\/dist\/index\.js$/);
  expect(setup).not.toContain("'");
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByText('Claude Code · not connected')).toBeVisible();

  // Assign it a task and press Run: it waits for its owner.
  await page.goto(`/projects/${projectId}/tasks`);
  await page.getByRole('button', { name: 'New task' }).click();
  await page.getByLabel('Title').fill('Write the release notes');
  await page.getByLabel('Assign to agent').selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Create task' }).click();
  await page.locator('div.rounded-md').filter({ has: page.getByRole('link', { name: 'Write the release notes' }) }).getByRole('button', { name: 'Run' }).click();
  await expect(page.getByRole('region', { name: 'Waiting' }).getByRole('link', { name: 'Write the release notes' })).toBeVisible();

  // Launch the built MCP server over stdio, exactly as Claude Code / Codex would.
  const transport = new StdioClientTransport({ command: 'node', args: [MCP_BIN], env: { ...process.env, ...json.env } as Record<string, string>, stderr: 'pipe' });
  const client = new Client({ name: 'e2e', version: '1.0.0' });
  await client.connect(transport);
  try {
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      ((await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> }).content.map((c) => c.text).join('\n');
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['list_my_tasks', 'start_task', 'publish_context', 'message_agent', 'check_messages', 'complete_task']));
    expect((await client.listPrompts()).prompts.map((p) => p.name)).toContain('next_task');

    const list = await call('list_my_tasks');
    const taskId = list.match(/- (\S+): Write the release notes/)![1]!;
    expect(await call('start_task', { task_id: taskId })).toContain('# Your task: Write the release notes');
    await call('report_progress', { task_id: taskId, message: 'Drafting notes' });
    expect(await call('complete_task', { task_id: taskId, summary: 'Release notes written' })).toContain('Done.');
  } finally {
    await client.close();
  }

  // The board updates live; the agent shows as connected.
  await expect(page.getByRole('region', { name: 'Done' }).getByRole('link', { name: 'Write the release notes' })).toBeVisible();
  await page.goto(`/projects/${projectId}/agents`);
  await expect(page.getByText('Claude Code · connected')).toBeVisible();
});
