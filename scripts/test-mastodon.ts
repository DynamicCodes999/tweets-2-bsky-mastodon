// Offline end-to-end tests for Mastodon cross-posting, dual Bluesky+Mastodon
// publishing, Mastodon-only mode, delete sync, and headless env/Secrets sync.
// Runs with zero network calls against a temporary DATA_DIR.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'x2bm-mastodon-test-'));
process.env.TWEETS2BSKY_DATA_DIR = tempDir;
process.env.TWEETS2BSKY_NO_AUTOSTART = '1';
process.env.POST_PACING_MIN_MS = '0';
process.env.POST_PACING_MAX_MS = '0';
process.env.THREAD_CHUNK_GAP_MS = '0';

const {
  buildMastodonTargetKey,
  clearMastodonInstanceCache,
  composeMastodonText,
  deleteMastodonStatus,
  fetchMastodonInstanceLimits,
  formatMastodonHandle,
  groupMediaForMastodon,
  normalizeMastodonInstanceUrl,
  postTweetToMastodon,
  reblogMastodonStatus,
  splitTextForMastodon,
  uploadMediaToMastodon,
  verifyMastodonCredentials,
} = await import('../src/mastodon.js');
const { getConfig, isBskyTargetEnabled, isMastodonTargetEnabled, saveConfig } = await import(
  '../src/config-manager.js'
);
const { dbService } = await import('../src/db.js');
const { syncDeletesForAccount } = await import('../src/delete-sync.js');
const { saveStateMetaFromConfig, syncConfigFromEnv } = await import('../src/env-sync.js');
const { processTweets } = await import('../src/index.js');

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

console.log('🧪 Running Mastodon, dual-posting, and headless env-sync offline tests...');

// 1. Normalization & helpers
await test('normalizes Mastodon instance URLs and handles', () => {
  assert.equal(normalizeMastodonInstanceUrl('mastodon.social/'), 'https://mastodon.social');
  assert.equal(normalizeMastodonInstanceUrl('https://Hachyderm.io///'), 'https://hachyderm.io');
  assert.equal(normalizeMastodonInstanceUrl('   '), undefined);
  assert.equal(formatMastodonHandle('@alice', 'https://mastodon.social'), '@alice@mastodon.social');
  assert.equal(
    buildMastodonTargetKey('https://mastodon.social', '@alice@mastodon.social'),
    'mastodon:mastodon.social/alice',
  );
});

// 2. Instance limits discovery & large-instance splitting
await test('discovers instance character limit and splits long Mastodon threads cleanly', async () => {
  clearMastodonInstanceCache();
  let calls = 0;
  const mockFetch = async (input: string | URL | Request) => {
    calls += 1;
    const url = String(input);
    if (url.endsWith('/api/v2/instance')) {
      return new Response(
        JSON.stringify({
          configuration: {
            statuses: { max_characters: 1200, max_media_attachments: 4 },
            media_attachments: { description_limit: 1500 },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const limits = await fetchMastodonInstanceLimits('https://big.instance', mockFetch);
  assert.equal(limits.maxChars, 1200);
  // Cached on second call
  const limitsAgain = await fetchMastodonInstanceLimits('https://big.instance', mockFetch);
  assert.equal(limitsAgain.maxChars, 1200);
  assert.equal(calls, 1);

  // Verify 1100-char text stays in a single Mastodon chunk on a 1200-char instance,
  // even with multi-byte emoji that would exceed Bluesky's 3000-byte cap!
  const emojiHeavy = '🚀 '.repeat(400).trim(); // 1200 graphemes? ~1199 chars, > 2000 bytes
  const chunks = splitTextForMastodon(emojiHeavy, 1200);
  assert.equal(chunks.length, 1);

  // Standard 500-char Mastodon splits a 900-char post into 2 chunks
  const longText = `${'Hello fediverse world! '.repeat(22)}\n\n${'Second paragraph here. '.repeat(18)}`;
  const stdChunks = splitTextForMastodon(longText, 500);
  assert.equal(stdChunks.length, 2);
  assert.ok(stdChunks.every((c) => c.length <= 500));
});

// 3. Media grouping rules
await test('groups Mastodon media separating videos from photos and capping at 4 images', () => {
  const img = (n: number) => ({ buffer: Buffer.from(`img${n}`), mimeType: 'image/jpeg', isVideo: false });
  const vid = { buffer: Buffer.from('vid'), mimeType: 'video/mp4', isVideo: true };
  const groups = groupMediaForMastodon([img(1), img(2), vid, img(3), img(4), img(5)], 4);
  // Video in its own group, then 4 images, then 1 overflow image
  assert.equal(groups.length, 3);
  assert.equal(groups[0]?.length, 1);
  assert.equal(groups[0]?.[0]?.isVideo, true);
  assert.equal(groups[1]?.length, 4);
  assert.equal(groups[2]?.length, 1);
});

// 4. Credential verification, async 202 video upload polling, & idempotent status posting
await test('verifies credentials, polls async 202 media uploads, and posts threaded statuses with Idempotency-Key', async () => {
  clearMastodonInstanceCache();
  let mediaPollCount = 0;
  const postedStatuses: Array<{ body: Record<string, any>; idempotencyKey: string | null }> = [];
  let statusCounter = 100;

  const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    const headers = new Headers(init?.headers);

    if (url.endsWith('/api/v1/accounts/verify_credentials')) {
      assert.equal(headers.get('Authorization'), 'Bearer secret-masto-token');
      return new Response(
        JSON.stringify({
          id: '42',
          username: 'alice',
          acct: 'alice',
          display_name: 'Alice',
          url: 'https://m.test/@alice',
        }),
        { status: 200 },
      );
    }
    if (url.endsWith('/api/v2/instance')) {
      return new Response(JSON.stringify({ configuration: { statuses: { max_characters: 500 } } }), { status: 200 });
    }
    if (url.endsWith('/api/v2/media') && method === 'POST') {
      return new Response(JSON.stringify({ id: 'media-1', url: null }), { status: 202 });
    }
    if (url.endsWith('/api/v1/media/media-1') && method === 'GET') {
      mediaPollCount += 1;
      if (mediaPollCount === 1) return new Response('', { status: 206 });
      return new Response(JSON.stringify({ id: 'media-1', url: 'https://m.test/media/1.mp4' }), { status: 200 });
    }
    if (url.endsWith('/api/v1/statuses') && method === 'POST') {
      statusCounter += 1;
      const body = JSON.parse(String(init?.body || '{}'));
      postedStatuses.push({ body, idempotencyKey: headers.get('Idempotency-Key') });
      return new Response(
        JSON.stringify({ id: String(statusCounter), url: `https://m.test/@alice/${statusCounter}` }),
        { status: 200 },
      );
    }
    if (url.endsWith('/api/v1/statuses/101/reblog') && method === 'POST') {
      return new Response(JSON.stringify({ id: '999', url: 'https://m.test/@alice/999' }), { status: 200 });
    }
    if (url.includes('/api/v1/statuses/') && method === 'DELETE') {
      return new Response('', { status: url.endsWith('/404') ? 404 : 200 });
    }
    return new Response('unexpected', { status: 500 });
  };

  const verified = await verifyMastodonCredentials(
    { instanceUrl: 'https://m.test', accessToken: 'secret-masto-token' },
    mockFetch,
  );
  assert.equal(verified.handle, '@alice@m.test');

  const uploaded = await uploadMediaToMastodon(
    { instanceUrl: 'https://m.test', accessToken: 'secret-masto-token' },
    { buffer: Buffer.from('mp4bytes'), mimeType: 'video/mp4', altText: 'A demo clip', isVideo: true },
    { pollIntervalMs: 1, pollTimeoutMs: 5000, fetchFn: mockFetch },
  );
  assert.equal(uploaded.id, 'media-1');
  assert.equal(mediaPollCount, 2);

  const result = await postTweetToMastodon(
    { instanceUrl: 'https://m.test', accessToken: 'secret-masto-token', visibility: 'unlisted' },
    {
      twitterId: '9001',
      mappingId: 'map-1',
      text: `${'Alpha beta gamma delta. '.repeat(26)}End.`,
      media: [{ buffer: Buffer.from('mp4bytes'), mimeType: 'video/mp4', isVideo: true }],
      sensitive: true,
      language: 'en',
      quoteUrl: 'https://x.com/bob/status/123',
      quoteAuthor: 'bob',
      quoteText: 'Quoted thought',
      chunkGapMs: 0,
      mediaPollIntervalMs: 1,
    },
    mockFetch,
  );

  assert.equal(result.chunks, 2);
  assert.equal(result.statusId, '101');
  assert.equal(result.tailId, '102');
  assert.equal(postedStatuses.length, 2);
  assert.equal(postedStatuses[0]?.idempotencyKey, 'x2m-map-1-9001-0');
  assert.equal(postedStatuses[1]?.idempotencyKey, 'x2m-map-1-9001-1');
  assert.equal(postedStatuses[0]?.body.visibility, 'unlisted');
  assert.equal(postedStatuses[0]?.body.sensitive, true);
  assert.equal(postedStatuses[0]?.body.language, 'en');
  assert.deepEqual(postedStatuses[0]?.body.media_ids, ['media-1']);
  assert.equal(postedStatuses[1]?.body.in_reply_to_id, '101');

  const reblog = await reblogMastodonStatus(
    { instanceUrl: 'https://m.test', accessToken: 'secret-masto-token' },
    '101',
    { fetchFn: mockFetch },
  );
  assert.equal(reblog.id, '999');

  await deleteMastodonStatus({ instanceUrl: 'https://m.test', accessToken: 'secret-masto-token' }, '101', {
    fetchFn: mockFetch,
  });
  await deleteMastodonStatus({ instanceUrl: 'https://m.test', accessToken: 'secret-masto-token' }, '404', {
    fetchFn: mockFetch,
  });
});

// 5. Dual-target processTweets (Bluesky + Mastodon simultaneously)
await test('processTweets posts to BOTH Bluesky and Mastodon and saves both IDs in SQLite', async () => {
  clearMastodonInstanceCache();
  const bskyPosts: any[] = [];
  const mastodonPosts: any[] = [];
  let bskySeq = 1;
  let mastoSeq = 500;

  const mockAgent = {
    session: { did: 'did:plc:dualtest' },
    post: async (record: any) => {
      bskyPosts.push(record);
      return { uri: `at://did:plc:dualtest/app.bsky.feed.post/${bskySeq++}`, cid: `cid-${bskySeq}` };
    },
    com: { atproto: { identity: { resolveHandle: async () => ({ data: { did: 'did:plc:dualtest' } }) } } },
  } as any;

  const mockMastodonFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/api/v2/instance')) {
      return new Response(JSON.stringify({ configuration: { statuses: { max_characters: 500 } } }), { status: 200 });
    }
    if (url.endsWith('/api/v1/statuses')) {
      const body = JSON.parse(String(init?.body || '{}'));
      mastodonPosts.push(body);
      const id = String(++mastoSeq);
      return new Response(JSON.stringify({ id, url: `https://dual.test/@bot/${id}` }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  await processTweets(
    mockAgent,
    'dualuser',
    'dual.bsky.social',
    [
      {
        id_str: '2001',
        full_text: 'Hello to both Bluesky and Mastodon!',
        created_at: new Date().toISOString(),
        user: { screen_name: 'dualuser' },
        lang: 'en',
      },
    ],
    false,
    undefined,
    undefined,
    'test-dual',
    {
      quiet: true,
      mastodon: { instanceUrl: 'https://dual.test', accessToken: 'tok', visibility: 'public' },
      mastodonFetch: mockMastodonFetch,
    },
  );

  assert.equal(bskyPosts.length, 1);
  assert.equal(mastodonPosts.length, 1);
  assert.equal(mastodonPosts[0].status, 'Hello to both Bluesky and Mastodon!');

  const saved = dbService.getTweet('2001', 'dual.bsky.social');
  assert.ok(saved);
  assert.equal(saved.status, 'migrated');
  assert.ok(saved.bsky_uri?.startsWith('at://did:plc:dualtest/'));
  assert.equal(saved.mastodon_status_id, '501');
  assert.equal(saved.mastodon_url, 'https://dual.test/@bot/501');
  assert.equal(saved.mastodon_status, 'migrated');
});

// 6. Mastodon-only mode (agent = null) with self-thread reply chaining
await test('processTweets supports Mastodon-only mode (agent=null) and chains replies via mastodonTailId', async () => {
  clearMastodonInstanceCache();
  const mastodonPosts: any[] = [];
  let mastoSeq = 700;

  const mockMastodonFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/api/v2/instance')) {
      return new Response(JSON.stringify({ configuration: { statuses: { max_characters: 500 } } }), { status: 200 });
    }
    if (url.endsWith('/api/v1/statuses')) {
      const body = JSON.parse(String(init?.body || '{}'));
      mastodonPosts.push(body);
      const id = String(++mastoSeq);
      return new Response(JSON.stringify({ id, url: `https://solo.test/@bot/${id}` }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const targetKey = buildMastodonTargetKey('https://solo.test', 'bot');
  // Timeline order is newest-first; processTweets reverses internally.
  await processTweets(
    null,
    'solouser',
    targetKey,
    [
      {
        id_str: '3002',
        full_text: 'Part 2 of thread on Mastodon only',
        in_reply_to_status_id_str: '3001',
        created_at: new Date().toISOString(),
        user: { screen_name: 'solouser' },
      },
      {
        id_str: '3001',
        full_text: 'Part 1 of thread on Mastodon only',
        created_at: new Date().toISOString(),
        user: { screen_name: 'solouser' },
      },
    ],
    false,
    undefined,
    undefined,
    'test-solo',
    {
      quiet: true,
      mastodon: { instanceUrl: 'https://solo.test', accessToken: 'tok', visibility: 'public' },
      mastodonFetch: mockMastodonFetch,
    },
  );

  assert.equal(mastodonPosts.length, 2);
  assert.equal(mastodonPosts[0].status, 'Part 1 of thread on Mastodon only');
  assert.equal(mastodonPosts[0].in_reply_to_id, undefined);
  assert.equal(mastodonPosts[1].status, 'Part 2 of thread on Mastodon only');
  assert.equal(mastodonPosts[1].in_reply_to_id, '701');

  const saved2 = dbService.getTweet('3002', targetKey);
  assert.ok(saved2);
  assert.equal(saved2.bsky_uri, null);
  assert.equal(saved2.mastodon_status_id, '702');
});

// 7. Delete sync removes both Bluesky URIs and Mastodon chunk IDs
await test('delete-sync removes both Bluesky posts and Mastodon statuses', async () => {
  const deletedBsky: string[] = [];
  const deletedMasto: string[] = [];
  let misses = 1;
  const firstMissAt = 1000;

  const result = await syncDeletesForAccount(
    [
      {
        twitter_id: '555',
        bsky_uri: 'at://did:plc:x/app.bsky.feed.post/1',
        mastodon_status_id: 'm-1',
        mastodon_chunk_ids: JSON.stringify(['m-1', 'm-2']),
      },
    ],
    {
      check: async () => 'missing',
      recordPresent: () => undefined,
      recordInconclusive: () => undefined,
      recordMissing: () => ({ misses: ++misses, since: firstMissAt }),
      deletePost: async (uri) => {
        deletedBsky.push(uri);
      },
      deleteMastodonPost: async (id) => {
        deletedMasto.push(id);
      },
      markDeleted: () => undefined,
      log: () => undefined,
      now: () => firstMissAt + 7 * 60 * 60 * 1000,
    },
  );

  assert.equal(result.deleted, 1);
  assert.deepEqual(deletedBsky, ['at://did:plc:x/app.bsky.feed.post/1']);
  assert.deepEqual(deletedMasto, ['m-1', 'm-2']);
});

// 8. Headless env / GitHub Secrets bootstrap (single + Mastodon-only + multi-mapping JSON)
await test('syncConfigFromEnv bootstraps Bluesky+Mastodon and Mastodon-only mappings from env vars', () => {
  const res1 = syncConfigFromEnv({
    TWITTER_AUTH_TOKEN: 'tok_a',
    TWITTER_CT0: 'ct0_a',
    TWITTER_TARGET_USERNAME: 'newsbot',
    BLUESKY_IDENTIFIER: 'news.bsky.social',
    BLUESKY_PASSWORD: 'app-password-1',
    MASTODON_INSTANCE_URL: 'https://mastodon.social',
    MASTODON_ACCESS_TOKEN: 'masto-token-1',
    MASTODON_VISIBILITY: 'unlisted',
    MIRROR_ONLY_NEW: '1',
  });
  assert.equal(res1.applied, true);
  assert.equal(res1.twitterUpdated, true);
  assert.equal(res1.mappingsUpserted, 1);

  const cfg1 = getConfig();
  assert.equal(cfg1.twitter.authToken, 'tok_a');
  const dual = cfg1.mappings.find((m) => m.bskyIdentifier === 'news.bsky.social');
  assert.ok(dual);
  assert.equal(isBskyTargetEnabled(dual), true);
  assert.equal(isMastodonTargetEnabled(dual), true);
  assert.equal(dual.mastodonVisibility, 'unlisted');
  assert.ok(typeof dual.mirrorFromMs === 'number' && dual.mirrorFromMs > 0);

  // Multi-mapping JSON with a Mastodon-only mapping
  const res2 = syncConfigFromEnv({
    CROSSPOST_MAPPINGS_JSON: JSON.stringify([
      {
        twitterUsernames: ['fedibot'],
        mastodonInstanceUrl: 'https://hachyderm.io',
        mastodonAccessToken: 'masto-token-2',
        mastodonHandle: '@fedibot@hachyderm.io',
        mirrorOnlyNew: true,
      },
    ]),
  });
  assert.equal(res2.applied, true);
  const cfg2 = getConfig();
  const mastoOnly = cfg2.mappings.find((m) => m.bskyIdentifier === 'mastodon:hachyderm.io/fedibot');
  assert.ok(mastoOnly);
  assert.equal(isBskyTargetEnabled(mastoOnly), false);
  assert.equal(isMastodonTargetEnabled(mastoOnly), true);

  // Quote composition helper sanity check
  const composed = composeMastodonText({
    text: 'Check this out',
    quoteAuthor: '@someone',
    quoteText: 'Original text',
    quoteUrl: 'https://x.com/someone/status/1',
  });
  assert.ok(composed.includes('QT @someone:'));
  assert.ok(composed.includes('https://x.com/someone/status/1'));
});

// Verify non-secret sync metadata survives ephemeral config.json wipes (GitHub Actions)
await test('saveStateMetaFromConfig preserves profile & pin sync state across config resets', () => {
  const cfg = getConfig();
  const dual = cfg.mappings.find((m) => m.bskyIdentifier === 'news.bsky.social');
  assert.ok(dual);
  dual.lastProfileSyncAt = '2026-12-21T12:00:00.000Z';
  dual.lastPinnedTweetId = '987654321';
  dual.bskyDid = 'did:plc:test123';
  saveConfig(cfg);
  saveStateMetaFromConfig();

  // Simulate ephemeral runner wipe: delete config.json, then re-bootstrap from env
  fs.rmSync(path.join(tempDir, 'config.json'), { force: true });
  fs.rmSync(path.join(tempDir, 'config.json.bak'), { force: true });

  syncConfigFromEnv({
    TWITTER_AUTH_TOKEN: 'tok_a',
    TWITTER_CT0: 'ct0_a',
    TWITTER_TARGET_USERNAME: 'newsbot',
    BLUESKY_IDENTIFIER: 'news.bsky.social',
    BLUESKY_PASSWORD: 'app-password-1',
    MASTODON_INSTANCE_URL: 'https://mastodon.social',
    MASTODON_ACCESS_TOKEN: 'masto-token-1',
    MIRROR_ONLY_NEW: '1',
  });

  const restored = getConfig().mappings.find((m) => m.bskyIdentifier === 'news.bsky.social');
  assert.ok(restored);
  assert.equal(restored.lastProfileSyncAt, '2026-12-21T12:00:00.000Z');
  assert.equal(restored.lastPinnedTweetId, '987654321');
  assert.equal(restored.bskyDid, 'did:plc:test123');
});

// Verify WAL checkpoint works cleanly (used before GitHub Actions commits SQLite)
await test('dbService.checkpointWal flushes cleanly', () => {
  dbService.checkpointWal();
});

fs.rmSync(tempDir, { recursive: true, force: true });
console.log(`✅ All ${passed} Mastodon & autonomous cross-posting tests passed!`);
