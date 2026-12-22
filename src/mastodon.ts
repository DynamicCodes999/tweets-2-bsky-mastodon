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
const INSTANCE_CACHE_TTL_MS = 60 * 60 * 1000;
const instanceLimitsCache = new Map<string, { limits: MastodonInstanceLimits; fetchedAt: number }>();

export function clearMastodonInstanceCache(): void {
  instanceLimitsCache.clear();
}

export function normalizeMastodonVisibility(value: unknown): MastodonVisibility | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim().toLowerCase() as MastodonVisibility;
  return VALID_VISIBILITIES.has(cleaned) ? cleaned : undefined;
}

export function normalizeMastodonInstanceUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let value = raw.trim();
  if (!value) return undefined;
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`;

  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    const path = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${path}`.toLowerCase();
  } catch {
    return undefined;
  }
}

export function formatMastodonHandle(username: string, instanceUrl: string): string {
  const user = username.trim().replace(/^@/, '');
  const normalized = normalizeMastodonInstanceUrl(instanceUrl) ?? instanceUrl;
  try {
    return `@${user}@${new URL(normalized).host.toLowerCase()}`;
  } catch {
    return `@${user}`;
  }
}

// SQLite history & queue tables are keyed by a single destination string.
// Mastodon-only mappings get a deterministic `mastodon:<host>/<user>` key.
export function buildMastodonTargetKey(instanceUrl: string, handleOrAcct?: string): string {
  const normalized = normalizeMastodonInstanceUrl(instanceUrl) ?? instanceUrl.trim().toLowerCase();
  let host = normalized.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  try {
    host = new URL(normalized).host.toLowerCase();
  } catch {
    // keep stripped host fallback
  }

  const localUser = handleOrAcct?.trim().replace(/^@/, '').toLowerCase().split('@')[0];
  return localUser ? `mastodon:${host}/${localUser}` : `mastodon:${host}`;
}

export function isMastodonOnlyIdentifier(identifier?: string | null): boolean {
  return typeof identifier === 'string' && identifier.trim().toLowerCase().startsWith('mastodon:');
}

function requireInstanceUrl(raw: string): string {
  const url = normalizeMastodonInstanceUrl(raw);
  if (!url) throw new MastodonApiError(`Invalid Mastodon instance URL: ${raw}`, 400);
  return url;
}

async function readBodySafe(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function errorMessageFrom(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const rec = body as Record<string, unknown>;
    if (typeof rec.error === 'string' && rec.error.trim()) {
      const detail = typeof rec.error_description === 'string' ? `: ${rec.error_description}` : '';
      return `${rec.error}${detail}`;
    }
    if (typeof rec.message === 'string' && rec.message.trim()) return rec.message;
  }
  return typeof body === 'string' && body.trim() ? body.trim().slice(0, 300) : fallback;
}

async function mastodonRequest<T = Record<string, any>>(
  config: Pick<MastodonConfig, 'instanceUrl' | 'accessToken'>,
  endpoint: string,
  opts: {
    method?: string;
    body?: BodyInit;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    fetchFn?: MastodonFetchFn;
    allow404?: boolean;
    errorLabel: string;
  },
): Promise<{ status: number; data: T | undefined }> {
  const baseUrl = requireInstanceUrl(config.instanceUrl);
  const token = config.accessToken.trim();
  if (!token) throw new MastodonApiError('Mastodon access token is required.', 401);

  const response = await (opts.fetchFn ?? fetch)(`${baseUrl}${endpoint}`, {
    method: opts.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      ...opts.headers,
    },
    body: opts.body,
    signal: opts.signal,
  });

  if (opts.allow404 && response.status === 404) {
    return { status: 404, data: undefined };
  }

  const data = await readBodySafe(response);
  if (!response.ok) {
    throw new MastodonApiError(
      errorMessageFrom(data, `${opts.errorLabel} (HTTP ${response.status})`),
      response.status,
      data,
    );
  }

  return { status: response.status, data: data as T };
}

export async function verifyMastodonCredentials(
  config: Pick<MastodonConfig, 'instanceUrl' | 'accessToken'>,
  fetchFn: MastodonFetchFn = fetch,
  signal?: AbortSignal,
): Promise<{ account: MastodonAccount; handle: string; instanceUrl: string }> {
  const instanceUrl = requireInstanceUrl(config.instanceUrl);
  const { data: account } = await mastodonRequest<MastodonAccount>(config, '/api/v1/accounts/verify_credentials', {
    fetchFn,
    signal,
    errorLabel: 'Mastodon credential verification failed',
  });

  if (!account?.id || !account?.username) {
    throw new MastodonApiError('Mastodon verify_credentials returned an unexpected payload.', 502, account);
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

  for (const endpoint of ['/api/v2/instance', '/api/v1/instance']) {
    try {
      const res = await fetchFn(`${instanceUrl}${endpoint}`, {
        headers: { Accept: 'application/json' },
        signal,
      });
      if (!res.ok) continue;

      const body = (await readBodySafe(res)) as Record<string, any> | undefined;
      if (!body || typeof body !== 'object') continue;

      const maxChars = Number(body.configuration?.statuses?.max_characters ?? body.max_toot_chars);
      const maxMedia = Number(body.configuration?.statuses?.max_media_attachments);
      const maxAlt = Number(body.configuration?.media_attachments?.description_limit);

      const limits: MastodonInstanceLimits = {
        maxChars: Number.isFinite(maxChars) && maxChars >= 100 ? Math.round(maxChars) : defaults.maxChars,
        maxMediaAttachments:
          Number.isFinite(maxMedia) && maxMedia >= 1 && maxMedia <= 10
            ? Math.round(maxMedia)
            : defaults.maxMediaAttachments,
        maxMediaDescriptionChars:
          Number.isFinite(maxAlt) && maxAlt >= 100 ? Math.round(maxAlt) : defaults.maxMediaDescriptionChars,
      };
      instanceLimitsCache.set(instanceUrl, { limits, fetchedAt: Date.now() });
      return limits;
    } catch {
      // try fallback endpoint or defaults
    }
  }

  instanceLimitsCache.set(instanceUrl, { limits: defaults, fetchedAt: Date.now() });
  return defaults;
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
  const maxDesc = opts?.maxDescriptionChars ?? MASTODON_MAX_ALT_CHARS;

  const form = new FormData();
  const filename = media.filename || `media.${guessExtension(media.mimeType)}`;
  form.append(
    'file',
    new Blob([new Uint8Array(media.buffer)], { type: media.mimeType || 'application/octet-stream' }),
    filename,
  );
  if (media.altText?.trim()) {
    form.append('description', media.altText.trim().slice(0, maxDesc));
  }

  // Try /api/v2/media first; fall back to /api/v1/media for older servers (Pleroma/Akkoma).
  let res = await mastodonRequest<Record<string, any>>(config, '/api/v2/media', {
    method: 'POST',
    body: form,
    signal: opts?.signal,
    fetchFn,
    allow404: true,
    errorLabel: 'Mastodon media upload failed',
  });
  if (res.status === 404) {
    res = await mastodonRequest<Record<string, any>>(config, '/api/v1/media', {
      method: 'POST',
      body: form,
      signal: opts?.signal,
      fetchFn,
      errorLabel: 'Mastodon media upload failed',
    });
  }

  const mediaId = typeof res.data?.id === 'string' ? res.data.id : undefined;
  if (!mediaId) {
    throw new MastodonApiError('Mastodon media upload did not return an attachment id.', 502, res.data);
  }

  // HTTP 202 (or missing url) means async transcoding is in progress.
  // Publishing a status before Mastodon finishes returns HTTP 422.
  if (res.status === 202 || !res.data?.url) {
    const pollInterval = opts?.pollIntervalMs ?? 1500;
    const deadline = Date.now() + (opts?.pollTimeoutMs ?? 60_000);
    const baseUrl = requireInstanceUrl(config.instanceUrl);

    while (Date.now() < deadline) {
      if (opts?.signal?.aborted) throw new Error('Mastodon media polling aborted');
      if (pollInterval > 0) await new Promise((r) => setTimeout(r, pollInterval));

      const poll = await fetchFn(`${baseUrl}/api/v1/media/${encodeURIComponent(mediaId)}`, {
        headers: { Authorization: `Bearer ${config.accessToken.trim()}`, Accept: 'application/json' },
        signal: opts?.signal,
      });

      if (poll.status === 200) {
        const body = (await readBodySafe(poll)) as Record<string, any> | undefined;
        return { id: mediaId, url: typeof body?.url === 'string' ? body.url : undefined };
      }
      if (poll.status === 206) continue;

      const errBody = await readBodySafe(poll);
      throw new MastodonApiError(
        errorMessageFrom(errBody, `Mastodon media processing failed (HTTP ${poll.status})`),
        poll.status,
        errBody,
      );
    }

    throw new MastodonApiError(`Timed out waiting for Mastodon to process media ${mediaId}`, 504);
  }

  return { id: mediaId, url: typeof res.data.url === 'string' ? res.data.url : undefined };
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
  const body: Record<string, unknown> = {
    status: payload.status,
    visibility: payload.visibility ?? config.visibility ?? 'public',
  };
  if (payload.inReplyToId) body.in_reply_to_id = payload.inReplyToId;
  if (payload.mediaIds?.length) body.media_ids = payload.mediaIds;
  if (payload.sensitive) body.sensitive = true;
  if (payload.spoilerText?.trim()) body.spoiler_text = payload.spoilerText.trim();
  if (payload.language?.trim()) body.language = payload.language.trim();

  const { data } = await mastodonRequest<MastodonStatusResponse>(config, '/api/v1/statuses', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(opts?.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : {}),
    },
    body: JSON.stringify(body),
    signal: opts?.signal,
    fetchFn: opts?.fetchFn,
    errorLabel: 'Mastodon status creation failed',
  });

  if (!data?.id) {
    throw new MastodonApiError('Mastodon status creation did not return a status id.', 502, data);
  }
  return data;
}

export async function reblogMastodonStatus(
  config: Pick<MastodonConfig, 'instanceUrl' | 'accessToken'>,
  statusId: string,
  opts?: { signal?: AbortSignal; fetchFn?: MastodonFetchFn },
): Promise<MastodonStatusResponse> {
  const { data } = await mastodonRequest<MastodonStatusResponse>(
    config,
    `/api/v1/statuses/${encodeURIComponent(statusId)}/reblog`,
    {
      method: 'POST',
      signal: opts?.signal,
      fetchFn: opts?.fetchFn,
      errorLabel: 'Mastodon reblog failed',
    },
  );
  return { id: data?.id ?? statusId, url: data?.url, uri: data?.uri };
}

export async function deleteMastodonStatus(
  config: Pick<MastodonConfig, 'instanceUrl' | 'accessToken'>,
  statusId: string,
  opts?: { signal?: AbortSignal; fetchFn?: MastodonFetchFn },
): Promise<void> {
  // Treat 404 as already deleted so delete sync stays idempotent.
  await mastodonRequest(config, `/api/v1/statuses/${encodeURIComponent(statusId)}`, {
    method: 'DELETE',
    allow404: true,
    signal: opts?.signal,
    fetchFn: opts?.fetchFn,
    errorLabel: 'Mastodon status deletion failed',
  });
}

export function splitTextForMastodon(text: string, maxChars = MASTODON_DEFAULT_CHAR_LIMIT): string[] {
  const limit = Number.isFinite(maxChars) && maxChars >= 50 ? Math.round(maxChars) : MASTODON_DEFAULT_CHAR_LIMIT;
  return splitText(text, limit, limit * 4);
}

// Mastodon forbids mixing video and photos in one status, and caps photos at 4.
export function groupMediaForMastodon(
  media: MastodonMediaInput[],
  maxMediaPerStatus = MASTODON_MAX_MEDIA_PER_STATUS,
): MastodonMediaInput[][] {
  if (media.length === 0) return [];
  const cap = Math.max(1, maxMediaPerStatus);
  const videos = media.filter((m) => m.isVideo || m.mimeType.toLowerCase().startsWith('video/'));
  const images = media.filter((m) => !m.isVideo && !m.mimeType.toLowerCase().startsWith('video/'));

  const groups: MastodonMediaInput[][] = videos.map((v) => [v]);
  for (let i = 0; i < images.length; i += cap) {
    groups.push(images.slice(i, i + cap));
  }
  return groups;
}

export function composeMastodonText(
  input: Pick<MastodonPostInput, 'text' | 'quoteUrl' | 'quoteAuthor' | 'quoteText'>,
): string {
  const base = input.text.trim();
  const quoteUrl = input.quoteUrl?.trim();
  if (!quoteUrl || base.includes(quoteUrl)) return base;

  const header = input.quoteAuthor ? `QT @${input.quoteAuthor.replace(/^@/, '')}:` : 'QT:';
  const snippet = input.quoteText?.trim();
  const quoteBlock = snippet
    ? `${header} "${snippet.slice(0, 140)}${snippet.length > 140 ? '…' : ''}"\n${quoteUrl}`
    : `${header} ${quoteUrl}`;

  return base ? `${base}\n\n${quoteBlock}` : quoteBlock;
}

export async function postTweetToMastodon(
  config: MastodonConfig,
  input: MastodonPostInput,
  fetchFn: MastodonFetchFn = fetch,
): Promise<MastodonPostResult> {
  const limits = await fetchMastodonInstanceLimits(config.instanceUrl, fetchFn, input.signal);
  const maxChars = input.maxChars ?? config.maxChars ?? limits.maxChars;

  const fullText = composeMastodonText(input);
  const chunks = fullText ? splitTextForMastodon(fullText, maxChars) : [''];
  const mediaGroups = groupMediaForMastodon(input.media ?? [], limits.maxMediaAttachments);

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
    if (ids.length > 0) uploadedGroups.push(ids);
  }

  const posts: Array<{ text: string; mediaIds?: string[] }> = chunks.map((chunk, i) => ({
    text: chunk,
    mediaIds: i === 0 ? uploadedGroups[0] : undefined,
  }));
  for (let i = 1; i < uploadedGroups.length; i += 1) {
    posts.push({ text: '', mediaIds: uploadedGroups[i] });
  }

  if (posts.length === 1 && !posts[0]?.text && !posts[0]?.mediaIds?.length) {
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
      { idempotencyKey: `${keyPrefix}-${i}`, signal: input.signal, fetchFn },
    );

    chunkIds.push(created.id);
    if (created.url) chunkUrls.push(created.url);
    replyToId = created.id;

    if (i < posts.length - 1 && chunkGapMs > 0) {
      await new Promise((r) => setTimeout(r, chunkGapMs));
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
