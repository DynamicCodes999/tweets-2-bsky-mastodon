// ============================================================================
// Environment & GitHub Secrets Bootstrap
//
// Lets the cross-poster run completely headlessly (e.g. via GitHub Actions
// scheduled cron or a `.env`-driven systemd/launchd service) without ever
// needing to commit `config.json` or use the web UI.
//
// Non-secret runtime metadata (such as `mirrorFromMs` per mapping) is stored
// separately in `data/state-meta.json` so ephemeral runners (like GitHub
// Actions) remember each account's "only new tweets" watermark across runs
// without storing any credentials on the state branch.
// ============================================================================

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type AccountMapping, getConfig, isConfigUnreadable, saveConfig } from './config-manager.js';
import {
  buildMastodonTargetKey,
  normalizeMastodonInstanceUrl,
  normalizeMastodonVisibility,
} from './mastodon.js';
import { DATA_DIR } from './storage-paths.js';

const STATE_META_FILE = path.join(DATA_DIR, 'state-meta.json');

interface StateMeta {
  /** First-seen timestamp per mapping target key, used when MIRROR_ONLY_NEW=1. */
  mirrorFromMsByKey: Record<string, number>;
}

function loadStateMeta(): StateMeta {
  try {
    if (fs.existsSync(STATE_META_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_META_FILE, 'utf8')) as Partial<StateMeta>;
      if (parsed && typeof parsed === 'object' && parsed.mirrorFromMsByKey) {
        return { mirrorFromMsByKey: { ...parsed.mirrorFromMsByKey } };
      }
    }
  } catch {
    // ignore corrupt meta file
  }
  return { mirrorFromMsByKey: {} };
}

function saveStateMeta(meta: StateMeta): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(STATE_META_FILE, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  } catch (err) {
    console.warn(`⚠️ Failed to write state-meta.json: ${(err as Error).message}`);
  }
}

function parseBoolEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (['1', 'true', 'yes', 'on'].includes(trimmed)) return true;
  if (['0', 'false', 'no', 'off'].includes(trimmed)) return false;
  return undefined;
}

function parseUsernames(raw: string | string[] | undefined): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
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

/**
 * Synchronize environment variables / GitHub Actions Secrets into `config.json`.
 * Safe to call on every boot: existing dashboard-created mappings are preserved,
 * and credentials supplied via env vars are upserted cleanly.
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
  const backupAuthToken = env.TWITTER_BACKUP_AUTH_TOKEN?.trim();
  const backupCt0 = env.TWITTER_BACKUP_CT0?.trim();

  if (authToken && ct0) {
    if (config.twitter.authToken !== authToken || config.twitter.ct0 !== ct0) {
      config.twitter.authToken = authToken;
      config.twitter.ct0 = ct0;
      twitterUpdated = true;
      changed = true;
    }
  }
  if (backupAuthToken && backupCt0) {
    if (config.twitter.backupAuthToken !== backupAuthToken || config.twitter.backupCt0 !== backupCt0) {
      config.twitter.backupAuthToken = backupAuthToken;
      config.twitter.backupCt0 = backupCt0;
      twitterUpdated = true;
      changed = true;
    }
  }

  const intervalRaw = Number(env.CHECK_INTERVAL_MINUTES);
  if (Number.isFinite(intervalRaw) && intervalRaw >= 1) {
    const rounded = Math.round(intervalRaw);
    if (config.checkIntervalMinutes !== rounded) {
      config.checkIntervalMinutes = rounded;
      changed = true;
    }
  }

  // AI alt-text configuration
  const geminiKey = env.GEMINI_API_KEY?.trim();
  const aiProvider = env.AI_PROVIDER?.trim().toLowerCase();
  const aiApiKey = env.AI_API_KEY?.trim() || env.OPENAI_API_KEY?.trim() || env.ANTHROPIC_API_KEY?.trim();
  if (geminiKey && config.geminiApiKey !== geminiKey) {
    config.geminiApiKey = geminiKey;
    changed = true;
  }
  if (aiProvider === 'gemini' || aiProvider === 'openai' || aiProvider === 'anthropic' || aiProvider === 'custom') {
    config.ai = {
      provider: aiProvider,
      ...(aiApiKey ? { apiKey: aiApiKey } : geminiKey ? { apiKey: geminiKey } : {}),
      ...(env.AI_MODEL?.trim() ? { model: env.AI_MODEL.trim() } : {}),
      ...(env.AI_BASE_URL?.trim() ? { baseUrl: env.AI_BASE_URL.trim() } : {}),
    };
    changed = true;
  }

  // Gather mapping specs from CROSSPOST_MAPPINGS_JSON and/or single-mapping env vars
  const specs: EnvMappingSpec[] = [];

  if (env.CROSSPOST_MAPPINGS_JSON?.trim()) {
    try {
      const parsed = JSON.parse(env.CROSSPOST_MAPPINGS_JSON.trim());
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (entry && typeof entry === 'object') {
            specs.push(entry as EnvMappingSpec);
          }
        }
      } else if (parsed && typeof parsed === 'object') {
        specs.push(parsed as EnvMappingSpec);
      }
    } catch (err) {
      console.error(`❌ Failed to parse CROSSPOST_MAPPINGS_JSON: ${(err as Error).message}`);
    }
  }

  const singleUsernames = parseUsernames(env.TWITTER_TARGET_USERNAME || env.TWITTER_USERNAMES);
  const singleBskyId = env.BLUESKY_IDENTIFIER?.trim();
  const singleBskyPw = env.BLUESKY_PASSWORD?.trim();
  const singleMastoUrl = normalizeMastodonInstanceUrl(env.MASTODON_INSTANCE_URL);
  const singleMastoToken = env.MASTODON_ACCESS_TOKEN?.trim();

  if (singleUsernames.length > 0 && ((singleBskyId && singleBskyPw) || (singleMastoUrl && singleMastoToken))) {
    const maxCharsNum = Number(env.MASTODON_MAX_CHARS);
    specs.push({
      twitterUsernames: singleUsernames,
      bskyIdentifier: singleBskyId,
      bskyPassword: singleBskyPw,
      bskyServiceUrl: env.BLUESKY_SERVICE_URL?.trim() || 'https://bsky.social',
      bskyEnabled: Boolean(singleBskyId && singleBskyPw),
      mastodonInstanceUrl: singleMastoUrl,
      mastodonAccessToken: singleMastoToken,
      mastodonHandle: env.MASTODON_HANDLE?.trim(),
      mastodonEnabled: Boolean(singleMastoUrl && singleMastoToken),
      mastodonVisibility: env.MASTODON_VISIBILITY?.trim(),
      mastodonMaxChars: Number.isFinite(maxCharsNum) && maxCharsNum >= 50 ? Math.round(maxCharsNum) : undefined,
      mirrorOnlyNew: parseBoolEnv(env.MIRROR_ONLY_NEW),
      mirrorRetweets: parseBoolEnv(env.MIRROR_RETWEETS),
      mirrorRepliesToMirrors: parseBoolEnv(env.MIRROR_REPLIES),
      syncDeletes: parseBoolEnv(env.SYNC_DELETES),
    });
  }

  if (specs.length > 0) {
    const meta = loadStateMeta();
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

      const canonicalKey =
        rawBskyId ||
        (mastodonInstanceUrl
          ? buildMastodonTargetKey(mastodonInstanceUrl, spec.mastodonHandle || twitterUsernames[0])
          : '');
      if (!canonicalKey) continue;

      const existing = config.mappings.find(
        (m) => (spec.id && m.id === spec.id) || m.bskyIdentifier.toLowerCase() === canonicalKey,
      );

      const onlyNew = spec.mirrorOnlyNew ?? defaultOnlyNew;
      let mirrorFromMs = existing?.mirrorFromMs ?? meta.mirrorFromMsByKey[canonicalKey];
      if (onlyNew && !mirrorFromMs) {
        mirrorFromMs = Date.now();
        meta.mirrorFromMsByKey[canonicalKey] = mirrorFromMs;
        metaChanged = true;
      }

      const visibility = normalizeMastodonVisibility(spec.mastodonVisibility);
      const nextMapping: AccountMapping = {
        ...(existing ?? {
          id: spec.id?.trim() || randomUUID(),
          enabled: true,
        }),
        twitterUsernames,
        bskyIdentifier: canonicalKey,
        bskyPassword: hasBsky ? bskyPassword : existing?.bskyPassword ?? '',
        bskyServiceUrl: spec.bskyServiceUrl?.trim() || existing?.bskyServiceUrl || 'https://bsky.social',
        bskyEnabled: spec.bskyEnabled ?? hasBsky,
        ...(mastodonInstanceUrl ? { mastodonInstanceUrl } : {}),
        ...(mastodonAccessToken ? { mastodonAccessToken } : {}),
        ...(spec.mastodonHandle?.trim() ? { mastodonHandle: spec.mastodonHandle.trim() } : {}),
        mastodonEnabled: spec.mastodonEnabled ?? hasMastodon,
        ...(visibility ? { mastodonVisibility: visibility } : {}),
        ...(spec.mastodonMaxChars ? { mastodonMaxChars: spec.mastodonMaxChars } : {}),
        ...(spec.mirrorRetweets !== undefined ? { mirrorRetweets: spec.mirrorRetweets } : {}),
        ...(spec.mirrorRepliesToMirrors !== undefined ? { mirrorRepliesToMirrors: spec.mirrorRepliesToMirrors } : {}),
        ...(spec.syncDeletes !== undefined ? { syncDeletes: spec.syncDeletes } : {}),
        ...(mirrorFromMs ? { mirrorFromMs } : {}),
        enabled: spec.enabled ?? existing?.enabled ?? true,
      };

      if (existing) {
        const idx = config.mappings.indexOf(existing);
        config.mappings[idx] = nextMapping;
      } else {
        config.mappings.push(nextMapping);
      }
      mappingsUpserted += 1;
      changed = true;
    }

    if (metaChanged) {
      saveStateMeta(meta);
    }
  }

  if (changed) {
    saveConfig(config);
  }

  return { applied: changed, twitterUpdated, mappingsUpserted };
}
