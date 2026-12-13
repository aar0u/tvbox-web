'use strict';

const reasons = ['frequent-waiting', 'stalled', 'startup-timeout', 'hls', 'flv', 'flv-script', 'media-error'];
const adOutcomes = ['filtered', 'clean', 'timeout', 'budget', 'probe-failed', 'skip-live', 'skip-multi', 'skip-tag', 'ocr-unconfirmed', 'undo'];
const hlsDetails = /^(?:(?:frag|level|manifest|key|audioTrack|subtitleTrack)Load(?:Error|TimeOut)|(?:frag|manifest|level)ParsingError|manifestIncompatibleCodecsError|levelEmptyError|frag(?:DecryptError|Gap)|buffer(?:AddCodecError|AppendError|AppendingError|StalledError|FullError|SeekOverHole|NudgeOnStall|IncompatibleCodecsError)|internalException)$/;
const pick = (value, list) => list.includes(value) ? value : null;
const num = (value, max) => Number.isFinite(value) && value >= 0 && value <= max ? Math.round(value * 1000) / 1000 : null;

module.exports.register = ({ route, json, readBody }) => {
  const limits = { player: { start: 0, count: 0 }, ad: { start: 0, count: 0 } };
  route('POST', '/api/player-diagnostics', async (req, res) => {
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return json(res, { error: 'expected JSON' }, 415);
    let b;
    try { b = await readBody(req, 2048); } catch { return json(res, { error: 'body too large' }, 413); }
    const isAd = b && b.kind === 'ad-filter';
    if (!b || (isAd ? !adOutcomes.includes(b.outcome) : !reasons.includes(b.reason))) return json(res, { error: 'invalid diagnostics' }, 400);
    const now = Date.now(), bucket = isAd ? limits.ad : limits.player;
    if (now - bucket.start >= 10000) { bucket.start = now; bucket.count = 0; }
    if (bucket.count >= 20) return json(res, { error: 'too many diagnostics' }, 429);
    bucket.count++;
    if (isAd) {
      console.log('[ad-filter] ' + JSON.stringify({
        outcome: b.outcome, method: pick(b.method, ['cue', 'pcr', 'ocr']),
        tag: b.outcome === 'skip-tag' && typeof b.tag === 'string' && /^#EXT[A-Z0-9-]{0,32}$/.test(b.tag) ? b.tag : null,
        fragments: num(b.fragments, 100000), boundaries: num(b.boundaries, 10000), probes: num(b.probes, 1000),
        failed: num(b.failed, 1000), removed: num(b.removed, 10000), ranges: num(b.ranges, 1000), ms: num(b.ms, 60000)
      }));
      return json(res, { ok: true });
    }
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
