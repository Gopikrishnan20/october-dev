import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { CreateCredentialInput, findPrice, type ModelInfoDto } from '@october/shared';
import { normalizeError } from '@october/providers';
import { requireUser } from '../auth/session';
import { HttpError, badRequest, parse } from '../lib/errors';
import { maskSecret } from '../lib/crypto';
import { audit } from '../lib/audit';
import { assertEncryptionConfigured, loadOwnCredential, openApiKey, sealApiKey, toCredentialDto } from '../ai/credentials';

const Params = z.object({ credentialId: z.string().min(1) });
const MODEL_CACHE_MS = 10 * 60_000;

function providerUnreachable(e: unknown): HttpError {
  const err = normalizeError(e);
  return new HttpError(502, 'PROVIDER_UNAVAILABLE', `Could not reach the provider: ${err.message}`);
}

export async function credentialRoutes(app: FastifyInstance) {
  const { prisma, env, providers } = app.deps;
  const modelCache = new Map<string, { at: number; models: ModelInfoDto[] }>();
  // Per user, not per IP: teammates behind one office NAT shouldn't throttle each other.
  const strict = { rateLimit: { max: 20, timeWindow: '1 minute', keyGenerator: (req: FastifyRequest) => req.auth?.user.id ?? req.ip } };

  app.get('/me/credentials', async (req) => {
    const { user } = requireUser(req);
    const rows = await prisma.agentCredential.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'asc' } });
    return { credentials: rows.map(toCredentialDto), encryptionConfigured: !!env.CREDENTIAL_ENCRYPTION_KEY };
  });

  app.post('/me/credentials', { config: strict }, async (req, reply) => {
    const { user } = requireUser(req);
    assertEncryptionConfigured(env);
    const input = parse(CreateCredentialInput, req.body);
    let validatedAt: Date | null = null;
    if (input.validate) {
      let ok: boolean;
      try {
        ok = await providers(input.provider, input.apiKey).validateCredentials();
      } catch (e) {
        throw providerUnreachable(e);
      }
      if (!ok) throw badRequest('The provider rejected this API key');
      validatedAt = new Date();
    }
    const id = randomUUID();
    const sealed = sealApiKey(env, id, input.apiKey);
    const row = await prisma.agentCredential.create({
      data: {
        id,
        userId: user.id,
        provider: input.provider,
        label: input.label,
        ciphertext: new Uint8Array(sealed.ciphertext),
        iv: new Uint8Array(sealed.iv),
        authTag: new Uint8Array(sealed.authTag),
        keyVersion: sealed.keyVersion,
        hint: maskSecret(input.apiKey),
        lastValidatedAt: validatedAt,
      },
    });
    await audit(prisma, { action: 'credential.added', actorUserId: user.id, targetType: 'credential', targetId: id, metadata: { provider: input.provider } });
    return reply.status(201).send({ credential: toCredentialDto(row) });
  });

  app.post('/me/credentials/:credentialId/validate', { config: strict }, async (req) => {
    const { user } = requireUser(req);
    const { credentialId } = parse(Params, req.params);
    const row = await loadOwnCredential(prisma, user.id, credentialId);
    let valid: boolean;
    try {
      valid = await providers(row.provider, openApiKey(env, row)).validateCredentials();
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw providerUnreachable(e);
    }
    const updated = valid ? await prisma.agentCredential.update({ where: { id: row.id }, data: { lastValidatedAt: new Date() } }) : row;
    return { valid, credential: toCredentialDto(updated) };
  });

  app.get('/me/credentials/:credentialId/models', async (req) => {
    const { user } = requireUser(req);
    const { credentialId } = parse(Params, req.params);
    const row = await loadOwnCredential(prisma, user.id, credentialId);
    const cached = modelCache.get(row.id);
    if (cached && Date.now() - cached.at < MODEL_CACHE_MS) return { models: cached.models };
    let models: ModelInfoDto[];
    try {
      const list = await providers(row.provider, openApiKey(env, row)).listModels();
      models = list.map((m) => ({ ...m, priced: findPrice(row.provider, m.id) !== null }));
    } catch (e) {
      if (e instanceof HttpError) throw e;
      const err = normalizeError(e);
      if (err.kind === 'auth') throw badRequest('The provider rejected this API key. Update or remove it.');
      throw providerUnreachable(e);
    }
    modelCache.set(row.id, { at: Date.now(), models });
    return { models };
  });

  app.delete('/me/credentials/:credentialId', async (req, reply) => {
    const { user } = requireUser(req);
    const { credentialId } = parse(Params, req.params);
    const row = await loadOwnCredential(prisma, user.id, credentialId);
    await prisma.agentCredential.delete({ where: { id: row.id } });
    modelCache.delete(row.id);
    await audit(prisma, { action: 'credential.removed', actorUserId: user.id, targetType: 'credential', targetId: row.id, metadata: { provider: row.provider } });
    return reply.status(204).send();
  });
}
