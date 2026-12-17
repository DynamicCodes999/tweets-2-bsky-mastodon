// ============================================================================
// Mastodon REST API Client & Cross-Poster
//
// Zero-dependency Mastodon client built on the standard Web Fetch / FormData
// APIs available in Bun and Node 22+. Supports:
//   * Credential verification & automatic instance character-limit discovery
//   * Image & video uploads via /api/v2/media with async 202 polling
//   * Alt-text descriptions (up to Mastodon's 1,500-char ceiling)
//   * Thread splitting at instance character limits & reply chaining
//   * Deterministic Idempotency-Key headers so retries never duplicate posts
//   * Sensitivity flags, language tags, visibility controls, reblogs & deletes
// ============================================================================

import { splitText } from './text-split.js';

export type MastodonVisibility = 'public' | 'unlisted' | 'private' | 'direct';

export const MASTODON_DEFAULT_CHAR_LIMIT = 500;
export const MASTODON_MAX_ALT_CHARS = 1500;
export const MASTODON_MAX_MEDIA_PER_STATUS = 4;

export interface MastodonConfig {
  instanceUrl: string;
  accessToken: string;
  visibility?: MastodonVisibility;
  maxChars?: number;
  handle?: string;
}

export interface MastodonAccount {
  id: string;
  username: string;
  acct: string;
  display_name?: string;
  url?: string;
}

export interface MastodonInstanceLimits {
  maxChars: number;
  maxMediaAttachments: number;
  maxMediaDescriptionChars: number;
}

export interface MastodonStatusResponse {
  id: string;
  url?: string;
  uri?: string;
  content?: string;
  created_at?: string;
}

export interface MastodonMediaInput {
  buffer: Buffer;
  mimeType: string;
  filename?: string;
  altText?: string;
  isVideo?: boolean;
}

export interface MastodonPostInput {
  twitterId: string;
  mappingId?: string;
  text: string;
  media?: MastodonMediaInput[];
  inReplyToId?: string;
  sensitive?: boolean;
  spoilerText?: string;
  language?: string;
  visibility?: MastodonVisibility;
  quoteUrl?: string;
  quoteAuthor?: string;
  quoteText?: string;
  maxChars?: number;
  chunkGapMs?: number;
  mediaPollIntervalMs?: number;
  mediaPollTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface MastodonPostResult {
  statusId: string;
  url?: string;
  tailId: string;
  chunkIds: string[];
  chunkUrls: string[];
  chunks: number;
  droppedMedia: Array<{ type: string; reason: string }>;
}

export type MastodonFetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class MastodonApiError extends Error {
  status: number;
  retryable: boolean;
  responseBody?: unknown;

  constructor(message: string, status: number, responseBody?: unknown) {
    super(message);
    this.name = 'MastodonApiError';
    this.status = status;
    this.responseBody = responseBody;
    this.retryable = status === 429 || status >= 500 || status === 408;
  }
}

const VALID_VISIBILITIES = new Set<MastodonVisibility>(['public', 'unlisted', 'private', 'direct']);

export function normalizeMastodonVisibility(value: unknown): MastodonVisibility | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase() as MastodonVisibility;
  return VALID_VISIBILITIES.has(trimmed) ? trimmed : undefined;
}

export function normalizeMastodonInstanceUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let value = raw.trim();
  if (!value) return undefined;
  if (!/^https?:\/\//i.test(value)) {
    value = `https://${value}`;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    // Keep origin + optional non-root pathname without trailing slashes
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`.toLowerCase();
  } catch {
    return undefined;
  }
}

export function formatMastodonHandle(username: string, instanceUrl: string): string {
  const cleanUser = username.trim().replace(/^@/, '');
  try {
    const host = new URL(normalizeMastodonInstanceUrl(instanceUrl) ?? instanceUrl).host.toLowerCase();
    return `@${cleanUser}@${host}`;
  } catch {
    return `@${cleanUser}`;
  }
}

/**
 * Deterministic SQLite destination key for Mastodon-only mappings (where no
 * Bluesky account is attached). Always starts with `mastodon:`.
 */
export function buildMastodonTargetKey(instanceUrl: string, handleOrAcct?: string): string {
  const normalizedUrl = normalizeMastodonInstanceUrl(instanceUrl) ?? instanceUrl.trim().toLowerCase();
  let host = normalizedUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  try {
    host = new URL(normalizedUrl).host.toLowerCase();
  } catch {
    // fallback already stripped protocol
  }
  const cleanHandle = handleOrAcct?.trim().replace(/^@/, '').toLowerCase();
  if (cleanHandle) {
    const localPart = cleanHandle.split('@')[0] || cleanHandle;
    return `mastodon:${host}/${localPart}`;
  }
  return `mastodon:${host}`;
}

export function isMastodonOnlyIdentifier(identifier?: string | null): boolean {
  return typeof identifier === 'string' && identifier.trim().toLowerCase().startsWith('mastodon:');
}

const instanceLimitsCache = new Map<string, { limits: MastodonInstanceLimits; fetchedAt: number }>();
const INSTANCE_CACHE_TTL_MS = 60 * 60 * 1000;

export function clearMastodonInstanceCache(): void {
  instanceLimitsCache.clear();
}

async function parseJsonSafe(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function extractApiErrorMessage(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    if (typeof record.error === 'string' && record.error.trim()) {
      const desc = typeof record.error_description === 'string' ? `: ${record.error_description}` : '';
      return `${record.error}${desc}`;
    }
    if (typeof record.message === 'string' && record.message.trim()) {
      return record.message;
    }
  }
  if (typeof body === 'string' && body.trim()) {
    return body.trim().slice(0, 300);
  }
  return fallback;
}

function authHeaders(accessToken: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    ...extra,
  };
}

export async function verifyMastodonCredentials(
  config: Pick<MastodonConfig, 'instanceUrl' | 'accessToken'>,
  fetchFn: MastodonFetchFn = fetch,
  signal?: AbortSignal,
): Promise<{ account: MastodonAccount; handle: string; instanceUrl: string }> {
  const instanceUrl = normalizeMastodonInstanceUrl(config.instanceUrl);
  if (!instanceUrl) {
    throw new MastodonApiError(`Invalid Mastodon instance URL: ${config.instanceUrl}`, 400);
  }
  const token = config.accessToken.trim();
  if (!token) {
    throw new MastodonApiError('Mastodon access token is required.', 401);
  }

  const response = await fetchFn(`${instanceUrl}/api/v1/accounts/verify_credentials`, {
    method: 'GET',
    headers: authHeaders(token),
    signal,
  });

  const body = await parseJsonSafe(response);
  if (!response.ok) {
    throw new MastodonApiError(
      extractApiErrorMessage(body, `Mastodon credential verification failed (HTTP ${response.status})`),
      response.status,
      body,
    );
  }

  const account = body as MastodonAccount;
  if (!account?.id || !account?.username) {
    throw new MastodonApiError('Mastodon verify_credentials returned an unexpected payload.', 502, body);
  }

  return {
    account,
    handle: formatMastodonHandle(account.username, instanceUrl),
    instanceUrl,
  };
}

export async function fetchMastodonInstanceLimits(
  rawInstanceUrl: string,
  fetchFn: MastodonFetchFn = fetch,
  signal?: AbortSignal,
): Promise<MastodonInstanceLimits> {
  const defaults: MastodonInstanceLimits = {
    maxChars: MASTODON_DEFAULT_CHAR_LIMIT,
    maxMediaAttachments: MASTODON_MAX_MEDIA_PER_STATUS,
    maxMediaDescriptionChars: MASTODON_MAX_ALT_CHARS,
  };

  const instanceUrl = normalizeMastodonInstanceUrl(rawInstanceUrl);
  if (!instanceUrl) return defaults;

  const cached = instanceLimitsCache.get(instanceUrl);
  if (cached && Date.now() - cached.fetchedAt < INSTANCE_CACHE_TTL_MS) {
    return cached.limits;
  }

  const tryEndpoint = async (endpoint: string): Promise<MastodonInstanceLimits | null> => {
    try {
      const response = await fetchFn(`${instanceUrl}${endpoint}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal,
      });
      if (!response.ok) return null;
      const body = (await parseJsonSafe(response)) as Record<string, any> | undefined;
      if (!body || typeof body !== 'object') return null;

      const statusCfg = body.configuration?.statuses;
      const mediaCfg = body.configuration?.media_attachments;
      const maxCharsRaw = Number(statusCfg?.max_characters ?? body.max_toot_chars);
      const maxMediaRaw = Number(statusCfg?.max_media_attachments);
      const maxAltRaw = Number(mediaCfg?.description_limit);

      return {
        maxChars: Number.isFinite(maxCharsRaw) && maxCharsRaw >= 100 ? Math.round(maxCharsRaw) : defaults.maxChars,
        maxMediaAttachments:
          Number.isFinite(maxMediaRaw) && maxMediaRaw >= 1 && maxMediaRaw <= 10
            ? Math.round(maxMediaRaw)
            : defaults.maxMediaAttachments,
        maxMediaDescriptionChars:
          Number.isFinite(maxAltRaw) && maxAltRaw >= 100 ? Math.round(maxAltRaw) : defaults.maxMediaDescriptionChars,
      };
    } catch {
      return null;
    }
  };

  const discovered = (await tryEndpoint('/api/v2/instance')) ?? (await tryEndpoint('/api/v1/instance')) ?? defaults;
  instanceLimitsCache.set(instanceUrl, { limits: discovered, fetchedAt: Date.now() });
  return discovered;
}

function guessExtension(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('png')) return 'png';
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('gif')) return 'gif';
  if (lower.includes('mp4')) return 'mp4';
  if (lower.includes('webm')) return 'webm';
  if (lower.includes('quicktime') || lower.includes('mov')) return 'mov';
  return 'jpg';
}

export async function uploadMediaToMastodon(
  config: Pick<MastodonConfig, 'instanceUrl' | 'accessToken'>,
  media: MastodonMediaInput,
  opts?: {
    maxDescriptionChars?: number;
    pollIntervalMs?: number;
    pollTimeoutMs?: number;
    signal?: AbortSignal;
    fetchFn?: MastodonFetchFn;
  },
): Promise<{ id: string; url?: string }> {
  const fetchFn = opts?.fetchFn ?? fetch;
  const instanceUrl = normalizeMastodonInstanceUrl(config.instanceUrl);
  if (!instanceUrl) {
    throw new MastodonApiError(`Invalid Mastodon instance URL: ${config.instanceUrl}`, 400);
  }

  const maxDesc = opts?.maxDescriptionChars ?? MASTODON_MAX_ALT_CHARS;
  const form = new FormData();
  const filename = media.filename || `media.${guessExtension(media.mimeType)}`;
  const blob = new Blob([new Uint8Array(media.buffer)], { type: media.mimeType || 'application/octet-stream' });
  form.append('file', blob, filename);
  if (media.altText && media.altText.trim()) {
    form.append('description', media.altText.trim().slice(0, maxDesc));
  }

  let response = await fetchFn(`${instanceUrl}/api/v2/media`, {
    method: 'POST',
    headers: authHeaders(config.accessToken.trim()),
    body: form,
    signal: opts?.signal,
  });

  // Older Mastodon-compatible servers (Pleroma/Akkoma/GoToSocial) may only implement v1
  if (response.status === 404) {
    response = await fetchFn(`${instanceUrl}/api/v1/media`, {
      method: 'POST',
      headers: authHeaders(config.accessToken.trim()),
      body: form,
      signal: opts?.signal,
    });
  }

  const body = (await parseJsonSafe(response)) as Record<string, any> | undefined;
  if (!response.ok) {
    throw new MastodonApiError(
      extractApiErrorMessage(body, `Mastodon media upload failed (HTTP ${response.status})`),
      response.status,
      body,
    );
  }

  const mediaId = typeof body?.id === 'string' ? body.id : undefined;
  if (!mediaId) {
    throw new MastodonApiError('Mastodon media upload did not return an attachment id.', 502, body);
  }

  // HTTP 202 means Mastodon is transcoding/processing the attachment asynchronously.
  // Publishing a status before processing finishes fails with HTTP 422.
  if (response.status === 202 || !body?.url) {
    const pollInterval = opts?.pollIntervalMs ?? 1500;
    const pollTimeout = opts?.pollTimeoutMs ?? 60_000;
    const deadline = Date.now() + pollTimeout;

    while (Date.now() < deadline) {
      if (opts?.signal?.aborted) {
        throw new Error('Mastodon media polling aborted');
      }
      if (pollInterval > 0) {
        await new Promise((resolve) => setTimeout(resolve, pollInterval));
      }
      const pollResp = await fetchFn(`${instanceUrl}/api/v1/media/${encodeURIComponent(mediaId)}`, {
        method: 'GET',
        headers: authHeaders(config.accessToken.trim()),
        signal: opts?.signal,
      });
      if (pollResp.status === 200) {
        const pollBody = (await parseJsonSafe(pollResp)) as Record<string, any> | undefined;
        return { id: mediaId, url: typeof pollBody?.url === 'string' ? pollBody.url : undefined };
      }
      if (pollResp.status === 206) {
        continue;
      }
      const pollErrBody = await parseJsonSafe(pollResp);
      throw new MastodonApiError(
        extractApiErrorMessage(pollErrBody, `Mastodon media processing failed (HTTP ${pollResp.status})`),
        pollResp.status,
        pollErrBody,
      );
    }

    throw new MastodonApiError(`Timed out waiting for Mastodon to finish processing media ${mediaId}`, 504);
  }

  return { id: mediaId, url: typeof body.url === 'string' ? body.url : undefined };
}

export async function createMastodonStatus(
  config: Pick<MastodonConfig, 'instanceUrl' | 'accessToken' | 'visibility'>,
  payload: {
    status: string;
    inReplyToId?: string;
    mediaIds?: string[];
    sensitive?: boolean;
    spoilerText?: string;
    language?: string;
    visibility?: MastodonVisibility;
  },
  opts?: {
    idempotencyKey?: string;
    signal?: AbortSignal;
    fetchFn?: MastodonFetchFn;
  },
): Promise<MastodonStatusResponse> {
  const fetchFn = opts?.fetchFn ?? fetch;
  const instanceUrl = normalizeMastodonInstanceUrl(config.instanceUrl);
  if (!instanceUrl) {
    throw new MastodonApiError(`Invalid Mastodon instance URL: ${config.instanceUrl}`, 400);
  }

  const bodyPayload: Record<string, unknown> = {
    status: payload.status,
    visibility: payload.visibility ?? config.visibility ?? 'public',
  };
  if (payload.inReplyToId) bodyPayload.in_reply_to_id = payload.inReplyToId;
  if (payload.mediaIds && payload.mediaIds.length > 0) bodyPayload.media_ids = payload.mediaIds;
  if (payload.sensitive) bodyPayload.sensitive = true;
  if (payload.spoilerText && payload.spoilerText.trim()) bodyPayload.spoiler_text = payload.spoilerText.trim();
  if (payload.language && payload.language.trim()) bodyPayload.language = payload.language.trim();

  const headers = authHeaders(config.accessToken.trim(), {
    'Content-Type': 'application/json',
    ...(opts?.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : {}),
  });

  const response = await fetchFn(`${instanceUrl}/api/v1/statuses`, {
    method: 'POST',
    headers,
    body: JSON.stringify(bodyPayload),
    signal: opts?.signal,
  });

  const body = (await parseJsonSafe(response)) as Record<string, any> | undefined;
  if (!response.ok) {
    throw new MastodonApiError(
      extractApiErrorMessage(body, `Mastodon status creation failed (HTTP ${response.status})`),
      response.status,
      body,
    );
  }

  if (!body || typeof body.id !== 'string') {
    throw new MastodonApiError('Mastodon status creation did not return a status id.', 502, body);
  }

  return {
    id: body.id,
    url: typeof body.url === 'string' ? body.url : undefined,
    uri: typeof body.uri === 'string' ? body.uri : undefined,
    content: typeof body.content === 'string' ? body.content : undefined,
    created_at: typeof body.created_at === 'string' ? body.created_at : undefined,
  };
}

export async function reblogMastodonStatus(
  config: Pick<MastodonConfig, 'instanceUrl' | 'accessToken'>,
  statusId: string,
  opts?: { signal?: AbortSignal; fetchFn?: MastodonFetchFn },
): Promise<MastodonStatusResponse> {
  const fetchFn = opts?.fetchFn ?? fetch;
  const instanceUrl = normalizeMastodonInstanceUrl(config.instanceUrl);
  if (!instanceUrl) {
    throw new MastodonApiError(`Invalid Mastodon instance URL: ${config.instanceUrl}`, 400);
  }

  const response = await fetchFn(`${instanceUrl}/api/v1/statuses/${encodeURIComponent(statusId)}/reblog`, {
    method: 'POST',
    headers: authHeaders(config.accessToken.trim()),
    signal: opts?.signal,
  });

  const body = (await parseJsonSafe(response)) as Record<string, any> | undefined;
  if (!response.ok) {
    throw new MastodonApiError(
      extractApiErrorMessage(body, `Mastodon reblog failed (HTTP ${response.status})`),
      response.status,
      body,
    );
  }

  return {
    id: typeof body?.id === 'string' ? body.id : statusId,
    url: typeof body?.url === 'string' ? body.url : undefined,
    uri: typeof body?.uri === 'string' ? body.uri : undefined,
  };
}

export async function deleteMastodonStatus(
  config: Pick<MastodonConfig, 'instanceUrl' | 'accessToken'>,
  statusId: string,
  opts?: { signal?: AbortSignal; fetchFn?: MastodonFetchFn },
): Promise<void> {
  const fetchFn = opts?.fetchFn ?? fetch;
  const instanceUrl = normalizeMastodonInstanceUrl(config.instanceUrl);
  if (!instanceUrl) {
    throw new MastodonApiError(`Invalid Mastodon instance URL: ${config.instanceUrl}`, 400);
  }

  const response = await fetchFn(`${instanceUrl}/api/v1/statuses/${encodeURIComponent(statusId)}`, {
    method: 'DELETE',
    headers: authHeaders(config.accessToken.trim()),
    signal: opts?.signal,
  });

  // 404 means the status was already removed — treat delete as idempotent.
  if (response.status === 404) return;

  if (!response.ok) {
    const body = await parseJsonSafe(response);
    throw new MastodonApiError(
      extractApiErrorMessage(body, `Mastodon status deletion failed (HTTP ${response.status})`),
      response.status,
      body,
    );
  }
}

export function splitTextForMastodon(text: string, maxChars: number = MASTODON_DEFAULT_CHAR_LIMIT): string[] {
  const safeLimit = Number.isFinite(maxChars) && maxChars >= 50 ? Math.round(maxChars) : MASTODON_DEFAULT_CHAR_LIMIT;
  // UTF-8 byte ceiling is generous (4 bytes per grapheme) since Mastodon counts characters, not ATProto bytes.
  return splitText(text, safeLimit, safeLimit * 4);
}

/**
 * Group attachments according to Mastodon's rules:
 * - A video or animated GIF cannot be mixed with images in the same status.
 * - Up to `maxMediaPerStatus` (typically 4) images may be attached to one status.
 */
export function groupMediaForMastodon(
  media: MastodonMediaInput[],
  maxMediaPerStatus: number = MASTODON_MAX_MEDIA_PER_STATUS,
): MastodonMediaInput[][] {
  if (media.length === 0) return [];
  const cap = Math.max(1, maxMediaPerStatus);
  const videos = media.filter((item) => item.isVideo || item.mimeType.toLowerCase().startsWith('video/'));
  const images = media.filter((item) => !item.isVideo && !item.mimeType.toLowerCase().startsWith('video/'));

  const groups: MastodonMediaInput[][] = [];
  for (const video of videos) {
    groups.push([video]);
  }
  for (let i = 0; i < images.length; i += cap) {
    groups.push(images.slice(i, i + cap));
  }
  return groups;
}

export function composeMastodonText(input: Pick<MastodonPostInput, 'text' | 'quoteUrl' | 'quoteAuthor' | 'quoteText'>): string {
  const base = input.text.trim();
  const quoteUrl = input.quoteUrl?.trim();
  if (!quoteUrl) return base;
  if (base.includes(quoteUrl)) return base;

  const quoteHeader = input.quoteAuthor ? `QT @${input.quoteAuthor.replace(/^@/, '')}:` : 'QT:';
  const snippet = input.quoteText?.trim();
  const quoteBlock = snippet ? `${quoteHeader} "${snippet.slice(0, 140)}${snippet.length > 140 ? '…' : ''}"\n${quoteUrl}` : `${quoteHeader} ${quoteUrl}`;

  return base ? `${base}\n\n${quoteBlock}` : quoteBlock;
}

export async function postTweetToMastodon(
  config: MastodonConfig,
  input: MastodonPostInput,
  fetchFn: MastodonFetchFn = fetch,
): Promise<MastodonPostResult> {
  const limits = await fetchMastodonInstanceLimits(config.instanceUrl, fetchFn, input.signal);
  const maxChars = input.maxChars ?? config.maxChars ?? limits.maxChars;
  const maxMedia = limits.maxMediaAttachments;

  const fullText = composeMastodonText(input);
  const chunks = fullText ? splitTextForMastodon(fullText, maxChars) : [''];
  const mediaGroups = groupMediaForMastodon(input.media ?? [], maxMedia);

  const droppedMedia: Array<{ type: string; reason: string }> = [];
  const uploadedGroups: string[][] = [];

  for (const group of mediaGroups) {
    const ids: string[] = [];
    for (const item of group) {
      try {
        const uploaded = await uploadMediaToMastodon(config, item, {
          maxDescriptionChars: limits.maxMediaDescriptionChars,
          pollIntervalMs: input.mediaPollIntervalMs,
          pollTimeoutMs: input.mediaPollTimeoutMs,
          signal: input.signal,
          fetchFn,
        });
        ids.push(uploaded.id);
      } catch (err) {
        droppedMedia.push({
          type: item.isVideo ? 'video' : 'image',
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (ids.length > 0) {
      uploadedGroups.push(ids);
    }
  }

  // Plan statuses: text chunks first (first chunk receives first media group),
  // then any overflow media groups as chained reply statuses.
  const posts: Array<{ text: string; mediaIds?: string[] }> = chunks.map((chunk, idx) => ({
    text: chunk,
    mediaIds: idx === 0 ? uploadedGroups[0] : undefined,
  }));

  for (let i = 1; i < uploadedGroups.length; i += 1) {
    posts.push({ text: '', mediaIds: uploadedGroups[i] });
  }

  if (posts.length === 1 && !posts[0]?.text && (!posts[0]?.mediaIds || posts[0].mediaIds.length === 0)) {
    throw new MastodonApiError('Cannot publish an empty Mastodon status with no text or media.', 422);
  }

  const chunkIds: string[] = [];
  const chunkUrls: string[] = [];
  let replyToId = input.inReplyToId;
  const keyPrefix = `x2m-${input.mappingId ?? 'default'}-${input.twitterId}`;
  const chunkGapMs = input.chunkGapMs ?? 1000;

  for (let i = 0; i < posts.length; i += 1) {
    const post = posts[i];
    if (!post) continue;
    const created = await createMastodonStatus(
      config,
      {
        status: post.text,
        inReplyToId: replyToId,
        mediaIds: post.mediaIds,
        sensitive: input.sensitive,
        spoilerText: i === 0 ? input.spoilerText : undefined,
        language: input.language,
        visibility: input.visibility ?? config.visibility ?? 'public',
      },
      {
        idempotencyKey: `${keyPrefix}-${i}`,
        signal: input.signal,
        fetchFn,
      },
    );

    chunkIds.push(created.id);
    if (created.url) chunkUrls.push(created.url);
    replyToId = created.id;

    if (i < posts.length - 1 && chunkGapMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, chunkGapMs));
    }
  }

  const firstId = chunkIds[0];
  const lastId = chunkIds[chunkIds.length - 1];
  if (!firstId || !lastId) {
    throw new MastodonApiError('No Mastodon status was created.', 500);
  }

  return {
    statusId: firstId,
    url: chunkUrls[0],
    tailId: lastId,
    chunkIds,
    chunkUrls,
    chunks: chunkIds.length,
    droppedMedia,
  };
}
