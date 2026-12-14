/** Local Sign in with ChatGPT OAuth storage and token refresh. */
import { execFile } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from 'node:crypto';
import type { JsonWebKey as NodeJsonWebKey } from 'node:crypto';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ForgeError } from '@forgex/shared';

const execFileAsync = promisify(execFile);
const ISSUER = 'https://auth.openai.com';
const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const RESOURCE = 'https://api.openai.com/v1';
const REQUIRED_SCOPE = 'chatgpt.tokens.use.direct';
const REQUESTED_SCOPES = ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', REQUIRED_SCOPE].join(' ');
const CALLBACK_PATH = '/auth/callback';
const AUTH_TIMEOUT_MS = 5 * 60_000;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const refreshes = new Map<string, Promise<string>>();

/** One OpenAI-issued client registration and its verified local authorization. */
export interface ChatGptProfile {
  clientId: string;
  subject?: string;
  email?: string;
  idToken?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  scopes: string[];
}

/** Local ChatGPT authorization records for this ForgeX host. */
export interface ChatGptAuthStore {
  version: 1;
  hostId: string;
  activeClientId?: string;
  profiles: ChatGptProfile[];
}

interface AuthCallback {
  code?: string;
  clientId?: string;
  error?: string;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in: number;
  scope?: string;
}

/** Returns the user-scoped ChatGPT token store path. */
export function defaultChatGptAuthPath(): string {
  return join(homedir(), '.forgex', 'chatgpt-auth.json');
}

/** Loads and validates ForgeX's local ChatGPT credential store. */
export async function readChatGptAuthStore(path = defaultChatGptAuthPath()): Promise<ChatGptAuthStore | undefined> {
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return undefined;
    throw new ForgeError('CONFIG_INVALID', `Could not read ChatGPT credentials at ${path}`, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.replace(/^\uFEFF/, '')) as unknown;
  } catch (error) {
    throw new ForgeError('CONFIG_INVALID', `ChatGPT credentials file is not valid JSON: ${path}`, { cause: error });
  }
  return parseAuthStore(parsed, path);
}

/** Synchronous readiness check for the CLI's synchronous configuration loader. */
export function hasChatGptPlanCredentialsSync(path = defaultChatGptAuthPath()): boolean {
  if (!existsSync(path)) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as unknown;
  } catch (error) {
    throw new ForgeError('CONFIG_INVALID', `Could not read ChatGPT credentials at ${path}`, { cause: error });
  }
  const store = parseAuthStore(parsed, path);
  const profile = activeProfile(store);
  return Boolean((profile?.accessToken || profile?.refreshToken) && profile.scopes.includes(REQUIRED_SCOPE));
}

/** Creates a token provider that refreshes and persists the active OAuth profile. */
export function createChatGptAccessTokenProvider(path = defaultChatGptAuthPath()): () => Promise<string> {
  return async function getAccessToken(): Promise<string> {
    const inFlight = refreshes.get(path);
    if (inFlight) return inFlight;
    const refresh = refreshChatGptToken(path);
    refreshes.set(path, refresh);
    try {
      return await refresh;
    } finally {
      if (refreshes.get(path) === refresh) refreshes.delete(path);
    }
  };
}

async function refreshChatGptToken(path: string): Promise<string> {
  const initialStore = await readChatGptAuthStore(path);
  const initialProfile = activeProfile(initialStore);
  if (!initialStore || !initialProfile || !initialProfile.scopes.includes(REQUIRED_SCOPE)) {
    throw new ForgeError('PROVIDER_ERROR', 'Sign in with ChatGPT and enable ChatGPT plan usage with `forgex auth login`');
  }
  const initialNow = Math.floor(Date.now() / 1000);
  if (initialProfile.accessToken && initialProfile.expiresAt !== undefined && initialProfile.expiresAt > initialNow + 60) {
    return initialProfile.accessToken;
  }
  if (!initialProfile.refreshToken) {
    throw new ForgeError('PROVIDER_ERROR', 'ChatGPT access token expired; run `forgex auth login` to reconnect');
  }

  const releaseLock = await acquireRefreshLock(path);
  try {
    const store = await readChatGptAuthStore(path);
    const profile = activeProfile(store);
    if (!store || !profile || !profile.scopes.includes(REQUIRED_SCOPE)) {
      throw new ForgeError('PROVIDER_ERROR', 'Sign in with ChatGPT and enable ChatGPT plan usage with `forgex auth login`');
    }
    const now = Math.floor(Date.now() / 1000);
    if (profile.accessToken && profile.expiresAt !== undefined && profile.expiresAt > now + 60) {
      return profile.accessToken;
    }
    if (!profile.refreshToken) {
      throw new ForgeError('PROVIDER_ERROR', 'ChatGPT access token expired; run `forgex auth login` to reconnect');
    }
    const tokens = await requestTokens(new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: profile.clientId,
      refresh_token: profile.refreshToken,
      resource: RESOURCE,
    }));
    const scopes = tokens.scope ? splitScopes(tokens.scope) : profile.scopes;
    if (!scopes.includes(REQUIRED_SCOPE)) {
      throw new ForgeError('PROVIDER_ERROR', 'The refreshed ChatGPT authorization no longer permits plan usage; run `forgex auth login`');
    }
    const accessToken = tokens.access_token;
    const refreshed: ChatGptProfile = {
      ...profile,
      accessToken,
      refreshToken: tokens.refresh_token ?? profile.refreshToken,
      expiresAt: now + tokens.expires_in,
      scopes,
      ...(tokens.id_token ? { idToken: tokens.id_token } : {}),
    };
    await saveAuthStore(path, replaceProfile(store, refreshed));
    return accessToken;
  } finally {
    await releaseLock();
  }
}

async function acquireRefreshLock(path: string): Promise<() => Promise<void>> {
  const lockPath = `${path}.refresh.lock`;
  const deadline = Date.now() + 45_000;
  await mkdir(dirname(path), { recursive: true });
  for (;;) {
    try {
      const lock = await open(lockPath, 'wx', 0o600);
      try {
        await lock.writeFile(`${process.pid}\n${Date.now()}\n`, 'utf8');
      } finally {
        await lock.close();
      }
      return async function release(): Promise<void> {
        await unlink(lockPath).catch(() => undefined);
      };
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'EEXIST') {
        throw new ForgeError('CONFIG_INVALID', 'Could not lock ChatGPT credentials for token refresh', { cause: error });
      }
      try {
        const lockStats = await stat(lockPath);
        if (Date.now() - lockStats.mtimeMs > 30_000) {
          await unlink(lockPath).catch(() => undefined);
          continue;
        }
      } catch (statError) {
        if (isNodeError(statError) && statError.code === 'ENOENT') continue;
      }
      if (Date.now() >= deadline) {
        throw new ForgeError('PROVIDER_TIMEOUT', 'Timed out waiting for another ForgeX process to refresh ChatGPT credentials');
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** Runs the official open-source Sign in with ChatGPT flow and stores its tokens. */
export async function signInWithChatGpt(options: { path?: string; appName: string }): Promise<ChatGptProfile> {
  const path = options.path ?? defaultChatGptAuthPath();
  const existingStore = await readChatGptAuthStore(path);
  const hostId = existingStore?.hostId ?? `urn:uuid:${randomUUID()}`;
  const store: ChatGptAuthStore = existingStore ?? { version: 1, hostId, profiles: [] };
  if (!existingStore) await saveAuthStore(path, store);
  const priorProfile = activeProfile(store);
  const transaction = createOAuthTransaction();
  const callback = await receiveAuthorizationCallback({
    transaction,
    hostId,
    appName: options.appName,
    ...(priorProfile ? { priorProfile } : {}),
  });
  if (callback.error) {
    throw new ForgeError('PROVIDER_ERROR', callback.error === 'access_denied'
      ? 'ChatGPT plan usage was not authorized. Sign in again and approve plan usage to connect.'
      : `ChatGPT authorization failed (${callback.error})`);
  }
  if (!callback.code) throw new ForgeError('PROVIDER_ERROR', 'OpenAI authorization callback did not include a code');
  const clientId = priorProfile?.clientId ?? callback.clientId;
  if (!clientId || clientId === 'dynamic_agent_client') {
    throw new ForgeError('PROVIDER_ERROR', 'OpenAI did not issue a client ID for the new registration');
  }
  if (priorProfile && callback.clientId && callback.clientId !== priorProfile.clientId) {
    throw new ForgeError('PROVIDER_ERROR', 'OpenAI returned a different client ID for the selected ChatGPT connection');
  }

  const registeredStore = priorProfile ? store : upsertProfile(store, { clientId, scopes: [] }, true);
  if (!priorProfile) await saveAuthStore(path, registeredStore);
  const tokens = await requestTokens(new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: clientId,
    code: callback.code,
    code_verifier: transaction.verifier,
    redirect_uri: transaction.redirectUri,
    resource: RESOURCE,
  }));
  const scopes = tokens.scope ? splitScopes(tokens.scope) : [];
  if (!scopes.includes(REQUIRED_SCOPE)) {
    throw new ForgeError('PROVIDER_ERROR', 'ChatGPT sign-in succeeded, but plan usage permission was not granted. Run `forgex auth login` and approve that permission.');
  }
  if (!tokens.id_token) throw new ForgeError('PROVIDER_ERROR', 'OpenAI did not return an ID token to verify this ChatGPT connection');
  const identity = await verifyIdToken(tokens.id_token, clientId, transaction.nonce);
  if (priorProfile?.subject && priorProfile.subject !== identity.subject) {
    throw new ForgeError('PROVIDER_ERROR', 'The ChatGPT account does not match the saved connection; existing credentials were kept');
  }
  const profile: ChatGptProfile = {
    clientId,
    subject: identity.subject,
    ...(identity.email ? { email: identity.email } : {}),
    idToken: tokens.id_token,
    accessToken: tokens.access_token,
    ...(tokens.refresh_token ? { refreshToken: tokens.refresh_token } : {}),
    expiresAt: Math.floor(Date.now() / 1000) + tokens.expires_in,
    scopes,
  };
  const completedStore = upsertProfile({ ...registeredStore, hostId }, profile, true);
  await saveAuthStore(path, completedStore);
  return profile;
}

/** Removes active tokens while retaining the OpenAI-issued client registration. */
export async function signOutFromChatGpt(path = defaultChatGptAuthPath()): Promise<boolean> {
  const store = await readChatGptAuthStore(path);
  const profile = activeProfile(store);
  if (!store || !profile) return false;
  await saveAuthStore(path, replaceProfile(store, { clientId: profile.clientId, scopes: [] }));
  return true;
}

function createOAuthTransaction(): { state: string; nonce: string; verifier: string; redirectUri: string } {
  return {
    state: randomBytes(32).toString('base64url'),
    nonce: randomBytes(32).toString('base64url'),
    verifier: randomBytes(32).toString('base64url'),
    redirectUri: '',
  };
}

async function receiveAuthorizationCallback(options: {
  transaction: ReturnType<typeof createOAuthTransaction>;
  hostId: string;
  appName: string;
  priorProfile?: ChatGptProfile;
}): Promise<AuthCallback> {
  const { transaction } = options;
  const server = createServer();
  server.requestTimeout = AUTH_TIMEOUT_MS;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.priorProfile ? 0 : 1455, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new ForgeError('PROVIDER_ERROR', 'Could not open the local OAuth callback listener');
  }
  transaction.redirectUri = `http://127.0.0.1:${address.port}${CALLBACK_PATH}`;
  let timeout: NodeJS.Timeout | undefined;
  let settled = false;
  const callbackPromise = new Promise<AuthCallback>((resolve, reject) => {
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    server.on('error', fail);
    server.on('request', (request, response) => {
      const callback = parseCallback(request, response, transaction.state);
      if (!callback || settled) return;
      settled = true;
      resolve(callback);
    });
    timeout = setTimeout(() => fail(new ForgeError('PROVIDER_TIMEOUT', 'Timed out waiting for ChatGPT sign-in')), AUTH_TIMEOUT_MS);
  });
  const authorizationUrl = buildAuthorizationUrl(options);
  try {
    const opened = await openSystemBrowser(authorizationUrl);
    if (!opened) process.stderr.write(`Open this URL to sign in with ChatGPT:\n${authorizationUrl}\n`);
    return await callbackPromise;
  } finally {
    if (timeout) clearTimeout(timeout);
    server.close();
  }
}

function buildAuthorizationUrl(options: {
  transaction: ReturnType<typeof createOAuthTransaction>;
  hostId: string;
  appName: string;
  priorProfile?: ChatGptProfile;
}): string {
  const { transaction, hostId, priorProfile } = options;
  const verifierDigest = createHash('sha256').update(transaction.verifier).digest('base64url');
  const url = new URL(AUTHORIZE_URL);
  const parameters = new URLSearchParams({
    client_id: priorProfile?.clientId ?? 'dynamic_agent_client',
    ext_agent_host_id: hostId,
    response_type: 'code',
    redirect_uri: transaction.redirectUri,
    scope: REQUESTED_SCOPES,
    resource: RESOURCE,
    state: transaction.state,
    nonce: transaction.nonce,
    code_challenge_method: 'S256',
    code_challenge: verifierDigest,
  });
  if (!priorProfile) parameters.set('agent_name_hint', options.appName);
  if (priorProfile?.idToken) parameters.set('id_token_hint', priorProfile.idToken);
  if (priorProfile?.email) parameters.set('login_hint', priorProfile.email);
  url.search = parameters.toString();
  return url.toString();
}

function parseCallback(
  request: IncomingMessage,
  response: ServerResponse,
  expectedState: string,
): AuthCallback | undefined {
  let url: URL;
  try {
    url = new URL(request.url ?? '/', 'http://127.0.0.1');
  } catch {
    response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('Invalid authorization callback.');
    return undefined;
  }
  if (url.pathname !== CALLBACK_PATH) {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found.');
    return undefined;
  }
  if (request.method !== 'GET') {
    response.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' }).end('Method not allowed.');
    return undefined;
  }
  const state = singleParam(url, 'state');
  if (!state || !constantTimeEqual(state, expectedState)) {
    response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('Authorization state did not match. You may close this window.');
    return { error: 'invalid_state' };
  }
  const error = singleParam(url, 'error');
  const code = singleParam(url, 'code');
  const clientId = singleParam(url, 'client_id');
  response.writeHead(error ? 400 : 200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(error
    ? '<p>ChatGPT sign-in was not completed. You can close this tab.</p>'
    : '<p>ChatGPT sign-in completed. You can return to ForgeX.</p>');
  return { ...(error ? { error } : {}), ...(code ? { code } : {}), ...(clientId ? { clientId } : {}) };
}

function singleParam(url: URL, name: string): string | undefined {
  const values = url.searchParams.getAll(name);
  return values.length === 1 && values[0] ? values[0] : undefined;
}

async function requestTokens(body: URLSearchParams): Promise<TokenResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
      signal: controller.signal,
      redirect: 'error',
    });
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_TOKEN_RESPONSE_BYTES) {
      throw new ForgeError('PROVIDER_ERROR', 'OpenAI token response exceeded the allowed size');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch (error) {
      throw new ForgeError('PROVIDER_ERROR', `OpenAI token response was not valid JSON (HTTP ${response.status})`, { cause: error });
    }
    if (!response.ok) {
      const record = isRecord(parsed) ? parsed : {};
      const nestedError = isRecord(record.error) ? record.error : undefined;
      const code = typeof record.error === 'string'
        ? record.error
        : typeof nestedError?.code === 'string'
          ? nestedError.code
          : typeof nestedError?.type === 'string'
            ? nestedError.type
            : 'oauth_error';
      const description = [
        record.error_description,
        record.detail,
        nestedError?.message,
        record.message,
      ].find((value): value is string => typeof value === 'string' && value.trim().length > 0);
      const safeDescription = description?.replace(/\s+/g, ' ').trim().slice(0, 500);
      const requestId = response.headers.get('x-request-id')
        ?? response.headers.get('openai-request-id')
        ?? (typeof record.request_id === 'string' ? record.request_id : undefined);
      const diagnostic = [safeDescription, requestId ? `request_id=${requestId}` : undefined]
        .filter((value): value is string => Boolean(value))
        .join('; ');
      throw new ForgeError('PROVIDER_ERROR', `OpenAI token exchange failed (HTTP ${response.status}, ${code})${diagnostic ? `: ${diagnostic}` : ''}`, {
        details: { status: response.status },
      });
    }
    return parseTokenResponse(parsed);
  } catch (error) {
    if (error instanceof ForgeError) throw error;
    throw new ForgeError('PROVIDER_ERROR', `OpenAI token request failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

function parseTokenResponse(value: unknown): TokenResponse {
  if (!isRecord(value)
    || typeof value.access_token !== 'string'
    || !value.access_token
    || typeof value.expires_in !== 'number'
    || !Number.isFinite(value.expires_in)
    || value.expires_in <= 0
    || (value.refresh_token !== undefined && typeof value.refresh_token !== 'string')
    || (value.id_token !== undefined && typeof value.id_token !== 'string')
    || (value.scope !== undefined && typeof value.scope !== 'string')) {
    throw new ForgeError('PROVIDER_ERROR', 'OpenAI token response is missing required fields');
  }
  return {
    access_token: value.access_token,
    expires_in: value.expires_in,
    ...(typeof value.refresh_token === 'string' ? { refresh_token: value.refresh_token } : {}),
    ...(typeof value.id_token === 'string' ? { id_token: value.id_token } : {}),
    ...(typeof value.scope === 'string' ? { scope: value.scope } : {}),
  };
}

async function verifyIdToken(token: string, clientId: string, nonce: string): Promise<{ subject: string; email?: string }> {
  if (Buffer.byteLength(token, 'utf8') > 64 * 1024) throw new ForgeError('PROVIDER_ERROR', 'OpenAI ID token is too large');
  const parts = token.split('.');
  if (parts.length !== 3) throw new ForgeError('PROVIDER_ERROR', 'OpenAI returned a malformed ID token');
  const header = parseBase64Json(parts[0]!);
  const claims = parseBase64Json(parts[1]!);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw new ForgeError('PROVIDER_ERROR', 'OpenAI ID token uses an unsupported signing algorithm');
  }
  const key = await findSigningKey(header.kid);
  let publicKey: ReturnType<typeof createPublicKey>;
  try {
    publicKey = createPublicKey({ key: key as unknown as NodeJsonWebKey, format: 'jwk' });
  } catch (error) {
    throw new ForgeError('PROVIDER_ERROR', 'Could not construct the OpenAI ID-token verification key', { cause: error });
  }
  if (publicKey.asymmetricKeyType !== 'rsa' || (publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw new ForgeError('PROVIDER_ERROR', 'OpenAI ID-token signing key is not a supported RSA key');
  }
  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
  const signature = Buffer.from(parts[2]!, 'base64url');
  if (!verify('RSA-SHA256', signingInput, publicKey, signature)) {
    throw new ForgeError('PROVIDER_ERROR', 'OpenAI ID-token signature verification failed');
  }
  const now = Math.floor(Date.now() / 1000);
  const audience = claims.aud;
  const audienceMatches = audience === clientId || (Array.isArray(audience) && audience.includes(clientId));
  if (claims.iss !== ISSUER || !audienceMatches || typeof claims.sub !== 'string' || !claims.sub
    || typeof claims.exp !== 'number' || claims.exp <= now
    || typeof claims.nonce !== 'string' || !constantTimeEqual(claims.nonce, nonce)
    || (typeof claims.nbf === 'number' && claims.nbf > now + 5)) {
    throw new ForgeError('PROVIDER_ERROR', 'OpenAI ID-token claims failed validation');
  }
  return { subject: claims.sub, ...(typeof claims.email === 'string' ? { email: claims.email } : {}) };
}

async function findSigningKey(kid: string): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(JWKS_URL, { signal: controller.signal, redirect: 'error' });
    if (!response.ok) throw new ForgeError('PROVIDER_ERROR', `Could not load OpenAI signing keys (HTTP ${response.status})`);
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_TOKEN_RESPONSE_BYTES) {
      throw new ForgeError('PROVIDER_ERROR', 'OpenAI signing-key document exceeded the allowed size');
    }
    let document: unknown;
    try {
      document = JSON.parse(text) as unknown;
    } catch (error) {
      throw new ForgeError('PROVIDER_ERROR', 'OpenAI signing-key document was not valid JSON', { cause: error });
    }
    if (!isRecord(document) || !Array.isArray(document.keys)) {
      throw new ForgeError('PROVIDER_ERROR', 'OpenAI signing-key document has an invalid format');
    }
    const matches = document.keys.filter((key): key is Record<string, unknown> =>
      isRecord(key) && key.kid === kid && key.kty === 'RSA' && (key.use === undefined || key.use === 'sig')
      && (key.alg === undefined || key.alg === 'RS256')
      && (key.key_ops === undefined || (Array.isArray(key.key_ops) && key.key_ops.includes('verify'))),
    );
    if (matches.length !== 1) throw new ForgeError('PROVIDER_ERROR', 'OpenAI ID token references an unknown or ambiguous signing key');
    return matches[0]!;
  } catch (error) {
    if (error instanceof ForgeError) throw error;
    throw new ForgeError('PROVIDER_ERROR', `Could not verify OpenAI ID token: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

function parseBase64Json(segment: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as unknown;
  } catch (error) {
    throw new ForgeError('PROVIDER_ERROR', 'OpenAI returned an invalid ID token', { cause: error });
  }
  if (!isRecord(parsed)) throw new ForgeError('PROVIDER_ERROR', 'OpenAI ID token segment must be an object');
  return parsed;
}

async function openSystemBrowser(url: string): Promise<boolean> {
  const command = process.platform === 'win32'
    ? { program: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] }
    : process.platform === 'darwin'
      ? { program: 'open', args: [url] }
      : { program: 'xdg-open', args: [url] };
  try {
    await execFileAsync(command.program, command.args, { windowsHide: true, timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

function activeProfile(store: ChatGptAuthStore | undefined): ChatGptProfile | undefined {
  if (!store) return undefined;
  if (store.activeClientId) return store.profiles.find((profile) => profile.clientId === store.activeClientId);
  return store.profiles[0];
}

function upsertProfile(store: ChatGptAuthStore, profile: ChatGptProfile, active: boolean): ChatGptAuthStore {
  const profiles = store.profiles.filter((entry) => entry.clientId !== profile.clientId);
  profiles.push(profile);
  return { ...store, profiles, ...(active ? { activeClientId: profile.clientId } : {}) };
}

function replaceProfile(store: ChatGptAuthStore, profile: ChatGptProfile): ChatGptAuthStore {
  return { ...store, profiles: store.profiles.map((entry) => entry.clientId === profile.clientId ? profile : entry) };
}

async function saveAuthStore(path: string, store: ChatGptAuthStore): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tempPath = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await chmod(tempPath, 0o600).catch(() => undefined);
    await rename(tempPath, path);
    await chmod(path, 0o600).catch(() => undefined);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw new ForgeError('CONFIG_INVALID', `Could not securely save ChatGPT credentials at ${path}`, { cause: error });
  }
}

function parseAuthStore(value: unknown, path: string): ChatGptAuthStore {
  if (!isRecord(value) || value.version !== 1 || typeof value.hostId !== 'string' || !value.hostId.startsWith('urn:uuid:')
    || !Array.isArray(value.profiles)
    || (value.activeClientId !== undefined && typeof value.activeClientId !== 'string')) {
    throw new ForgeError('CONFIG_INVALID', `ChatGPT credentials file has an invalid format: ${path}`);
  }
  const profiles: ChatGptProfile[] = value.profiles.map((profile) => {
    if (!isRecord(profile) || typeof profile.clientId !== 'string' || !profile.clientId || !Array.isArray(profile.scopes)
      || profile.scopes.some((scope) => typeof scope !== 'string')) {
      throw new ForgeError('CONFIG_INVALID', `ChatGPT credentials file has an invalid profile: ${path}`);
    }
    for (const field of ['subject', 'email', 'idToken', 'accessToken', 'refreshToken'] as const) {
      if (profile[field] !== undefined && typeof profile[field] !== 'string') {
        throw new ForgeError('CONFIG_INVALID', `ChatGPT credentials file has an invalid ${field}: ${path}`);
      }
    }
    if (profile.expiresAt !== undefined && (typeof profile.expiresAt !== 'number' || !Number.isFinite(profile.expiresAt))) {
      throw new ForgeError('CONFIG_INVALID', `ChatGPT credentials file has an invalid expiry: ${path}`);
    }
    return {
      clientId: profile.clientId,
      scopes: [...profile.scopes] as string[],
      ...(typeof profile.subject === 'string' ? { subject: profile.subject } : {}),
      ...(typeof profile.email === 'string' ? { email: profile.email } : {}),
      ...(typeof profile.idToken === 'string' ? { idToken: profile.idToken } : {}),
      ...(typeof profile.accessToken === 'string' ? { accessToken: profile.accessToken } : {}),
      ...(typeof profile.refreshToken === 'string' ? { refreshToken: profile.refreshToken } : {}),
      ...(typeof profile.expiresAt === 'number' ? { expiresAt: profile.expiresAt } : {}),
    };
  });
  if (typeof value.activeClientId === 'string' && !profiles.some((profile) => profile.clientId === value.activeClientId)) {
    throw new ForgeError('CONFIG_INVALID', `ChatGPT credentials refer to a missing active profile: ${path}`);
  }
  return {
    version: 1,
    hostId: value.hostId,
    profiles,
    ...(typeof value.activeClientId === 'string' ? { activeClientId: value.activeClientId } : {}),
  };
}

function splitScopes(value: string): string[] {
  return [...new Set(value.split(/\s+/).filter(Boolean))];
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, 'utf8');
  const rightBytes = Buffer.from(right, 'utf8');
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

