import express from 'express';
import fetch from 'node-fetch';
import cors from 'cors';
import morgan from 'morgan';
import { URL } from 'url';

const PORT = process.env.PORT || 8080;
const app = express();

// Basic CORS allowing credentials and reflecting origin
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '10mb' }));
app.use(express.text({ type: ['text/*', 'application/octet-stream'] }));
app.use(morgan('dev'));

// Utility: copy headers selectively
function copyHeader(headerName, to, from) {
  const hdrVal = from.get ? from.get(headerName) : from[headerName];
  if (hdrVal) {
    to[headerName.toLowerCase()] = hdrVal;
  }
}

// Preflight handler for all routes
app.options('*', (req, res) => {
  res.set({
    'Access-Control-Allow-Origin': req.headers.origin || '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || '*',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Max-Age': '86400'
  });
  res.sendStatus(200);
});

// Generic proxy endpoint mirroring proxy/deno.ts contract
// Accepts normal URL plus query params: __host, __headers
async function handleProxy(req, res) {
  try {
    const origin = req.headers.origin || '*';
    const incomingUrl = new URL(req.protocol + '://' + req.get('host') + req.originalUrl);
    const targetHeaders = new fetch.Headers();

    const hostParam = incomingUrl.searchParams.get('__host');
    if (!hostParam) {
      res.status(400).json({ error: 'Missing __host query parameter' });
      return;
    }

    const extraHeaders = incomingUrl.searchParams.get('__headers');
    if (extraHeaders) {
      try {
        const parsed = JSON.parse(extraHeaders);
        for (const [k, v] of parsed) targetHeaders.set(k, v);
      } catch {}
    }

    // Range and UA
    if (req.headers.range) targetHeaders.set('range', req.headers.range);
    if (!targetHeaders.has('user-agent') && req.headers['user-agent']) targetHeaders.set('user-agent', req.headers['user-agent']);

    // YouTube specific referer/origin
    if (hostParam.includes('youtube')) {
      targetHeaders.set('origin', 'https://www.youtube.com');
      targetHeaders.set('referer', 'https://www.youtube.com/');
    }

    if (req.headers.authorization) targetHeaders.set('authorization', req.headers.authorization);

    const targetUrl = new URL(incomingUrl);
    targetUrl.protocol = 'https:';
    targetUrl.host = hostParam;
    targetUrl.port = '443';
    targetUrl.searchParams.delete('__host');
    targetUrl.searchParams.delete('__headers');

    const fetchInit = {
      method: req.method,
      headers: targetHeaders,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : req.body && typeof req.body === 'string' ? req.body : req.body ? JSON.stringify(req.body) : undefined
    };

    const upstream = await fetch(targetUrl.toString(), fetchInit);

    // Build response headers
    const outHeaders = {};
    copyHeader('content-length', outHeaders, upstream.headers);
    copyHeader('content-type', outHeaders, upstream.headers);
    copyHeader('content-disposition', outHeaders, upstream.headers);
    copyHeader('accept-ranges', outHeaders, upstream.headers);
    copyHeader('content-range', outHeaders, upstream.headers);

    res.set({
      ...outHeaders,
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || '*'
    });

    if (upstream.body) {
      upstream.body.pipe(res.status(upstream.status));
    } else {
      res.status(upstream.status).end();
    }
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: 'Proxy error' });
  }
}

// Back-compat path
app.all('/proxy', handleProxy);

// youtubei endpoints: player, search, stats passthroughs using the same CORS protections
// Note: Frontend already crafts requests via youtubei.js; these endpoints provide direct access if needed.
app.post('/api/youtubei/player', async (req, res) => {
  try {
    const key = req.query.key || 'AIzaSyDCU8hByM-4DrUqRUYnGn-3llEO78bcxq8';
    const url = `https://youtubei.googleapis.com/youtubei/v1/player?key=${key}&$fields=playerConfig,storyboards,captions,playabilityStatus,streamingData,responseContext.mainAppWebResponseContext.datasyncId,videoDetails.isLive,videoDetails.isLiveContent,videoDetails.title,videoDetails.author,playbackTracking.videostatsPlaybackUrl,playbackTracking.videostatsWatchtimeUrl`;
    const upstream = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-visitor-id': req.headers['x-goog-visitor-id'] || '',
        'x-youtube-client-name': req.headers['x-youtube-client-name'] || '1',
        'x-youtube-client-version': req.headers['x-youtube-client-version'] || '2.20240725.00.00'
      },
      body: JSON.stringify(req.body)
    });
    const text = await upstream.text();
    res.set('Access-Control-Allow-Origin', req.headers.origin || '*');
    res.set('Access-Control-Allow-Credentials', 'true');
    res.status(upstream.status).send(text);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'player proxy failed' });
  }
});

app.get('/api/youtubei/search', async (req, res) => {
  try {
    const key = req.query.key || 'AIzaSyDCU8hByM-4DrUqRUYnGn-3llEO78bcxq8';
    const q = req.query.q || '';
    const url = `https://youtubei.googleapis.com/youtubei/v1/search?prettyPrint=false&alt=json&key=${key}`;
    const upstream = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: q, context: req.body?.context || {} })
    });
    const text = await upstream.text();
    res.set('Access-Control-Allow-Origin', req.headers.origin || '*');
    res.set('Access-Control-Allow-Credentials', 'true');
    res.status(upstream.status).send(text);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'search proxy failed' });
  }
});

// SABR segment proxy: forwards media segment requests (googlevideo) with Range support
app.get('/sabr/*', async (req, res) => {
  try {
    const origin = req.headers.origin || '*';
    // Expected format: /sabr/https/<encoded_path>?__host=<host>
    const rawUrl = req.query.url;
    if (!rawUrl) {
      res.status(400).json({ error: 'Missing url parameter' });
      return;
    }
    const targetUrl = new URL(rawUrl);
    const headers = new fetch.Headers();
    if (req.headers.range) headers.set('range', req.headers.range);
    const upstream = await fetch(targetUrl.toString(), { headers });

    const outHeaders = {};
    copyHeader('content-length', outHeaders, upstream.headers);
    copyHeader('content-type', outHeaders, upstream.headers);
    copyHeader('accept-ranges', outHeaders, upstream.headers);
    copyHeader('content-range', outHeaders, upstream.headers);

    res.set({
      ...outHeaders,
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true'
    });

    if (upstream.body) upstream.body.pipe(res.status(upstream.status));
    else res.status(upstream.status).end();
  } catch (e) {
    console.error(e);
    res.status(502).json({ error: 'sabr relay failed' });
  }
});

app.get('/health', (_req, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`[proxy] listening on :${PORT}`);
});

