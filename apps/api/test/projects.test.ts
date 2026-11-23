import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { makeApp, signUp, tokenFromMail, verify, type TestCtx } from './helpers';

let ctx: TestCtx;
beforeAll(async () => {
  ctx = await makeApp();
});
afterAll(async () => {
  await ctx.app.close();
  await ctx.prisma.$disconnect();
});

async function ownerWithProject(tag: string) {
  const owner = await signUp(ctx.app, tag);
  const orgId = (await owner.c.get('/orgs')).body.organizations[0].id as string;
  const res = await owner.c.post('/projects', { organizationId: orgId, name: 'ShopFlow', slug: 'shopflow', description: 'E-commerce app' });
  expect(res.status).toBe(201);
  return { owner, orgId, projectId: res.body.project.id as string };
}

async function invite(owner: Awaited<ReturnType<typeof signUp>>, projectId: string, email: string, role: string) {
  const res = await owner.c.post(`/projects/${projectId}/invitations`, { email, role });
  expect(res.status).toBe(201);
  return res.body.invitation.acceptUrl.split('token=')[1] as string;
}

describe('projects & RBAC', () => {
  it('creates a project with the creator as owner and seeds shared context', async () => {
    const { owner, projectId } = await ownerWithProject('pown');
    const p = await owner.c.get(`/projects/${projectId}`);
    expect(p.body.project.role).toBe('OWNER');
    expect((await owner.c.get('/projects')).body.projects.map((x: { id: string }) => x.id)).toContain(projectId);
    const ctxRow = await ctx.prisma.projectContext.findFirst({ where: { projectId, kind: 'DESCRIPTION' } });
    expect(ctxRow?.content).toBe('E-commerce app');
    // duplicate slug in same org
    const orgId = (await owner.c.get('/orgs')).body.organizations[0].id;
    expect((await owner.c.post('/projects', { organizationId: orgId, name: 'x', slug: 'shopflow' })).status).toBe(409);
  });

  it('hides projects from non-members (404, not 403) — tenant isolation', async () => {
    const { projectId, orgId } = await ownerWithProject('iso');
    const stranger = await signUp(ctx.app, 'stranger');
    expect((await stranger.c.get(`/projects/${projectId}`)).status).toBe(404);
    expect((await stranger.c.get(`/projects/${projectId}/members`)).status).toBe(404);
    expect((await stranger.c.patch(`/projects/${projectId}`, { name: 'pwned' })).status).toBe(404);
    expect((await stranger.c.post('/projects', { organizationId: orgId, name: 'x', slug: 'xx' })).status).toBe(404);
    expect((await stranger.c.get('/projects')).body.projects).toHaveLength(0);
  });

  it('invites, accepts and enforces roles end to end', async () => {
    const { owner, projectId } = await ownerWithProject('rbac');
    const dev = await signUp(ctx.app, 'dev');
    const token = await invite(owner, projectId, dev.email, 'VIEWER');

    // Must verify email before accepting.
    expect((await dev.c.post('/invitations/accept', { token })).status).toBe(403);
    await verify(ctx, dev.c, dev.email);
    const preview = await dev.c.get(`/invitations/preview?token=${token}`);
    expect(preview.body.projectName).toBe('ShopFlow');
    expect((await dev.c.post('/invitations/accept', { token })).status).toBe(200);
    expect((await dev.c.post('/invitations/accept', { token })).status).toBe(400);

    // Viewer: can read, cannot update or invite.
    expect((await dev.c.get(`/projects/${projectId}`)).body.project.role).toBe('VIEWER');
    expect((await dev.c.patch(`/projects/${projectId}`, { name: 'nope' })).status).toBe(403);
    expect((await dev.c.post(`/projects/${projectId}/invitations`, { email: 'z@z.test' })).status).toBe(403);

    // Owner promotes to ADMIN; admin can invite but not create owners or demote the owner.
    expect((await owner.c.patch(`/projects/${projectId}/members/${dev.user.id}`, { role: 'ADMIN' })).status).toBe(200);
    expect((await dev.c.patch(`/projects/${projectId}`, { name: 'ShopFlow 2' })).status).toBe(200);
    expect((await dev.c.post(`/projects/${projectId}/invitations`, { email: 'z@z.test', role: 'DEVELOPER' })).status).toBe(201);
    expect((await dev.c.patch(`/projects/${projectId}/members/${dev.user.id}`, { role: 'OWNER' })).status).toBe(403);
    expect((await dev.c.patch(`/projects/${projectId}/members/${owner.user.id}`, { role: 'VIEWER' })).status).toBe(403);
    expect((await dev.c.del(`/projects/${projectId}/members/${owner.user.id}`)).status).toBe(403);
    expect((await dev.c.del(`/projects/${projectId}`)).status).toBe(403);

    // Activity feed records the flow.
    const actions = (await owner.c.get(`/projects/${projectId}/activity`)).body.activity.map((a: { action: string }) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['project.created', 'member.invited', 'member.joined', 'member.role_changed']));

    // Member may leave on their own.
    expect((await dev.c.del(`/projects/${projectId}/members/${dev.user.id}`)).status).toBe(204);
    expect((await dev.c.get(`/projects/${projectId}`)).status).toBe(404);
  });

  it('keeps at least one owner', async () => {
    const { owner, projectId } = await ownerWithProject('lastowner');
    expect((await owner.c.patch(`/projects/${projectId}/members/${owner.user.id}`, { role: 'ADMIN' })).status).toBe(409);
    expect((await owner.c.del(`/projects/${projectId}/members/${owner.user.id}`)).status).toBe(409);
  });

  it('rejects invitations accepted by a different account', async () => {
    const { owner, projectId } = await ownerWithProject('wrongacct');
    const token = await invite(owner, projectId, 'someone-else@example.test', 'DEVELOPER');
    const other = await signUp(ctx.app, 'other');
    await verify(ctx, other.c, other.email);
    expect((await other.c.post('/invitations/accept', { token })).status).toBe(403);
  });

  it('revokes invitations and blocks sole-owner account deletion', async () => {
    const { owner, projectId } = await ownerWithProject('revoke');
    const guest = await signUp(ctx.app, 'guest');
    await verify(ctx, guest.c, guest.email);
    const token = await invite(owner, projectId, guest.email, 'DEVELOPER');
    const invId = (await owner.c.get(`/projects/${projectId}/invitations`)).body.invitations[0].id;
    expect((await owner.c.del(`/projects/${projectId}/invitations/${invId}`)).status).toBe(204);
    expect((await guest.c.post('/invitations/accept', { token })).status).toBe(400);

    // Re-invite and accept so the org has another member, then owner can't delete their account.
    const token2 = await invite(owner, projectId, guest.email, 'DEVELOPER');
    expect((await guest.c.post('/invitations/accept', { token: token2 })).status).toBe(200);
    expect((await owner.c.del('/me', { password: owner.password })).status).toBe(409);
  });

  it('only owners delete projects', async () => {
    const { owner, projectId } = await ownerWithProject('pdel');
    expect((await owner.c.del(`/projects/${projectId}`)).status).toBe(204);
    expect((await owner.c.get(`/projects/${projectId}`)).status).toBe(404);
  });
});

describe('realtime presence over WebSocket', () => {
  it('authorizes subscriptions and broadcasts presence', async () => {
    const { owner, projectId } = await ownerWithProject('ws');
    const stranger = await signUp(ctx.app, 'wsstranger');
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = ctx.app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const url = `ws://127.0.0.1:${port}/ws`;
    const open = (cookie: string, origin = 'http://localhost:3000') =>
      new Promise<{ ws: WebSocket; msgs: any[] }>((resolve, reject) => {
        const ws = new WebSocket(url, { headers: { cookie, origin } });
        const msgs: any[] = [];
        ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
        ws.on('open', () => resolve({ ws, msgs }));
        ws.on('error', reject);
      });
    const waitFor = async (msgs: any[], pred: (m: any) => boolean) => {
      for (let i = 0; i < 50; i++) {
        const m = msgs.find(pred);
        if (m) return m;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`timed out; got ${JSON.stringify(msgs)}`);
    };

    // No cookie → closed with 4401.
    const anon = new WebSocket(url, { headers: { origin: 'http://localhost:3000' } });
    const code = await new Promise<number>((r) => anon.on('close', (c) => r(c)));
    expect(code).toBe(4401);

    const a = await open(owner.c.cookie);
    a.ws.send(JSON.stringify({ type: 'subscribe', projectId }));
    const presence = await waitFor(a.msgs, (m) => m.type === 'presence');
    expect(presence.users.map((u: any) => u.userId)).toEqual([owner.user.id]);

    const s = await open(stranger.c.cookie);
    s.ws.send(JSON.stringify({ type: 'subscribe', projectId }));
    expect((await waitFor(s.msgs, (m) => m.type === 'error')).message).toBe('Project not found');

    // Project update is pushed to subscribers.
    await owner.c.patch(`/projects/${projectId}`, { description: 'Updated' });
    await waitFor(a.msgs, (m) => m.type === 'project.updated');
    expect(s.msgs.some((m) => m.type === 'project.updated')).toBe(false);

    a.ws.close();
    s.ws.close();
  });
});

describe('mail', () => {
  it('sends invitation emails with accept links', async () => {
    const { owner, projectId } = await ownerWithProject('mail');
    await invite(owner, projectId, 'mailme@example.test', 'DEVELOPER');
    expect(tokenFromMail(ctx.mailer, 'mailme@example.test')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
