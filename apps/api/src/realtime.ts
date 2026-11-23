import type { WebSocket } from 'ws';

export interface PresenceUser {
  userId: string;
  name: string;
  avatarUrl: string | null;
  /** Filled in Phase 3 once agents are registered. */
  agent: string | null;
}

export type ServerEvent =
  | { type: 'presence'; projectId: string; users: PresenceUser[] }
  | { type: 'activity'; projectId: string; action: string; actorName: string | null; at: string }
  | { type: 'project.updated'; projectId: string }
  | { type: 'members.changed'; projectId: string }
  /** Collaboration engine changes; clients refetch the named topics. */
  | { type: 'changed'; projectId: string; topics: Array<'tasks' | 'agents' | 'context' | 'messages' | 'usage' | 'code'>; taskId?: string }
  | { type: 'error'; message: string }
  | { type: 'subscribed'; projectId: string };

interface Conn {
  user: PresenceUser;
  projects: Set<string>;
}

/**
 * In-process pub/sub for one API instance. Multi-instance fan-out goes through
 * Redis pub/sub (Phase 3) — `publish` is the only method that needs to change.
 */
export class RealtimeHub {
  private readonly conns = new Map<WebSocket, Conn>();

  add(socket: WebSocket, user: PresenceUser) {
    this.conns.set(socket, { user, projects: new Set() });
  }

  remove(socket: WebSocket) {
    const c = this.conns.get(socket);
    this.conns.delete(socket);
    if (c) for (const p of c.projects) this.broadcastPresence(p);
  }

  subscribe(socket: WebSocket, projectId: string) {
    const c = this.conns.get(socket);
    if (!c) return;
    c.projects.add(projectId);
    this.send(socket, { type: 'subscribed', projectId });
    this.broadcastPresence(projectId);
  }

  unsubscribe(socket: WebSocket, projectId: string) {
    const c = this.conns.get(socket);
    if (c?.projects.delete(projectId)) this.broadcastPresence(projectId);
  }

  /** Drop a user's subscription everywhere (e.g. removed from project). */
  revoke(userId: string, projectId: string) {
    for (const [s, c] of this.conns) {
      if (c.user.userId === userId && c.projects.delete(projectId)) {
        this.send(s, { type: 'error', message: 'Access to project revoked' });
      }
    }
    this.broadcastPresence(projectId);
  }

  presence(projectId: string): PresenceUser[] {
    const byUser = new Map<string, PresenceUser>();
    for (const c of this.conns.values()) if (c.projects.has(projectId)) byUser.set(c.user.userId, c.user);
    return [...byUser.values()];
  }

  publish(projectId: string, event: ServerEvent) {
    for (const [s, c] of this.conns) if (c.projects.has(projectId)) this.send(s, event);
  }

  private broadcastPresence(projectId: string) {
    this.publish(projectId, { type: 'presence', projectId, users: this.presence(projectId) });
  }

  private send(socket: WebSocket, event: ServerEvent) {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event));
  }
}
