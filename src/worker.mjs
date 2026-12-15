import { buildArchivePlan, createArchiveResponse } from './episode-archive.mjs';

const BV = /^BV1[A-Za-z0-9]{9}$/;
const CREATOR_UID = 324213598;
const VIDEO_HOSTS = new Set(['www.bilibili.com', 'm.bilibili.com', 'bilibili.com']);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'strict-origin-when-cross-origin' };

class DownloadError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}
const invalid = () => new DownloadError('INVALID_INPUT', '请粘贴一个 B 站视频链接、分享文案或完整 BV 号。');

function parseURL(url) {
  if (url.protocol !== 'https:' || url.username || url.password || url.port) throw invalid();
  if (VIDEO_HOSTS.has(url.hostname)) {
    const match = url.pathname.match(/^\/video\/(BV1[A-Za-z0-9]{9})\/?$/);
    if (match) return { bvid: match[1] };
  }
  if (url.hostname === 'b23.tv' && /^\/[A-Za-z0-9]{1,32}\/?$/.test(url.pathname)) {
    return { shortUrl: `https://b23.tv${url.pathname.replace(/\/$/, '')}` };
  }
  throw invalid();
}

export function parseInput(input) {
  if (typeof input !== 'string' || input.length > 4096) throw invalid();
  const value = input.trim();
  if (BV.test(value)) return { bvid: value };
  const links = value.match(/(?:https?:\/\/|(?<![A-Za-z0-9._\/@-])(?:www\.|m\.)?bilibili\.com\/|(?<![A-Za-z0-9._\/@-])b23\.tv\/)[^\s<>"'，。！？【】（）()]+/gi) ?? [];
  if (links.length !== 1) throw invalid();
  const candidate = links[0].replace(/[.,;:!?，。；：！？、）)】\]}]+$/u, '');
  try { return parseURL(new URL(/^https?:\/\//i.test(candidate) ? candidate : 'https://' + candidate)); }
  catch { throw invalid(); }
}

export async function resolveInput(input, fetcher = fetch) {
  let parsed = parseInput(input);
  if (parsed.bvid) return parsed.bvid;
  const signal = AbortSignal.timeout(7000);
  const visited = new Set();
  // These are redirects in one user-initiated request, never state polling/retries.
  for (let hop = 0; hop < 3; hop++) {
    if (visited.has(parsed.shortUrl)) break;
    visited.add(parsed.shortUrl);
    try {
      const response = await fetcher(parsed.shortUrl, { method: 'GET', redirect: 'manual', signal });
      const location = response.headers.get('location');
      if (response.body) await response.body.cancel();
      if (!REDIRECTS.has(response.status) || !location) break;
      parsed = parseURL(new URL(location, parsed.shortUrl));
      if (parsed.bvid) return parsed.bvid;
    } catch { break; }
  }
  throw new DownloadError('SHORT_LINK_FAILED', '这个短链接暂时无法解析，请在 B 站打开视频后复制完整链接或 BV 号。', 502);
}

async function readBounded(response, maximum) {
  if (Number(response.headers.get('content-length')) > maximum) throw new DownloadError('TOO_LARGE', '链接内容过长，请只粘贴一条视频链接。', 413);
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maximum) {
        await reader.cancel();
        throw new DownloadError('TOO_LARGE', '链接内容过长，请只粘贴一条视频链接。', 413);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

async function findVideo(env, request, bvid) {
  try {
    const response = await env.ASSETS.fetch(new Request(new URL('/catalog.json', request.url)));
    if (!response.ok) throw new Error('catalog unavailable');
    const catalog = JSON.parse(await readBounded(response, 1024 * 1024));
    if (!Array.isArray(catalog.videos)) throw new Error('invalid catalog');
    return catalog.videos.find(video => video.bvid === bvid);
  } catch {
    throw new DownloadError('CATALOG_UNAVAILABLE', '图集目录暂时无法读取，请稍后再试。', 503);
  }
}

function archivePlan(video) {
  try { return buildArchivePlan(video); }
  catch { throw new DownloadError('ARCHIVE_UNAVAILABLE', '这一期的原图信息暂时不完整，你可以先阅读图集。', 503); }
}

function resolvedPayload(bvid, video, plan) {
  return {
    bvid, title: video.title, imageCount: plan.entries.length, bytes: plan.bytes, entries: plan.entries,
    downloadUrl: `/video/${bvid}/?raw=1`, readUrl: `/#video=${bvid}`, sourceUrl: `https://www.bilibili.com/video/${bvid}/`,
  };
}

function hasWebhookConfig(env) {
  if (typeof env?.PAWS_WEBHOOK_URL !== 'string' || typeof env?.PAWS_WEBHOOK_TOKEN !== 'string' || typeof env?.PAWS_WEBHOOK_SECRET !== 'string') return false;
  if (!env.PAWS_WEBHOOK_TOKEN.trim() || !env.PAWS_WEBHOOK_SECRET.trim()) return false;
  try {
    const parsed = new URL(env.PAWS_WEBHOOK_URL.trim());
    return parsed.protocol === 'https:' && parsed.pathname.startsWith('/v1/hooks/');
  } catch { return false; }
}

export async function lookupBilibiliVideo(bvid, fetcher = fetch) {
  if (!BV.test(bvid)) return { known: false };
  try {
    const response = await fetcher(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': 'damaige-gallery-worker/1.0' },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return { known: false };
    const text = await readBounded(response, 256 * 1024);
    const payload = JSON.parse(text);
    if (payload?.code === -404 || payload?.code === 62002) return { known: true, missing: true };
    if (payload?.code !== 0 || payload?.data?.bvid !== bvid) return { known: false };
    return {
      known: true,
      missing: false,
      bvid,
      title: typeof payload.data.title === 'string' ? payload.data.title.trim().slice(0, 200) : '',
      ownerMid: Number(payload.data.owner?.mid),
      ownerName: typeof payload.data.owner?.name === 'string' ? payload.data.owner.name.trim().slice(0, 100) : '',
      videos: Number(payload.data.videos) || 1,
    };
  } catch {
    return { known: false };
  }
}

export async function signWebhookPayload(secret, rawBody) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(rawBody));
  const hex = [...new Uint8Array(signature)].map(b => b.toString(16).padStart(2, '0')).join('');
  return `sha256=${hex}`;
}

function rejectInvalidUncollected(meta, bvid, status = 404) {
  if (!meta.known) return;
  if (meta.missing) {
    throw new DownloadError('VIDEO_NOT_FOUND', 'B 站未找到这条视频，请检查链接或 BV 号是否正确。', 404, { bvid });
  }
  if (meta.ownerMid !== CREATOR_UID) {
    throw new DownloadError(
      'NOT_DAMAIGE_VIDEO',
      '这条视频不是 Michael大麦哥（UID 324213598）的投稿，当前仅支持收录大麦哥的视频。',
      status,
      { bvid, ...(meta.title ? { title: meta.title } : {}), ...(meta.ownerName ? { ownerName: meta.ownerName } : {}) },
    );
  }
  if (meta.videos > 1) {
    throw new DownloadError(
      'MULTI_PART_UNSUPPORTED',
      '这期视频包含多 P，当前仅支持自动收录单 P 视频。',
      status,
      { bvid, ...(meta.title ? { title: meta.title } : {}) },
    );
  }
}

async function parseJsonPost(request, url) {
  if (request.method !== 'POST') throw new DownloadError('METHOD_NOT_ALLOWED', '请通过下载页面提交链接。', 405, { allow: 'POST' });
  if ((request.headers.has('origin') && request.headers.get('origin') !== url.origin) || request.headers.get('sec-fetch-site') === 'cross-site') {
    throw new DownloadError('FORBIDDEN', '请在本站下载页面提交链接。', 403);
  }
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
    throw new DownloadError('INVALID_INPUT', '请通过下载页面提交链接。', 415);
  }
  const raw = await readBounded(request, 16 * 1024);
  try { return JSON.parse(raw); } catch { throw invalid(); }
}

const json = (body, status = 200, headers = {}) => Response.json(body, { status, headers: { ...HEADERS, ...headers } });
const redirect = location => new Response(null, { status: 302, headers: { ...HEADERS, location } });

export function createWorker(fetcher = fetch) {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      try {
        if (url.pathname === '/api/resolve') {
          const body = await parseJsonPost(request, url);
          const bvid = await resolveInput(body?.input, fetcher);
          const video = await findVideo(env, request, bvid);
          if (!video) {
            const canRequest = hasWebhookConfig(env);
            if (!canRequest) {
              throw new DownloadError('NOT_COLLECTED', '这期视频暂未收录。你可以浏览已有图集，或换一条链接。', 404);
            }
            const meta = await lookupBilibiliVideo(bvid, fetcher);
            rejectInvalidUncollected(meta, bvid, 404);
            throw new DownloadError(
              'NOT_COLLECTED',
              '这期视频暂未收录。点击下方按钮即可提交本机后台自动提取并收录。',
              404,
              {
                bvid,
                canRequest: true,
                ...(meta.title ? { title: meta.title } : {}),
                sourceUrl: `https://www.bilibili.com/video/${bvid}/`,
              },
            );
          }
          const plan = archivePlan(video);
          return json(resolvedPayload(bvid, video, plan));
        }

        if (url.pathname === '/api/request') {
          const body = await parseJsonPost(request, url);
          const bvid = await resolveInput(body?.input, fetcher);
          const video = await findVideo(env, request, bvid);
          if (video) {
            const plan = archivePlan(video);
            return json({ status: 'already_collected', ...resolvedPayload(bvid, video, plan) }, 200);
          }
          if (!hasWebhookConfig(env)) {
            throw new DownloadError('WEBHOOK_UNCONFIGURED', '后台自动制作服务尚未配置。', 503);
          }
          const meta = await lookupBilibiliVideo(bvid, fetcher);
          rejectInvalidUncollected(meta, bvid, 422);

          const requestedAt = new Date().toISOString();
          const payloadObj = {
            source: 'damaige-download',
            bvid,
            url: `https://www.bilibili.com/video/${bvid}/`,
            ...(meta.title ? { title: meta.title } : {}),
            requestedAt,
          };
          const payloadText = JSON.stringify(payloadObj);
          const signature = await signWebhookPayload(env.PAWS_WEBHOOK_SECRET.trim(), payloadText);
          const idempotencyKey = `damaige-episode-${bvid}-${requestedAt.slice(0, 13)}`;

          let hookResponse;
          try {
            hookResponse = await fetcher(env.PAWS_WEBHOOK_URL.trim(), {
              method: 'POST',
              headers: {
                authorization: `Bearer ${env.PAWS_WEBHOOK_TOKEN.trim()}`,
                'content-type': 'application/json',
                'x-damaige-signature': signature,
                'x-idempotency-key': idempotencyKey,
              },
              body: payloadText,
              signal: AbortSignal.timeout(15000),
            });
          } catch {
            throw new DownloadError('WEBHOOK_FAILED', '未能连接到本机后台制作服务，请确认执行机在线后重试。', 502);
          }

          if (hookResponse.status === 429) {
            throw new DownloadError('RATE_LIMITED', '后台制作请求过于频繁，请 1 分钟后再试。', 429);
          }

          let hookBody = null;
          try {
            hookBody = JSON.parse(await readBounded(hookResponse, 64 * 1024));
          } catch {}

          if (hookResponse.status !== 202 || !hookBody) {
            throw new DownloadError('WEBHOOK_FAILED', '后台制作服务暂时不可用，请确认执行机在线后重试。', 502);
          }

          const outcome = typeof hookBody.outcome === 'string' ? hookBody.outcome : 'accepted';
          const message = outcome === 'queued'
            ? '已加入本机后台制作队列，前面任务完成后将自动提取视频并发布图集。'
            : outcome === 'duplicate'
              ? '这期视频近期已提交制作，请稍后点击「重新检查是否已收录」。'
              : '已触发本机后台自动提取视频并制作原画面长图（约 2–5 分钟），完成后可点击「重新检查是否已收录」。';

          return json({
            ok: true,
            status: hookBody.status || outcome,
            outcome,
            bvid,
            ...(meta.title ? { title: meta.title } : {}),
            runId: hookBody.runId ?? null,
            deliveryId: hookBody.deliveryId ?? null,
            sourceUrl: `https://www.bilibili.com/video/${bvid}/`,
            message,
          }, 202);
        }

        if (url.pathname.startsWith('/api/')) return json({ code: 'NOT_FOUND', message: '没有这个接口。' }, 404);
        if (url.pathname.startsWith('/video/') || url.pathname.startsWith('/download/BV')) {
          if (!['GET', 'HEAD'].includes(request.method)) return json({ code: 'METHOD_NOT_ALLOWED', message: '请使用下载链接。' }, 405, { allow: 'GET, HEAD' });
          const match = url.pathname.match(/^\/(?:video|download)\/(BV1[A-Za-z0-9]{9})\/?$/);
          if (!match) return redirect('/download/?error=invalid');
          const video = await findVideo(env, request, match[1]);
          if (!video) return redirect(`/download/?bvid=${match[1]}`);
          const plan = archivePlan(video);
          if (url.searchParams.get('raw') === '1') {
            if (request.method === 'HEAD') return new Response(null, { headers: {
              ...HEADERS, 'cache-control': 'no-store, no-transform',
              'content-type': 'application/zip', 'content-length': String(plan.bytes),
              'content-disposition': `attachment; filename="${video.bvid}.zip"`,
            } });
            // Each original is opened lazily by the stream. No prebuilt ZIP lookup,
            // client Range propagation, external fetch or whole-archive buffering.
            const response = createArchiveResponse(video, src => env.ASSETS.fetch(new Request(new URL(src, request.url))));
            for (const [name, value] of Object.entries(HEADERS)) if (!response.headers.has(name)) response.headers.set(name, value);
            return response;
          }
          return redirect(`/download/?video=${video.bvid}&auto=1`);
        }
        return env.ASSETS.fetch(request);
      } catch (error) {
        if (error instanceof DownloadError) {
          const { allow, ...extra } = error.extra || {};
          return json({ code: error.code, message: error.message, ...extra }, error.status, allow ? { allow } : {});
        }
        console.error(JSON.stringify({ operation: 'link-download', code: 'UNEXPECTED_ERROR' }));
        return json({ code: 'UNAVAILABLE', message: '暂时无法获取图集，请稍后再试。' }, 503);
      }
    },
  };
}

export default createWorker();
