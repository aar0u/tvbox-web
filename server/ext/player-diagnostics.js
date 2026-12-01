'use strict';

const reasons = ['frequent-waiting', 'stalled', 'startup-timeout', 'hls', 'flv', 'flv-script', 'media-error'];
const hlsDetails = /^(?:(?:frag|level|manifest|key|audioTrack|subtitleTrack)Load(?:Error|TimeOut)|(?:frag|manifest|level)ParsingError|manifestIncompatibleCodecsError|levelEmptyError|frag(?:DecryptError|Gap)|buffer(?:AddCodecError|AppendError|AppendingError|StalledError|FullError|SeekOverHole|NudgeOnStall|IncompatibleCodecsError)|internalException)$/;
const pick = (value, list) => list.includes(value) ? value : null;
const num = (value, max) => Number.isFinite(value) && value >= 0 && value <= max ? Math.round(value * 1000) / 1000 : null;

module.exports.register = ({ route, json, readBody }) => {
  let windowStart = 0, count = 0;
  route('POST', '/api/player-diagnostics', async (req, res) => {
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return json(res, { error: 'expected JSON' }, 415);
    let b;
    try { b = await readBody(req, 2048); } catch { return json(res, { error: 'body too large' }, 413); }
    if (!b || !reasons.includes(b.reason)) return json(res, { error: 'invalid diagnostics' }, 400);
    const now = Date.now();
    if (now - windowStart >= 10000) { windowStart = now; count = 0; }
    if (count >= 20) return json(res, { error: 'too many diagnostics' }, 429);
    count++;
    console.log('[player] ' + JSON.stringify({
      reason: b.reason,
      hlsDetail: b.reason === 'hls' && typeof b.hlsDetail === 'string' ? (hlsDetails.test(b.hlsDetail) ? b.hlsDetail : 'other') : null,
      transport: pick(b.transport, ['direct', 'proxy', 'proxy-m3u8', 'local']),
      proxySegments: b.transport === 'proxy-m3u8' && typeof b.proxySegments === 'boolean' ? b.proxySegments : null,
      mediaType: pick(b.mediaType, ['hls', 'flv', 'file']),
      started: b.started === true, waits: num(b.waits, 10000), position: num(b.position, 1e9), seeking: b.seeking === true,
      readyState: num(b.readyState, 4), mediaError: num(b.mediaError, 4),
      seekFrom: num(b.seekFrom, 1e9), seekTo: num(b.seekTo, 1e9), seekAgeMs: num(b.seekAgeMs, 1e9)
    }));
    json(res, { ok: true });
  });
};
