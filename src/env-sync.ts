import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type AccountMapping, getConfig, isConfigUnreadable, saveConfig } from './config-manager.js';
import { buildMastodonTargetKey, normalizeMastodonInstanceUrl, normalizeMastodonVisibility } from './mastodon.js';
import { DATA_DIR } from './storage-paths.js';

const STATE_META_FILE = path.join(DATA_DIR, 'state-meta.json');

// Non-secret sync timestamps stored separately from config.json so ephemeral
// runners (GitHub Actions) remember watermarks, pins, and daily profile syncs
// without ever committing credentials.
interface MappingSyncMeta {
  mirrorFromMs?: number;
  lastProfileSyncAt?: string;
  lastPinnedTweetId?: string;
  lastPinSyncAt?: string;
  bskyDid?: string;
  mastodonHandle?: string;
}

interface StateMeta {
  mirrorFromMsByKey: Record<string, number>;
  syncByKey?: Record<string, MappingSyncMeta>;
}

function loadStateMeta(): StateMeta {
  try {
    if (fs.existsSync(STATE_META_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_META_FILE, 'utf8')) as Partial<StateMeta>;
      if (parsed && typeof parsed === 'object') {
        return {
          mirrorFromMsByKey: parsed.mirrorFromMsByKey ? { ...parsed.mirrorFromMsByKey } : {},
          syncByKey: parsed.syncByKey ? { ...parsed.syncByKey } : {},
        };
      }
    }
  } catch {
    // ignore corrupt meta file
  }
  return { mirrorFromMsByKey: {}, syncByKey: {} };
}

function writeStateMeta(meta: StateMeta): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STATE_META_FILE, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  } catch (err) {
    console.warn(`⚠️ Failed to write state-meta.json: ${(err as Error).message}`);
  }
}

/**
 * Snapshot non-secret sync metadata from current mappings into data/state-meta.json.
 * Call before exiting one-shot runs so the next GitHub Actions run doesn't re-pin
 * the same tweet or re-run daily profile sync on every check.
 */
export function saveStateMetaFromConfig(): void {
  const config = getConfig();
  if (isConfigUnreadable() || config.mappings.length === 0) return;

  const meta = loadStateMeta();
  meta.syncByKey ??= {};
  let changed = false;

  for (const mapping of config.mappings) {
    const key = mapping.bskyIdentifier.toLowerCase();
    const prev = meta.syncByKey[key] ?? {};
    const next: MappingSyncMeta = {
      ...(mapping.mirrorFromMs ? { mirrorFromMs: mapping.mirrorFromMs } : {}),
      ...(mapping.lastProfileSyncAt ? { lastProfileSyncAt: mapping.lastProfileSyncAt } : {}),
      ...(mapping.lastPinnedTweetId ? { lastPinnedTweetId: mapping.lastPinnedTweetId } : {}),
      ...(mapping.lastPinSyncAt ? { lastPinSyncAt: mapping.lastPinSyncAt } : {}),
      ...(mapping.bskyDid ? { bskyDid: mapping.bskyDid } : {}),
      ...(mapping.mastodonHandle ? { mastodonHandle: mapping.mastodonHandle } : {}),
    };

    if (mapping.mirrorFromMs && meta.mirrorFromMsByKey[key] !== mapping.mirrorFromMs) {
      meta.mirrorFromMsByKey[key] = mapping.mirrorFromMs;
      changed = true;
    }
    if (JSON.stringify(prev) !== JSON.stringify(next)) {
      meta.syncByKey[key] = next;
      changed = true;
    }
  }

  if (changed) writeStateMeta(meta);
}

function parseBoolEnv(value: string | undefined): boolean | undefined {
  const cleaned = value?.trim().toLowerCase();
  if (!cleaned) return undefined;
  if (['1', 'true', 'yes', 'on'].includes(cleaned)) return true;
  if (['0', 'false', 'no', 'off'].includes(cleaned)) return false;
  return undefined;
}

function parseUsernames(raw: string | string[] | undefined): string[] {
  const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const clean = String(item).trim().replace(/^@/, '').toLowerCase();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

interface EnvMappingSpec {
  id?: string;
  twitterUsernames?: string[] | string;
  twitterUsername?: string;
  bskyIdentifier?: string;
  bskyPassword?: string;
  bskyServiceUrl?: string;
  bskyEnabled?: boolean;
  mastodonInstanceUrl?: string;
  mastodonAccessToken?: string;
  mastodonHandle?: string;
  mastodonEnabled?: boolean;
  mastodonVisibility?: string;
  mastodonMaxChars?: number;
  mirrorOnlyNew?: boolean;
  mirrorRetweets?: boolean;
  mirrorRepliesToMirrors?: boolean;
  syncDeletes?: boolean;
  enabled?: boolean;
}

export interface EnvSyncSummary {
  applied: boolean;
  twitterUpdated: boolean;
  mappingsUpserted: number;
}

function collectMappingSpecs(env: NodeJS.ProcessEnv): EnvMappingSpec[] {
  const specs: EnvMappingSpec[] = [];

  if (env.CROSSPOST_MAPPINGS_JSON?.trim()) {
    try {
      const parsed = JSON.parse(env.CROSSPOST_MAPPINGS_JSON.trim());
      const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : [];
      for (const entry of list) {
        if (entry && typeof entry === 'object') specs.push(entry as EnvMappingSpec);
      }
    } catch (err) {
      console.error(`❌ Failed to parse CROSSPOST_MAPPINGS_JSON: ${(err as Error).message}`);
    }
  }

  const usernames = parseUsernames(env.TWITTER_TARGET_USERNAME || env.TWITTER_USERNAMES);
  const bskyId = env.BLUESKY_IDENTIFIER?.trim();
  const bskyPw = env.BLUESKY_PASSWORD?.trim();
  const mastoUrl = normalizeMastodonInstanceUrl(env.MASTODON_INSTANCE_URL);
  const mastoToken = env.MASTODON_ACCESS_TOKEN?.trim();

  if (usernames.length > 0 && ((bskyId && bskyPw) || (mastoUrl && mastoToken))) {
    const maxChars = Number(env.MASTODON_MAX_CHARS);
    specs.push({
      twitterUsernames: usernames,
      bskyIdentifier: bskyId,
      bskyPassword: bskyPw,
      bskyServiceUrl: env.BLUESKY_SERVICE_URL?.trim() || 'https://bsky.social',
      bskyEnabled: Boolean(bskyId && bskyPw),
      mastodonInstanceUrl: mastoUrl,
      mastodonAccessToken: mastoToken,
      mastodonHandle: env.MASTODON_HANDLE?.trim(),
      mastodonEnabled: Boolean(mastoUrl && mastoToken),
      mastodonVisibility: env.MASTODON_VISIBILITY?.trim(),
      mastodonMaxChars: Number.isFinite(maxChars) && maxChars >= 50 ? Math.round(maxChars) : undefined,
      mirrorOnlyNew: parseBoolEnv(env.MIRROR_ONLY_NEW),
      mirrorRetweets: parseBoolEnv(env.MIRROR_RETWEETS),
      mirrorRepliesToMirrors: parseBoolEnv(env.MIRROR_REPLIES),
      syncDeletes: parseBoolEnv(env.SYNC_DELETES),
    });
  }

  return specs;
}

/**
 * Merge environment variables / GitHub Actions Secrets into config.json.
 * Existing dashboard mappings are preserved; env-supplied credentials are upserted.
 */
export function syncConfigFromEnv(env: NodeJS.ProcessEnv = process.env): EnvSyncSummary {
  const config = getConfig();
  if (isConfigUnreadable()) {
    return { applied: false, twitterUpdated: false, mappingsUpserted: 0 };
  }

  let changed = false;
  let twitterUpdated = false;
  let mappingsUpserted = 0;

  const authToken = env.TWITTER_AUTH_TOKEN?.trim();
  const ct0 = env.TWITTER_CT0?.trim();
  if (authToken && ct0 && (config.twitter.authToken !== authToken || config.twitter.ct0 !== ct0)) {
    config.twitter.authToken = authToken;
    config.twitter.ct0 = ct0;
    twitterUpdated = true;
    changed = true;
  }

  const backupAuth = env.TWITTER_BACKUP_AUTH_TOKEN?.trim();
  const backupCt0 = env.TWITTER_BACKUP_CT0?.trim();
  if (
    backupAuth &&
    backupCt0 &&
    (config.twitter.backupAuthToken !== backupAuth || config.twitter.backupCt0 !== backupCt0)
  ) {
    config.twitter.backupAuthToken = backupAuth;
    config.twitter.backupCt0 = backupCt0;
    twitterUpdated = true;
    changed = true;
  }

  const interval = Number(env.CHECK_INTERVAL_MINUTES);
  if (Number.isFinite(interval) && interval >= 1 && config.checkIntervalMinutes !== Math.round(interval)) {
    config.checkIntervalMinutes = Math.round(interval);
    changed = true;
  }

  const geminiKey = env.GEMINI_API_KEY?.trim();
  if (geminiKey && config.geminiApiKey !== geminiKey) {
    config.geminiApiKey = geminiKey;
    changed = true;
  }

  const aiProvider = env.AI_PROVIDER?.trim().toLowerCase();
  const aiApiKey = env.AI_API_KEY?.trim() || env.OPENAI_API_KEY?.trim() || env.ANTHROPIC_API_KEY?.trim();
  if (aiProvider === 'gemini' || aiProvider === 'openai' || aiProvider === 'anthropic' || aiProvider === 'custom') {
    config.ai = {
      provider: aiProvider,
      ...(aiApiKey || geminiKey ? { apiKey: aiApiKey || geminiKey } : {}),
      ...(env.AI_MODEL?.trim() ? { model: env.AI_MODEL.trim() } : {}),
      ...(env.AI_BASE_URL?.trim() ? { baseUrl: env.AI_BASE_URL.trim() } : {}),
    };
    changed = true;
  }

  const specs = collectMappingSpecs(env);
  if (specs.length > 0) {
    const meta = loadStateMeta();
    meta.syncByKey ??= {};
    let metaChanged = false;
    const defaultOnlyNew = parseBoolEnv(env.MIRROR_ONLY_NEW) ?? false;

    for (const spec of specs) {
      const twitterUsernames = parseUsernames(spec.twitterUsernames ?? spec.twitterUsername);
      if (twitterUsernames.length === 0) continue;

      const mastodonInstanceUrl = normalizeMastodonInstanceUrl(spec.mastodonInstanceUrl);
      const mastodonAccessToken = spec.mastodonAccessToken?.trim();
      const hasMastodon = Boolean(mastodonInstanceUrl && mastodonAccessToken);
      const rawBskyId = spec.bskyIdentifier?.trim().toLowerCase();
      const bskyPassword = spec.bskyPassword?.trim() ?? '';
      const hasBsky = Boolean(rawBskyId && bskyPassword);
      if (!hasBsky && !hasMastodon) continue;

      const key =
        rawBskyId ||
        (mastodonInstanceUrl
          ? buildMastodonTargetKey(mastodonInstanceUrl, spec.mastodonHandle || twitterUsernames[0])
          : '');
      if (!key) continue;

      const existing = config.mappings.find(
        (m) => (spec.id && m.id === spec.id) || m.bskyIdentifier.toLowerCase() === key,
      );
      const savedSync = meta.syncByKey[key];

      const onlyNew = spec.mirrorOnlyNew ?? defaultOnlyNew;
      let mirrorFromMs = existing?.mirrorFromMs ?? savedSync?.mirrorFromMs ?? meta.mirrorFromMsByKey[key];
      if (onlyNew && !mirrorFromMs) {
        mirrorFromMs = Date.now();
        meta.mirrorFromMsByKey[key] = mirrorFromMs;
        meta.syncByKey[key] = { ...savedSync, mirrorFromMs };
        metaChanged = true;
      }

      const visibility = normalizeMastodonVisibility(spec.mastodonVisibility);
      const nextMapping: AccountMapping = {
        ...(existing ?? { id: spec.id?.trim() || randomUUID(), enabled: true }),
        twitterUsernames,
        bskyIdentifier: key,
        bskyPassword: hasBsky ? bskyPassword : (existing?.bskyPassword ?? ''),
        bskyServiceUrl: spec.bskyServiceUrl?.trim() || existing?.bskyServiceUrl || 'https://bsky.social',
        bskyEnabled: spec.bskyEnabled ?? hasBsky,
        ...(mastodonInstanceUrl ? { mastodonInstanceUrl } : {}),
        ...(mastodonAccessToken ? { mastodonAccessToken } : {}),
        ...(spec.mastodonHandle?.trim() || savedSync?.mastodonHandle
          ? { mastodonHandle: spec.mastodonHandle?.trim() || savedSync?.mastodonHandle }
          : {}),
        mastodonEnabled: spec.mastodonEnabled ?? hasMastodon,
        ...(visibility ? { mastodonVisibility: visibility } : {}),
        ...(spec.mastodonMaxChars ? { mastodonMaxChars: spec.mastodonMaxChars } : {}),
        ...(spec.mirrorRetweets !== undefined ? { mirrorRetweets: spec.mirrorRetweets } : {}),
        ...(spec.mirrorRepliesToMirrors !== undefined ? { mirrorRepliesToMirrors: spec.mirrorRepliesToMirrors } : {}),
        ...(spec.syncDeletes !== undefined ? { syncDeletes: spec.syncDeletes } : {}),
        ...(mirrorFromMs ? { mirrorFromMs } : {}),
        ...(existing?.lastProfileSyncAt || savedSync?.lastProfileSyncAt
          ? { lastProfileSyncAt: existing?.lastProfileSyncAt || savedSync?.lastProfileSyncAt }
          : {}),
        ...(existing?.lastPinnedTweetId || savedSync?.lastPinnedTweetId
          ? { lastPinnedTweetId: existing?.lastPinnedTweetId || savedSync?.lastPinnedTweetId }
          : {}),
        ...(existing?.lastPinSyncAt || savedSync?.lastPinSyncAt
          ? { lastPinSyncAt: existing?.lastPinSyncAt || savedSync?.lastPinSyncAt }
          : {}),
        ...(existing?.bskyDid || savedSync?.bskyDid ? { bskyDid: existing?.bskyDid || savedSync?.bskyDid } : {}),
        enabled: spec.enabled ?? existing?.enabled ?? true,
      };

      if (existing) {
        config.mappings[config.mappings.indexOf(existing)] = nextMapping;
      } else {
        config.mappings.push(nextMapping);
      }
      mappingsUpserted += 1;
      changed = true;
    }

    if (metaChanged) writeStateMeta(meta);
  }

  if (changed) saveConfig(config);
  return { applied: changed, twitterUpdated, mappingsUpserted };
}
