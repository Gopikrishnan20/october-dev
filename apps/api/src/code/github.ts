import { createHmac, createSign, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../lib/errors';

export interface GitHubAppConfig {
  appId: string;
  privateKey: string;
  webhookSecret?: string;
  apiBase?: string;
}

const API = 'https://api.github.com';

/** Minimal GitHub App client: app JWT → installation token → REST calls. */
export class GitHubApp {
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();

  constructor(
    private readonly cfg: GitHubAppConfig,
    private readonly fetchImpl: typeof fetch,
  ) {}

  private get base() {
    return this.cfg.apiBase ?? API;
  }

  /** RS256 JWT identifying the app (valid 9 minutes, backdated for clock skew). */
  appJwt(now = Math.floor(Date.now() / 1000)): string {
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const head = enc({ alg: 'RS256', typ: 'JWT' });
    const body = enc({ iat: now - 60, exp: now + 540, iss: this.cfg.appId });
    const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(this.cfg.privateKey).toString('base64url');
    return `${head}.${body}.${sig}`;
  }

  async installationToken(installationId: string): Promise<string> {
    const cached = this.tokens.get(installationId);
    if (cached && cached.expiresAt - Date.now() > 5 * 60_000) return cached.token;
    const res = await this.request('POST', `/app/installations/${installationId}/access_tokens`, `Bearer ${this.appJwt()}`);
    const data = z.object({ token: z.string(), expires_at: z.string() }).parse(res);
    this.tokens.set(installationId, { token: data.token, expiresAt: Date.parse(data.expires_at) });
    return data.token;
  }

  /** Header for git over HTTPS; the token never appears in URLs or config files. */
  async gitAuthHeader(installationId: string): Promise<string> {
    const token = await this.installationToken(installationId);
    return `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  }

  async getRepo(installationId: string, owner: string, name: string) {
    const token = await this.installationToken(installationId);
    const res = await this.request('GET', `/repos/${owner}/${name}`, `token ${token}`);
    return z.object({ default_branch: z.string(), full_name: z.string(), private: z.boolean() }).parse(res);
  }

  async createPullRequest(installationId: string, owner: string, name: string, pr: { head: string; base: string; title: string; body: string }) {
    const token = await this.installationToken(installationId);
    const res = await this.request('POST', `/repos/${owner}/${name}/pulls`, `token ${token}`, pr);
    return z.object({ number: z.number(), html_url: z.string(), state: z.string() }).parse(res);
  }

  async mergePullRequest(installationId: string, owner: string, name: string, number: number, title: string) {
    const token = await this.installationToken(installationId);
    const res = await this.request('PUT', `/repos/${owner}/${name}/pulls/${number}/merge`, `token ${token}`, { merge_method: 'merge', commit_title: title });
    return z.object({ sha: z.string(), merged: z.boolean() }).parse(res);
  }

  private async request(method: string, path: string, auth: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}${path}`, {
        method,
        headers: {
          authorization: auth,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'october-dev',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new HttpError(502, 'GITHUB_UNREACHABLE', 'Could not reach GitHub');
    }
    const json = (await res.json().catch(() => ({}))) as { message?: string };
    if (!res.ok) {
      const msg = typeof json.message === 'string' ? json.message.slice(0, 300) : `HTTP ${res.status}`;
      const status = res.status === 404 || res.status === 403 ? 400 : 502;
      throw new HttpError(status, 'GITHUB_ERROR', `GitHub: ${msg}`);
    }
    return json;
  }
}

/** Verifies X-Hub-Signature-256 over the exact raw request body. */
export function verifyWebhookSignature(rawBody: Buffer, header: string | undefined, secret: string): boolean {
  if (!header?.startsWith('sha256=')) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`);
  const got = Buffer.from(header);
  return expected.length === got.length && timingSafeEqual(expected, got);
}
