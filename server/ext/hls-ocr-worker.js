'use strict';

const { execFileSync } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { deserialize, serialize } = require('node:v8');

const rate = 4000;
const pixels = 16 * 9;
const domain = /(?<![a-z0-9.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|cn|io|tv|vip)\b/g;
const gambling = /老虎机|老虎機|奖池|獎池|免费旋转|免費旋轉|下注|投注|jackpot|place\s+(?:your\s+)?bet/;
const free = /免费|免費|free/;
const game = /麻将|麻將|mahjong|旋转|旋轉|spin/;
const win = /中奖|中獎|领奖|領獎|payout/;
const cash = /(?:[¥$€£]\s*\d|\d\s*(?:元|美元|usd|cny)\b)/;

function probe(file, fields) {
  return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-f', 'mpegts',
    '-show_entries', fields, '-of', 'json', file], { timeout: 6000, maxBuffer: 2 * 1024 * 1024 }));
}

function decode(file, args, protocol = 'file') {
  return execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-threads', '2', '-protocol_whitelist', protocol,
    '-f', 'mpegts', '-i', file, ...args, '-'], { timeout: 10000, maxBuffer: 32 * 1024 * 1024 });
}

function load(root, ids) {
  const frames = [], starts = [0], streams = [];
  let fps;
  const files = ids.map(i => join(root, `${i}.ts`));
  for (const file of files) {
    const { streams: tracks } = probe(file, 'stream=codec_name,start_time,avg_frame_rate,r_frame_rate,level,width,height');
    const a = tracks.find(s => s.codec_name === 'aac'), v = tracks.find(s => s.codec_name === 'h264');
    if (tracks.length !== 2 || !a || !v || !(v.width > 0 && v.width <= 1920 && v.height > 0 && v.height <= 1080) ||
        !/^(24|25|30)\/1$/.test(v.avg_frame_rate) || v.avg_frame_rate !== v.r_frame_rate) throw Error('Unsupported tracks');
    const f = Number(v.avg_frame_rate.split('/')[0]);
    if (fps && fps !== f) throw Error('Mixed frame rates');
    fps = f;
    const raw = decode(file, ['-an', '-vf', 'scale=16:9:flags=area,format=gray', '-fps_mode', 'passthrough', '-f', 'rawvideo']);
    if (!raw.length || raw.length % pixels || frames.length + raw.length / pixels > fps * 45) throw Error('Unsupported window');
    for (let i = 0; i < raw.length; i += pixels) frames.push(raw.subarray(i, i + pixels));
    starts.push(frames.length);
    streams.push([a, v]);
  }
  const raw = decode('concat:' + files.join('|'), ['-vn', '-ac', '1', '-ar', String(rate), '-f', 's16le'], 'file,concat');
  return { ids, files, fps, frames, starts, streams, audio: new Int16Array(raw.buffer, raw.byteOffset, raw.length / 2) };
}

function distance(a, b) {
  let d = 0;
  for (let i = 0; i < pixels; i++) d += Math.abs(a[i] - b[i]);
  return d / pixels;
}

function sameAudio(a, b, start, end, aligned) {
  const length = end - start, votes = [];
  for (let third = 0; third < 3; third++) {
    const good = [];
    for (let j = 1; j <= 5; j++) {
      const n = Math.floor((length - 960) * (third * 6 + j) / 18);
      const left = start + n, right = aligned + n;
      if (right < 240 || right + 1200 > b.length) continue;
      let peak = 0, offset = 0;
      for (let k = -240; k <= 240; k++) {
        let xy = 0, xx = 0, yy = 0, x = 0, y = 0;
        for (let i = 0; i < 960; i += 4) {
          const u = a[left+i], v = b[right+k+i];
          x += u; y += v; xx += u*u; yy += v*v; xy += u*v;
        }
        const norm = Math.sqrt((240*xx-x*x)*(240*yy-y*y));
        if (!norm) continue;
        const corr = (240*xy-x*y)/norm;
        if (corr > peak) { peak = corr; offset = k; }
      }
      if (peak >= .85) good.push(offset);
    }
    if (good.length < 2) return false;
    votes.push(...good);
  }
  return Math.max(...votes) - Math.min(...votes) <= .12 * rate;
}

function repeated(left, right) {
  if (left.fps !== right.fps) return null;
  const { fps } = left, x = left.frames, y = right.frames;
  const counts = new Map(), matches = new Map();
  for (let i = 7; i < x.length; i += fps) {
    const exact = [], close = [];
    for (let j = 0; j < y.length; j++) {
      const d = distance(x[i], y[j]);
      if (d === 0) exact.push(j);
      if (d <= 5) close.push(j);
    }
    const good = exact.length ? exact : close;
    if (good.length <= 6) for (const j of good) counts.set(j-i, (counts.get(j-i) || 0) + 1);
  }
  for (const [shift, votes] of [...counts].sort((a,b) => b[1]-a[1]).slice(0,5)) {
    if (votes < 5) break;
    const limit = Math.min(x.length,y.length-shift);
    for (let i = Math.max(0,-shift); i < limit;) {
      if (distance(x[i], y[i+shift]) > 5) { i++; continue; }
      let a = i++;
      while (i < limit && distance(x[i],y[i+shift]) <= 5) i++;
      let b = i, c = a+shift, d = b+shift;
      if (b-a < 8*fps || b-a > 30*fps || Math.min(a,c,x.length-b,y.length-d) < fps) continue;
      // A cadence conversion can hold an edge picture for one extra frame.
      if (distance(x[a-1],y[c]) <= 5) a--;
      else if (distance(x[a],y[c-1]) <= 5) c--;
      if (distance(x[b],y[d-1]) <= 5) b++;
      else if (distance(x[b-1],y[d]) <= 5) d++;
      if (Math.min(distance(x[a-1],y[c-1]),distance(x[b],y[d])) <= 10 ||
          Math.min(distance(x[a-1],x[a]),distance(y[c-1],y[c]),distance(x[b-1],x[b]),distance(y[d-1],y[d])) <= 14) continue;
      const sample = n => Math.floor(n * rate / fps);
      if (sample(b) > left.audio.length || sample(d) > right.audio.length) continue;
      if (sameAudio(left.audio,right.audio,sample(a),sample(b),sample(c))) {
        const match = [a,b,c,d]; matches.set(match.join(','), match);
      }
    }
  }
  return matches.size === 1 ? matches.values().next().value : null;
}

function audioBytes(audio) {
  return Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength);
}

function makeCandidate({ fps, frames, audio }) {
  return { fps, video: Buffer.concat(frames), audio: audioBytes(audio.subarray(0, Math.ceil(frames.length * rate / fps))) };
}

function makeReference(window, [start, end]) {
  const { fps, frames, audio } = window;
  const lead = Math.min(2 * fps, start, frames.length - end);
  if (lead < fps) return null;
  const from = Math.floor(start * rate / fps), stop = Math.floor(end * rate / fps);
  return {
    fps, lead, length: end - start,
    video: Buffer.concat(frames.slice(start - lead, end + lead)),
    // Keep audio only inside the confirmed cut, not in the surrounding programme.
    audio: audioBytes(audio.subarray(from, stop)),
  };
}

function matchRecordings(window, recordings) {
  let cut = null;
  for (const { fps, lead, length, video, audio } of recordings) {
    if (fps !== window.fps || !video.length || video.length % pixels) continue;
    if (lead !== undefined && video.length !== (2 * lead + length) * pixels) continue;
    const frames = [];
    for (let i = 0; i < video.length; i += pixels) frames.push(video.subarray(i, i + pixels));
    const samples = new Int16Array(Math.ceil(frames.length * rate / fps));
    const offset = Math.floor((lead || 0) * rate / fps);
    for (let i = 0; i < audio.length / 2; i++) samples[offset + i] = audio.readInt16LE(i * 2);
    const match = repeated({ fps, frames, audio: samples }, window);
    if (!match || (lead !== undefined && (match[0] !== lead || match[1] !== lead + length))) continue;
    if (cut && (cut[0] !== match[2] || cut[1] !== match[3])) return null;
    cut = match.slice(2);
  }
  return cut;
}

function promotionGate() {
  const domains = new Map();
  return frame => {
    const words = frame.filter(t => (t.mean ?? t.score) >= .90 && typeof t.text === 'string')
      .map(t => t.text.normalize('NFKC').toLowerCase());
    const text = words.join(' ');
    const ad = gambling.test(text) || (free.test(text) && game.test(text)) || (win.test(text) && cash.test(text));
    const urls = new Set(words.flatMap(w => (w.match(domain) || []).map(x => x.replace(/^www\./,''))));
    for (const name of urls) {
      let evidence = domains.get(name);
      if (!evidence) domains.set(name, evidence = { frames: 0, promotions: 0 });
      evidence.frames++;
      if (ad) evidence.promotions++;
      if (evidence.frames >= 3 && evidence.promotions >= 2) return true;
    }
    return false;
  };
}

async function ocr(window, a, b, dependency) {
  const { fps } = window, base = a+fps;
  const pictures = window.streams.map(([,v]) => v.width*9>v.height*16);
  if (!pictures.every(x => x===pictures[0])) return false;
  const crop = pictures[0] ? 'crop=ih*16/9:ih,' : '';
  const filter = `select='between(n,${base},${b-fps-1})*not(mod(n-${base},${2*fps}))',${crop}` +
    'scale=960:540:force_original_aspect_ratio=decrease,pad=960:540:(ow-iw)/2:(oh-ih)/2';
  const raw = decode('concat:' + window.files.join('|'), ['-an','-vf',filter,'-fps_mode','passthrough',
    '-pix_fmt','rgba','-threads:v','1','-f','rawvideo'], 'file,concat');
  const { default: OCR } = await import(pathToFileURL(dependency));
  const reader = await OCR.create({ onnxOptions: { intraOpNumThreads: 2, interOpNumThreads: 1 } });
  const accept = promotionGate(), size = 960 * 540 * 4;
  for (let i = 0; i + size <= raw.length; i += size) {
    const found = await reader.detect({ data: raw.subarray(i,i+size), width:960, height:540 });
    if (accept(found.texts || found)) return true;
  }
  return false;
}

function replacement(root, w, point, head, serial) {
  const i = w.starts.findIndex(n => n > point) - 1;
  const frame = point - w.starts[i], count = w.starts[i+1] - w.starts[i];
  if (i < 0 || frame <= 0 || frame >= count) throw Error('Cut not internal');
  const source = w.files[i], out = join(root, `clip-${serial}.ts`);
  const [a,v] = w.streams[i];
  const stamps = probe(source,'frame=media_type,best_effort_timestamp_time').frames.filter(f => f.media_type === 'video')
    .map(f => Number(f.best_effort_timestamp_time));
  if (stamps.length !== count || stamps.some((x,n) => !Number.isFinite(x) || (n && Math.abs((x-stamps[n-1])*w.fps-1) > .025))) throw Error('Irregular timestamps');
  const bound = Math.floor((stamps[frame]-stamps[0])*1e6+.05)/1e6;
  const delta = Number(v.start_time)-Number(a.start_time);
  if (!Number.isFinite(delta) || Math.abs(delta) > .5 || !(v.level >= 10 && v.level <= 51)) throw Error('Unsupported boundary timing');
  const delay = head ? delta : Math.min(0,bound+delta);
  const pts = (f,t,from,to,shift) => `${f}=PTS-STARTPTS,${t}=start=${from.toFixed(6)}` +
    (to === null ? '' : `:end=${to.toFixed(6)}`) + `,${f}=PTS-STARTPTS+${shift.toFixed(6)}/TB`;
  // Keep sub-frame PTS precision without advertising the encoder time base as the H.264 frame rate.
  execFileSync('ffmpeg',['-nostdin','-v','error','-threads','2','-protocol_whitelist','file','-f','mpegts','-i',source,
    '-map','0:v:0','-map','0:a:0','-vf',pts('setpts','trim',head?0:bound,head?bound:null,Math.max(0,delay)),
    '-af',pts('asetpts','atrim',head?0:Math.max(0,bound+delta),head?bound+delta:null,Math.max(0,-delay)),
    '-fps_mode','passthrough','-enc_time_base:v','1:90000','-c:v','libx264','-level:v',(v.level/10).toFixed(1),
    '-bsf:v',`h264_metadata=tick_rate=${2 * w.fps}/1`,
    '-preset','veryfast','-threads','2','-pix_fmt','yuv420p','-c:a','aac','-b:a','128k',
    '-mpegts_flags','+initial_discontinuity','-f','mpegts',out],{ timeout:10000 });
  const verify = probe(out,'frame=media_type:format=duration');
  if (verify.frames.filter(f=>f.media_type==='video').length !== (head ? frame : count-frame)) throw Error('Retained frame count differs');
  return [w.ids[i], Math.round(Number(verify.format.duration)*1000)];
}

async function main(root, dependency) {
  const windows = JSON.parse(readFileSync(join(root,'input.json'),'utf8')).map(ids => load(root,ids));
  const matched = new Map();
  let confirmedHere = false;
  if (windows.length === 1) {
    const { references, candidates } = deserialize(readFileSync(join(root, 'recordings.bin')));
    let cut = matchRecordings(windows[0], references.map(bytes => deserialize(bytes)));
    if (!cut) {
      cut = matchRecordings(windows[0], candidates.map(bytes => deserialize(bytes)));
      confirmedHere = !!cut && await ocr(windows[0], ...cut, dependency);
      if (!confirmedHere) {
        writeFileSync(join(root, 'candidate.bin'), serialize(makeCandidate(windows[0])));
        return [];
      }
    }
    matched.set(0, cut);
  } else {
    for (let i = 1; i < windows.length; i++) {
      const m = repeated(windows[0], windows[i]);
      if (!m) continue;
      if (matched.has(0) && (matched.get(0)[0] !== m[0] || matched.get(0)[1] !== m[1])) return [];
      matched.set(0, m.slice(0, 2)); matched.set(i, m.slice(2));
    }
    if (!matched.size || !await ocr(windows[0], ...matched.get(0), dependency)) return [];
    confirmedHere = true;
  }
  const cuts=[];
  for(const [i,[a,b]] of matched) {
    const [start,head]=replacement(root,windows[i],a,true,2*cuts.length);
    const [end,tail]=replacement(root,windows[i],b,false,2*cuts.length+1);
    cuts.push([start,end,head,tail]);
  }
  if (confirmedHere) {
    const reference = makeReference(windows[0], matched.get(0));
    if (reference) writeFileSync(join(root, 'reference.bin'), serialize(reference));
  }
  return cuts;
}

if (require.main === module) main(process.argv[2],process.argv[3]).then(x=>console.log(JSON.stringify(x))).catch(()=>{process.exitCode=1;});
module.exports = { makeCandidate, makeReference, matchRecordings, promotionGate, replacement };
