import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/** One registry per process (API and worker each expose their own). */
export const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: 'october_' });

export const httpDuration = new Histogram({
  name: 'october_http_request_duration_seconds',
  help: 'HTTP request duration by route template and status',
  labelNames: ['method', 'route', 'status'] as const,
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});

export const agentTasks = new Counter({
  name: 'october_agent_task_runs_total',
  help: 'Agent task runs by outcome',
  labelNames: ['outcome'] as const,
  registers: [registry],
});

export const modelTokens = new Counter({
  name: 'october_model_tokens_total',
  help: 'Model tokens by provider and direction',
  labelNames: ['provider', 'direction'] as const,
  registers: [registry],
});

export const modelCalls = new Counter({
  name: 'october_model_calls_total',
  help: 'Model calls by provider and whether usage was provider-reported',
  labelNames: ['provider', 'reported'] as const,
  registers: [registry],
});

export const sandboxJobs = new Counter({
  name: 'october_sandbox_jobs_total',
  help: 'Sandboxed execution jobs by final status',
  labelNames: ['status'] as const,
  registers: [registry],
});

export const serverErrors = new Counter({
  name: 'october_unhandled_errors_total',
  help: 'Unhandled errors (HTTP 500s, rejected promises, job crashes)',
  labelNames: ['source'] as const,
  registers: [registry],
});
