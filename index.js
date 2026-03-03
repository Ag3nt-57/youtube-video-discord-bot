require('dotenv').config();
const https = require('https');

const YOUTUBE_API_KEY     = process.env.YOUTUBE_API_KEY;
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL;
const POLL_INTERVAL_MS    = parseInt(process.env.POLL_INTERVAL_MS || '900000', 10); // 15 min

// Comma-separated channel IDs (UC...) or @handles
const RAW_CHANNELS = (process.env.YOUTUBE_CHANNELS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

if (!DISCORD_WEBHOOK_URL || RAW_CHANNELS.length === 0) {
  console.error('Missing required env vars. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

if (!YOUTUBE_API_KEY && RAW_CHANNELS.some((c) => c.startsWith('@'))) {
  console.error('YOUTUBE_API_KEY is required to resolve @handles.');
  process.exit(1);
}

// ── helpers ─────────────────────────────────────────────────────────────────

function apiRequest(path) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { hostname: 'www.googleapis.com', path, method: 'GET' },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
          catch { resolve({ status: res.statusCode, body: data }); }
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function fetchRss(channelId) {
  return new Promise((resolve, reject) => {
    https.get(
      `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`,
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve(data));
      },
    ).on('error', reject);
  });
}

function webhookRequest(body) {
  const url  = new URL(DISCORD_WEBHOOK_URL);
  const json = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: url.hostname,
        path:     url.pathname + url.search,
        method:   'POST',
        headers: {
          'Content-Type':   'application/json',
          'Content-Length': Buffer.byteLength(json),
        },
      },
      (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
    req.write(json);
    req.end();
  });
}

// ── Channel resolution ───────────────────────────────────────────────────────

async function resolveHandle(handle) {
  const h   = handle.startsWith('@') ? handle.slice(1) : handle;
  const res = await apiRequest(
    `/youtube/v3/channels?part=id,snippet&forHandle=${encodeURIComponent(h)}&key=${YOUTUBE_API_KEY}`,
  );
  if (res.status === 200 && res.body.items?.length > 0) {
    return { id: res.body.items[0].id, name: res.body.items[0].snippet.title };
  }
  throw new Error(`Could not resolve handle ${handle}: ${JSON.stringify(res.body)}`);
}

async function resolveChannelId(id) {
  if (!YOUTUBE_API_KEY) return { id, name: id };
  const res = await apiRequest(
    `/youtube/v3/channels?part=id,snippet&id=${encodeURIComponent(id)}&key=${YOUTUBE_API_KEY}`,
  );
  if (res.status === 200 && res.body.items?.length > 0) {
    return { id, name: res.body.items[0].snippet.title };
  }
  return { id, name: id };
}

async function resolveChannels(rawList) {
  const result = [];
  for (const entry of rawList) {
    try {
      if (entry.startsWith('@')) {
        const ch = await resolveHandle(entry);
        console.log(`Resolved ${entry} → ${ch.id} (${ch.name})`);
        result.push(ch);
      } else {
        result.push(await resolveChannelId(entry));
      }
    } catch (e) {
      console.warn(`Skipping ${entry}: ${e.message}`);
    }
  }
  return result;
}

// ── RSS parsing ───────────────────────────────────────────────────────────────

function parseEntries(xml) {
  const entries = [];
  const entryRe = /<entry>([\s\S]*?)<\/entry>/g;
  let m;
  while ((m = entryRe.exec(xml)) !== null) {
    const e         = m[1];
    const videoId   = (e.match(/<yt:videoId>([^<]+)<\/yt:videoId>/)  || [])[1];
    const title     = (e.match(/<title>([^<]+)<\/title>/)             || [])[1];
    const published = (e.match(/<published>([^<]+)<\/published>/)     || [])[1];
    const thumbnail = (e.match(/<media:thumbnail url="([^"]+)"/)      || [])[1];
    if (videoId && title) entries.push({ videoId, title, published, thumbnail });
  }
  return entries;
}

// ── Discord ───────────────────────────────────────────────────────────────────

async function sendVideoNotification(channel, video) {
  const status = await webhookRequest({
    embeds: [{
      title:       video.title,
      url:         `https://www.youtube.com/watch?v=${video.videoId}`,
      description: `**${channel.name}** just posted a new video!`,
      color:       0xff0000,
      thumbnail:   video.thumbnail ? { url: video.thumbnail } : undefined,
      footer:      { text: 'YouTube Video Notification' },
      timestamp:   new Date().toISOString(),
    }],
  });
  if (status < 200 || status >= 300) throw new Error(`Discord webhook error ${status}`);
}

// ── Polling loop ──────────────────────────────────────────────────────────────

const lastSeenVideoId = {}; // channelId → videoId
let channels          = [];

async function poll() {
  for (const channel of channels) {
    try {
      const xml     = await fetchRss(channel.id);
      const entries = parseEntries(xml);
      if (!entries.length) continue;

      const latest = entries[0];

      if (lastSeenVideoId[channel.id] === undefined) {
        // First run — record current latest without notifying
        lastSeenVideoId[channel.id] = latest.videoId;
        console.log(`[init] ${channel.name}: latest is ${latest.videoId} — "${latest.title}"`);
        continue;
      }

      if (latest.videoId !== lastSeenVideoId[channel.id]) {
        // Collect all new videos since last seen (oldest first)
        const newVideos = [];
        for (const entry of entries) {
          if (entry.videoId === lastSeenVideoId[channel.id]) break;
          newVideos.push(entry);
        }

        for (const video of newVideos.reverse()) {
          console.log(`[${new Date().toISOString()}] New video from ${channel.name}: "${video.title}"`);
          await sendVideoNotification(channel, video).catch(
            (e) => console.error('Discord error:', e.message),
          );
        }

        lastSeenVideoId[channel.id] = latest.videoId;
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Error checking ${channel.name}:`, err.message);
    }
  }
}

// ── Bootstrap ─────────────────────────────────────────────────────────────────

(async () => {
  console.log('Resolving channels…');
  channels = await resolveChannels(RAW_CHANNELS);
  if (!channels.length) {
    console.error('No valid channels resolved. Exiting.');
    process.exit(1);
  }
  console.log(`Watching ${channels.length} channels — polling every ${POLL_INTERVAL_MS / 1000}s`);
  console.log(channels.map((c) => `  • ${c.name} (${c.id})`).join('\n'));
  await poll();
  setInterval(poll, POLL_INTERVAL_MS);
})();
