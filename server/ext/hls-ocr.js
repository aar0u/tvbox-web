'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { promises: fs } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { serialize } = require('node:v8');

const worker = join(__dirname, 'hls-ocr-worker.js');
let dependency;
try { dependency = require.resolve('@gutenye/ocr-node', { paths: [process.env.TVB_OCR_MODULE_ROOT || '/opt/tvb-ocr'] }); } catch {}
const disc = '#EXT-X-DISCONTINUITY';
const MiB = 1024 * 1024;
const clipPrefix = '/hls-ocr/';
const clipRoute = `${clipPrefix}[0-9a-f]{32}\\.ts`;
const cache = new Map(), clips = new Map(), references = new Map(), candidates = new Map();
const maxReferences = 4, maxReferenceBytes = 512 * 1024;
const maxCandidates = 3, maxCandidateBytes = 640 * 1024;
const lifetime = 6 * 3600_000, candidateLifetime = 90 * 60_000, jobTimeout = 40_000;
let running, cachedBytes = 0;

function candidateWindow(fragments, start, end) {
  const count = end - start, duration = fragments[end].start - fragments[start].start;
  if (count < 2 || count > 4 || duration < 20 || duration > 40) return null;
  if (!fragments.slice(start, end).some(f => f.duration > 8)) return null;
  return Array.from({ length: count }, (_, i) => start + i);
}

function windows(fragments, boundaries) {
  const result = [];
  for (let n = 1; n < boundaries.length; n++) {
    const group = candidateWindow(fragments, boundaries[n - 1], boundaries[n]);
    if (group) result.push(group);
  }
  if (result.length) return result.length <= 4 ? result : null;

  // A discontinuity inside the ad can split the only window into two one-fragment ranges.
  for (let n = 2; n < boundaries.length; n++) {
    const start = boundaries[n - 2], end = boundaries[n];
    if (end - start !== 2) continue;
    const group = candidateWindow(fragments, start, end);
    if (!group) continue;
    if (result.length) return null;
    result.push(group);
  }
  return result.length ? result : null;
}

function prune(now) {
  for (const store of [references, candidates]) {
    for (const [key, value] of store) if (value.until <= now) store.delete(key);
  }
  for (const [key, value] of cache) {
    if (value.until > now) continue;
    cache.delete(key);
    if (!value.files) continue;
    for (const [uri, bytes] of value.files) { clips.delete(uri); cachedBytes -= bytes.length; }
  }
}

function runWorker(dir, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const child = spawn(process.execPath, ['--max-old-space-size=192', worker, dir, dependency], { detached: true, stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: process.env.PATH, LANG: 'C.UTF-8', OMP_NUM_THREADS: '2' } });
    const stop = () => { if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
    signal.addEventListener('abort', stop, { once: true });
    let output = '', size = 0;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', part => {
      size += part.length;
      if (size > 8192) stop(); else output += part;
    });
    child.on('error', reject);
    child.on('close', code => {
      signal.removeEventListener('abort', stop);
      if (code !== 0 || signal.aborted || size > 8192) return reject(new Error('OCR job incomplete'));
      try { resolve(JSON.parse(output)); } catch (e) { reject(e); }
    });
  });
}

async function readRecording(dir, name, limit) {
  try {
    const path = join(dir, name);
    const stat = await fs.lstat(path);
    return stat.isFile() && stat.size > 0 && stat.size <= limit ? await fs.readFile(path) : null;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return null;
  }
}

async function analyze(groups, fragments, target, download, signal, recordings) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'tvb-ocr-'));
  let remaining = 64 * MiB;
  const cancel = new AbortController();
  const work = AbortSignal.any([signal, cancel.signal]);
  try {
    const results = await Promise.allSettled(groups.map(async ids => {
      try {
        for (const i of ids) {
          const file = await fs.open(join(dir, `${i}.ts`), 'wx');
          try {
            const probe = AbortSignal.any([work, AbortSignal.timeout(8000)]);
            const size = await download(fragments[i].uri, Math.min(18 * MiB, remaining), probe, async bytes => {
              remaining -= bytes.byteLength;
              if (remaining < 0) throw new Error('OCR source exceeds budget');
              await file.writeFile(bytes);
            });
            if (!size) throw new Error('Incomplete OCR source');
          } finally { await file.close(); }
        }
      } catch (e) { cancel.abort(); throw e; }
    }));
    if (results.some(x => x.status === 'rejected') || work.aborted) return null;
    await fs.writeFile(join(dir, 'input.json'), JSON.stringify(groups));
    if (recordings) await fs.writeFile(join(dir, 'recordings.bin'), serialize(recordings));
    const cuts = await runWorker(dir, work);
    if (!Array.isArray(cuts) || cuts.length > groups.length) return null;
    if (!cuts.length && recordings) {
      const candidate = await readRecording(dir, 'candidate.bin', maxCandidateBytes);
      return candidate ? { candidate } : null;
    }
    if (cuts.length < (recordings ? 1 : 2)) return null;
    const output = [], files = new Map();
    let last = 0, used = 0;
    for (const [n, [a, b, head, tail]] of cuts.entries()) {
      if (![a, b, head, tail].every(Number.isSafeInteger) || a < last || b < a ||
          !groups.some(ids => ids.includes(a) && ids.includes(b)) ||
          Math.min(head, tail) <= 0 || Math.round(Math.max(head, tail)/1000) > target) return null;
      const duration = fragments[b].start + fragments[b].duration - fragments[a].start - (head + tail)/1000;
      if (duration < 7 || duration > 31) return null;
      output.push(...fragments.slice(last, a));
      for (const [j, ms] of [head, tail].entries()) {
        const p = join(dir, `clip-${2*n+j}.ts`);
        const stat = await fs.lstat(p);
        if (!stat.isFile() || !stat.size || stat.size % 188 || used + stat.size > 16 * MiB) return null;
        const bytes = await fs.readFile(p);
        if (bytes[0] !== 0x47 || bytes[188] !== 0x47) return null;
        const uri = `${clipPrefix}${randomBytes(16).toString('hex')}.ts`;
        used += bytes.length;
        files.set(uri, bytes);
        output.push({ uri, tags: [disc, `#EXTINF:${(ms/1000).toFixed(3)},`] });
      }
      last = b + 1;
      const next = fragments[last];
      if (next && !next.tags.includes(disc)) {
        output.push({ ...next, tags: [disc, ...next.tags] });
        last++;
      }
    }
    const reference = await readRecording(dir, 'reference.bin', maxReferenceBytes);
    if (work.aborted) return null;
    output.push(...fragments.slice(last));
    return { plan: { files, output, bytes: used, count: cuts.length, until: Date.now() + lifetime }, reference };
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

async function waitForJob(current, signal, onWait) {
  if (signal.aborted) return null;
  current.waiters++;
  let abort;
  const disconnected = new Promise(resolve => {
    abort = () => resolve(null);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    onWait?.();
    return await Promise.race([current.job, disconnected]);
  } finally {
    signal.removeEventListener('abort', abort);
    if (--current.waiters === 0 && running === current && !current.background) current.controller.abort();
  }
}

async function prepare({ body, base, upstreamHeaders, fragments, boundaries, signal, onWait, uris, download }) {
  if (!dependency || signal.aborted) return null;
  const groups = windows(fragments, boundaries);
  const target = Number(body.match(/^#EXT-X-TARGETDURATION:(\d+)\s*$/m)?.[1]);
  if (!groups || !target || fragments.some(f => f.tags.some(t => t.startsWith('#EXT-X-PROGRAM-DATE-TIME:')))) return null;
  const key = createHash('sha256').update(JSON.stringify([base, upstreamHeaders])).update('\0').update(body).digest('hex');
  prune(Date.now());
  const single = groups.length === 1;
  // Query signatures and CDN aliases for the same playlist do not provide a second observation.
  const source = new URL(base).pathname;
  const requestDeadline = AbortSignal.any([signal, AbortSignal.timeout(jobTimeout)]);
  let result = cache.get(key);
  if (!result) {
    if (single && running?.background && running.source !== source) {
      await waitForJob(running, requestDeadline, onWait);
      if (requestDeadline.aborted) return null;
      prune(Date.now());
    }
    if (!running && cache.size < 64 && cachedBytes < 64 * MiB) {
      const recordings = single ? {
        references: [...references.values()].map(entry => entry.bytes),
        candidates: [...candidates].flatMap(([id, entry]) => id === source ? [] : [entry.bytes]),
      } : null;
      const background = !!recordings && !recordings.references.length && !recordings.candidates.length;
      if (background && candidates.has(source)) return null;
      const controller = new AbortController();
      const deadline = AbortSignal.any([controller.signal, AbortSignal.timeout(jobTimeout)]);
      const job = analyze(groups, fragments, target, download, deadline, recordings).catch(() => null).then(result => {
        if (deadline.aborted) return null;
        if (result?.candidate) {
          candidates.delete(source);
          candidates.set(source, { bytes: result.candidate, until: Date.now() + candidateLifetime });
          if (candidates.size > maxCandidates) candidates.delete(candidates.keys().next().value);
          if (background) return null;
        }
        if (result?.plan && cachedBytes + result.plan.bytes <= 64 * MiB) {
          const { plan, reference } = result;
          if (reference) {
            const id = createHash('sha256').update(reference).digest('hex');
            references.delete(id);
            references.set(id, { bytes: reference, until: plan.until });
            if (references.size > maxReferences) references.delete(references.keys().next().value);
          }
          candidates.delete(source);
          for (const [uri, bytes] of plan.files) clips.set(uri, bytes);
          cachedBytes += plan.bytes;
          cache.set(key, plan);
          return plan;
        }
        cache.set(key, { until: Date.now() + 60_000 });
        return null;
      }).finally(() => { running = null; });
      running = { key, source, background, job, controller, waiters: 0 };
    }
    if (running?.key === key && !running.background && !running.controller.signal.aborted) {
      result = await waitForJob(running, requestDeadline, onWait);
    }
  }
  if (signal.aborted) return null;
  if (result?.output) {
    result.until = Date.now() + lifetime;
    for (const uri of result.files.keys()) uris.add(uri);
    return result;
  }
  return single ? null : { count: 0 };
}

function register({ route }) {
  for (const method of ['GET', 'HEAD']) route(method, clipRoute, (_req, res, _user, _query, m) => {
    prune(Date.now());
    const bytes = clips.get(m[0]);
    if (!bytes) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': bytes.length,
      'Cache-Control': 'private, no-store', 'Access-Control-Allow-Origin': '*' });
    return res.end(method === 'HEAD' ? undefined : bytes);
  }, { public: true });
}

module.exports = { prepare, register, windows };
