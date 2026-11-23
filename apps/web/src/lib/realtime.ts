'use client';

import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { WS_URL } from './api';

export interface PresenceUser {
  userId: string;
  name: string;
  avatarUrl: string | null;
  agent: string | null;
}

type Status = 'connecting' | 'live' | 'offline';

/** Subscribes to a project's realtime channel; returns presence and connection status. */
export function useProjectChannel(projectId: string) {
  const qc = useQueryClient();
  const [online, setOnline] = useState<PresenceUser[]>([]);
  const [status, setStatus] = useState<Status>('connecting');

  useEffect(() => {
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let closed = false;

    const connect = () => {
      setStatus('connecting');
      ws = new WebSocket(WS_URL);
      ws.onopen = () => {
        attempts = 0;
        ws?.send(JSON.stringify({ type: 'subscribe', projectId }));
      };
      ws.onmessage = (ev) => {
        let msg: { type: string; projectId?: string; users?: PresenceUser[]; topics?: string[]; taskId?: string };
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg.type === 'subscribed') setStatus('live');
        if (msg.type === 'changed' && msg.topics) {
          for (const topic of msg.topics) {
            void qc.invalidateQueries({ queryKey: ['project', projectId, topic] });
            if (topic === 'usage') void qc.invalidateQueries({ queryKey: ['project', projectId, 'budget'] });
          }
          if (msg.taskId) void qc.invalidateQueries({ queryKey: ['project', projectId, 'task', msg.taskId] });
        }
        if (msg.type === 'presence' && msg.users) setOnline(msg.users);
        if (msg.type === 'members.changed') void qc.invalidateQueries({ queryKey: ['project', projectId, 'members'] });
        if (msg.type === 'project.updated') void qc.invalidateQueries({ queryKey: ['project', projectId] });
        if (msg.type === 'activity' || msg.type === 'members.changed' || msg.type === 'project.updated') {
          void qc.invalidateQueries({ queryKey: ['project', projectId, 'activity'] });
        }
      };
      ws.onclose = (ev) => {
        setStatus('offline');
        if (closed || ev.code === 4401) return;
        // Exponential backoff, capped at 15s.
        retry = setTimeout(connect, Math.min(15_000, 500 * 2 ** attempts++));
      };
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      ws?.close();
    };
  }, [projectId, qc]);

  return { online, status };
}
