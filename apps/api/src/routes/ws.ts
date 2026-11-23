import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getProjectAccess } from '../auth/access';

const ClientMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('subscribe'), projectId: z.string().min(1).max(64) }),
  z.object({ type: z.literal('unsubscribe'), projectId: z.string().min(1).max(64) }),
  z.object({ type: z.literal('ping') }),
]);

const HEARTBEAT_MS = 30_000;

export async function wsRoutes(app: FastifyInstance) {
  const { prisma, hub, env } = app.deps;

  app.get('/ws', { websocket: true }, (socket, req) => {
    // Cookie auth is resolved by the onRequest hook during the HTTP upgrade.
    const origin = req.headers.origin;
    if (!req.auth || (origin && origin !== env.WEB_ORIGIN)) {
      socket.close(4401, 'Unauthorized');
      return;
    }
    const { user } = req.auth;
    hub.add(socket, { userId: user.id, name: user.name, avatarUrl: user.avatarUrl, agent: null });

    let alive = true;
    socket.on('pong', () => (alive = true));
    const beat = setInterval(() => {
      if (!alive) return socket.terminate();
      alive = false;
      socket.ping();
    }, HEARTBEAT_MS);

    socket.on('message', async (raw) => {
      let msg: z.infer<typeof ClientMessage>;
      try {
        msg = ClientMessage.parse(JSON.parse(raw.toString()));
      } catch {
        socket.send(JSON.stringify({ type: 'error', message: 'Invalid message' }));
        return;
      }
      if (msg.type === 'ping') return socket.send(JSON.stringify({ type: 'pong' }));
      if (msg.type === 'unsubscribe') return hub.unsubscribe(socket, msg.projectId);
      // Authorize every subscription against current membership.
      const access = await getProjectAccess(prisma, user.id, msg.projectId);
      if (!access) {
        socket.send(JSON.stringify({ type: 'error', message: 'Project not found' }));
        return;
      }
      hub.subscribe(socket, msg.projectId);
    });

    socket.on('close', () => {
      clearInterval(beat);
      hub.remove(socket);
    });
  });
}
