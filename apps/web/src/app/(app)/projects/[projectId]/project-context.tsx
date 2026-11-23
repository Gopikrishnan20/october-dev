'use client';

import { createContext, useContext } from 'react';
import type { ProjectDto } from '@october/shared';
import type { PresenceUser } from '@/lib/realtime';

export interface ProjectCtx {
  project: ProjectDto;
  online: PresenceUser[];
}

export const ProjectContext = createContext<ProjectCtx | null>(null);

export function useProject(): ProjectCtx {
  const v = useContext(ProjectContext);
  if (!v) throw new Error('useProject must be used inside the project layout');
  return v;
}
