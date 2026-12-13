import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const WIDTH = 1080;
const HEIGHT = 1920;
const FPS = 60;
const DURATION_SEC = 32.5;
const TOTAL_FRAMES = Math.round(DURATION_SEC * FPS); // 1,950 frames
const SAMPLE_RATE = 44100;

const BUILD_DIR = path.join(__dirname, 'build');
const OUTPUT_MP4 = path.join(__dirname, 'output.mp4');

// Exact Narration Script & Segment Windows matching On-Screen Captions & 3D Beats
const NARRATION_SEGMENTS = [
  {
    index: 0,
    start: 0.06,
    end: 2.94,
    spoken: 'At first glance, it seems like a walking pigeon is jerking its head backward.',
  },
  {
    index: 1,
    start: 3.06,
    end: 4.92,
    spoken: 'Instead, keep your eyes locked on its gaze.',
  },
  {
    index: 2,
    start: 5.06,
    end: 8.92,
    spoken: 'For a brief instant, the head freezes in one exact spot while the rest of the body glides smoothly underneath.',
  },
  {
    index: 3,
    start: 9.05,
    end: 11.90,
    spoken: 'Then, in a split second, the neck lunges forward, establishing a fresh anchor point.',
  },
  {
    index: 4,
    start: 12.06,
    end: 15.90,
    spoken: 'This rapid pause-and-lunge rhythm works like an optical stabilizer, preventing motion blur while the bird is on the move.',
  },
  {
    index: 5,
    start: 16.06,
    end: 18.90,
    spoken: 'Watch what happens when you transfer that same pigeon onto a moving treadmill.',
  },
  {
    index: 6,
    start: 19.06,
    end: 21.90,
    spoken: 'Its feet continue stepping, yet the head-bobbing stops completely.',
  },
  {
    index: 7,
    start: 22.06,
    end: 25.90,
    spoken: "Because the bird isn't advancing through space, the scenery around it remains stationary on its retina.",
  },
  {
    index: 8,
    start: 26.06,
    end: 31.95,
    spoken: "What looks like an awkward strut is actually nature's way of giving a pigeon a steady, blur-free picture of its surroundings.",
  },
];

// ============================================================================
// 1. STATIC HTTP SERVER FOR HEADLESS CHROME & LIVE PREVIEW
// ============================================================================
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.wav': 'audio/wav',
};

function startStaticServer(rootDir, preferredPort = 0) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const parsedUrl = new URL(req.url, 'http://127.0.0.1');
        let pathname = decodeURIComponent(parsedUrl.pathname);
        if (pathname === '/favicon.ico') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (pathname === '/') pathname = '/index.html';

        const safePath = path.normalize(path.join(rootDir, pathname));
        if (!safePath.startsWith(path.normalize(rootDir))) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }

        if (!fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }

        const ext = path.extname(safePath).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Cache-Control': 'no-cache',
        });
        fs.createReadStream(safePath).pipe(res);
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });

    server.on('error', reject);
    server.listen(preferredPort, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

// ============================================================================
// 2. NEURAL TTS SYNTHESIS (EDGE-TTS WARM BARITONE + KOKORO ONNX FALLBACK)
// ============================================================================
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function synthesizeSegmentAudio(text, rawOutPath) {
  // Primary Engine: Microsoft Edge Neural TTS (en-US-AndrewNeural — warm, authoritative American male science baritone)
  if (!globalThis.__edgeTtsDisabled) {
    try {
      const { EdgeTTS } = await import('edge-tts-universal');
      const tts = new EdgeTTS(text, 'en-US-AndrewNeural', {
        rate: '+4%',
        pitch: '-2Hz',
        volume: '+0%',
      });
      const result = await withTimeout(tts.synthesize(), 10000, 'EdgeTTS');
      const arrayBuf = await result.audio.arrayBuffer();
      const buf = Buffer.from(arrayBuf);
      if (buf.length > 512) {
        const mp3Path = `${rawOutPath}.mp3`;
        fs.writeFileSync(mp3Path, buf);
        return { path: mp3Path, engine: 'edge-tts (en-US-AndrewNeural)' };
      }
    } catch (edgeErr) {
      globalThis.__edgeTtsDisabled = true;
      console.warn(`[TTS] Edge-TTS unavailable (${edgeErr.message}); switching to local neural / system TTS...`);
    }
  }

  // Secondary Engine: Local Offline Kokoro-82M ONNX Neural TTS (am_michael — warm American male narrator)
  if (!globalThis.__kokoroDisabled) {
    try {
      if (!globalThis.__kokoroInstance) {
        const { KokoroTTS } = await import('kokoro-js');
        globalThis.__kokoroInstance = await withTimeout(
          KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', { dtype: 'q8', device: 'cpu' }),
          45000,
          'KokoroTTS'
        );
      }
      const audio = await globalThis.__kokoroInstance.generate(text, {
        voice: 'am_michael',
        speed: 1.04,
      });
      const wavPath = `${rawOutPath}.wav`;
      await audio.save(wavPath);
      return { path: wavPath, engine: 'kokoro-js (am_michael)' };
    } catch (kokoroErr) {
      globalThis.__kokoroDisabled = true;
      console.warn(`[TTS] Kokoro-82M fallback unavailable (${kokoroErr.message}); using offline system TTS...`);
    }
  }

  // Offline System Fallback (Linux espeak-ng on ubuntu-latest / Windows SAPI male voice)
  const wavPath = `${rawOutPath}.wav`;
  if (process.platform === 'win32') {
    const escapedText = text.replace(/'/g, "''");
    const escapedPath = wavPath.replace(/'/g, "''");
    const psScript = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SelectVoiceByHints([System.Speech.Synthesis.VoiceGender]::Male); $s.Rate = 1; $s.SetOutputToWaveFile('${escapedPath}'); $s.Speak('${escapedText}'); $s.Dispose()`;
    execFileSync('powershell', ['-NoProfile', '-Command', psScript], { stdio: 'pipe' });
    return { path: wavPath, engine: 'Windows SAPI (Male Narrator)' };
  }

  execFileSync('espeak-ng', ['-v', 'en-us', '-s', '152', '-p', '38', '-w', wavPath, text]);
  return { path: wavPath, engine: 'espeak-ng (en-us)' };
}

function decodeAudioToFloat32Mono(inputFile, maxDurationSec) {
  // First decode & gently trim leading/trailing dead air so speech aligns tightly with beat start
  const trimmedRaw = `${inputFile}.trimmed.f32`;
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      inputFile,
      '-af',
      'silenceremove=start_periods=1:start_silence=0.02:start_threshold=-46dB,areverse,silenceremove=start_periods=1:start_silence=0.04:start_threshold=-46dB,areverse',
      '-ac',
      '1',
      '-ar',
      String(SAMPLE_RATE),
      '-f',
      'f32le',
      trimmedRaw,
    ],
    { stdio: 'pipe' }
  );

  let rawBuf = fs.readFileSync(trimmedRaw);
  let sampleCount = Math.floor(rawBuf.byteLength / 4);
  let clipDur = sampleCount / SAMPLE_RATE;

  // If spoken clip slightly exceeds its beat window, apply smooth pitch-preserving atempo fit (FFmpeg atempo supports up to 2.0)
  if (clipDur > maxDurationSec && maxDurationSec > 0.3) {
    const tempo = Math.min(1.95, (clipDur / maxDurationSec) * 1.03);
    const fittedRaw = `${inputFile}.fitted.f32`;
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'f32le',
        '-ar',
        String(SAMPLE_RATE),
        '-ac',
        '1',
        '-i',
        trimmedRaw,
        '-af',
        `atempo=${tempo.toFixed(4)}`,
        '-f',
        'f32le',
        fittedRaw,
      ],
      { stdio: 'pipe' }
    );
    rawBuf = fs.readFileSync(fittedRaw);
    sampleCount = Math.floor(rawBuf.byteLength / 4);
  }

  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = rawBuf.readFloatLE(i * 4);
  }

  // Short 12ms de-click cosine fade-in/out on each clip
  const fadeSamples = Math.min(Math.floor(SAMPLE_RATE * 0.012), Math.floor(sampleCount * 0.1));
  for (let i = 0; i < fadeSamples; i++) {
    const g = 0.5 - 0.5 * Math.cos((i / fadeSamples) * Math.PI);
    out[i] *= g;
    out[sampleCount - 1 - i] *= g;
  }

  return out;
}

// ============================================================================
// 3. PROCEDURAL FOLEY SFX & OUTDOOR PARK AMBIENCE DSP SYNTHESIZER
// ============================================================================
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0 || 1e-6), 0, 1);
  return t * t * (3 - 2 * t);
}

function addStereoSample(leftBuf, rightBuf, idx, valL, valR) {
  if (idx >= 0 && idx < leftBuf.length) {
    leftBuf[idx] += valL;
    rightBuf[idx] += valR;
  }
}

function synthesizeProceduralFoleyAndAmbience(totalSamples, footsteps) {
  const sfxL = new Float32Array(totalSamples);
  const sfxR = new Float32Array(totalSamples);
  const rng = mulberry32(20261213);

  // --------------------------------------------------------------------------
  // 3a. Outdoor Park Ambience Bed (Soft Breeze through Leaves + Distant Birds)
  // --------------------------------------------------------------------------
  let lpL = 0;
  let lpR = 0;
  let hpL = 0;
  let hpR = 0;
  for (let i = 0; i < totalSamples; i++) {
    const t = i / SAMPLE_RATE;
    const wL = rng() * 2 - 1;
    const wR = rng() * 2 - 1;

    // Gentle band-limited breeze rustle
    lpL += 0.032 * (wL - lpL);
    lpR += 0.032 * (wR - lpR);
    hpL += 0.004 * (lpL - hpL);
    hpR += 0.004 * (lpR - hpR);

    const swell = 0.55 + 0.45 * Math.sin(t * 0.42 + 0.8) * Math.cos(t * 0.19);
    const breezeGain = 0.015 * swell;
    sfxL[i] += (lpL - hpL) * breezeGain;
    sfxR[i] += (lpR - hpR) * breezeGain;
  }

  // Distant subtle backyard songbird chirps (sparse, gentle, spatialized)
  const birdTimes = [0.85, 1.12, 4.35, 7.60, 11.15, 14.40, 14.66, 17.70, 21.10, 24.50, 28.60, 28.88, 30.90];
  for (let b = 0; b < birdTimes.length; b++) {
    const startSample = Math.floor(birdTimes[b] * SAMPLE_RATE);
    const durSamples = Math.floor((0.085 + (b % 3) * 0.025) * SAMPLE_RATE);
    const pan = (b % 2 === 0 ? -0.45 : 0.45);
    const gainL = 0.012 * (1 - pan * 0.5);
    const gainR = 0.012 * (1 + pan * 0.5);
    const baseFreq = 2650 + (b % 4) * 310;
    let phase = 0;

    for (let k = 0; k < durSamples; k++) {
      const u = k / durSamples;
      const env = Math.sin(u * Math.PI) * Math.exp(-u * 1.8);
      const freq = baseFreq + Math.sin(u * Math.PI * 3) * 420 - u * 260;
      phase += (2 * Math.PI * freq) / SAMPLE_RATE;
      const sig = Math.sin(phase) * env;
      addStereoSample(sfxL, sfxR, startSample + k, sig * gainL, sig * gainR);
      // Soft outdoor slap echo 65ms later
      addStereoSample(sfxL, sfxR, startSample + k + 2860, sig * gainR * 0.28, sig * gainL * 0.28);
    }
  }

  // --------------------------------------------------------------------------
  // 3b. Event-Synced Pigeon Footsteps (Sandstone Patio vs. Treadmill Slats)
  // --------------------------------------------------------------------------
  for (const step of footsteps) {
    if (step.time < 0.02 || step.time > 31.8) continue;
    const startIdx = Math.floor(step.time * SAMPLE_RATE);
    const isLeft = step.foot === 'L';
    const pan = clamp((step.x - 1.2) * 0.16, -0.35, 0.45);
    const panL = 1 - Math.max(0, pan) * 0.45;
    const panR = 1 + Math.min(0, pan) * 0.45;

    // Subtle slow-mo attenuation during Beat 3 slow-motion hold (5..9s)
    const slowMoScale = step.time >= 5.0 && step.time <= 9.0 ? 0.72 : 1.0;

    if (!step.onBelt) {
      // Soft avian claw + coral toe-pad tap on sandstone patio tile
      const dur = Math.floor(0.048 * SAMPLE_RATE);
      const fBody = isLeft ? 345 : 372;
      const fClaw = isLeft ? 1680 : 1810;
      for (let k = 0; k < dur; k++) {
        const ts = k / SAMPLE_RATE;
        const noise = rng() * 2 - 1;
        const padThud = Math.sin(2 * Math.PI * fBody * ts) * Math.exp(-ts * 115) * 0.55;
        const clawTick =
          (Math.sin(2 * Math.PI * fClaw * ts) * 0.6 + noise * 0.4) * Math.exp(-ts * 290) * 0.42;
        const sig = (padThud + clawTick) * 0.068 * slowMoScale;
        addStereoSample(sfxL, sfxR, startIdx + k, sig * panL, sig * panR);
      }
    } else {
      // Soft elastomer slat step on mini treadmill belt
      const dur = Math.floor(0.052 * SAMPLE_RATE);
      const fSlat = isLeft ? 228 : 244;
      for (let k = 0; k < dur; k++) {
        const ts = k / SAMPLE_RATE;
        const noise = rng() * 2 - 1;
        const slatThud = Math.sin(2 * Math.PI * fSlat * ts) * Math.exp(-ts * 95) * 0.65;
        const rubberTap = noise * Math.exp(-ts * 220) * 0.25;
        const sig = (slatThud + rubberTap) * 0.058;
        addStereoSample(sfxL, sfxR, startIdx + k, sig * panL, sig * panR);
      }
    }
  }

  // --------------------------------------------------------------------------
  // 3c. Mini Treadmill Mechanical Whirring & Slat Whisper (15.0s .. 27.2s)
  // --------------------------------------------------------------------------
  const tmStart = Math.floor(15.0 * SAMPLE_RATE);
  const tmEnd = Math.min(totalSamples, Math.floor(27.2 * SAMPLE_RATE));
  let motorPh1 = 0;
  let motorPh2 = 0;
  let whirFilter = 0;

  for (let i = tmStart; i < tmEnd; i++) {
    const t = i / SAMPLE_RATE;
    const beltActive = smoothstep(15.0, 16.4, t) * (1.0 - smoothstep(26.10, 27.15, t));
    // Audibility rises smoothly as camera cranes over to treadmill at 16s
    const camProximity = smoothstep(15.6, 17.6, t) * (1.0 - smoothstep(26.2, 27.15, t));
    const amp = beltActive * camProximity;
    if (amp <= 0.0005) continue;

    const motorFreq = 112 + 26 * beltActive;
    motorPh1 += (2 * Math.PI * motorFreq) / SAMPLE_RATE;
    motorPh2 += (2 * Math.PI * motorFreq * 2.0) / SAMPLE_RATE;

    const n = rng() * 2 - 1;
    whirFilter += 0.08 * (n - whirFilter);

    // Subtle rhythmic slat pass modulation (~11.5 slats/sec at 0.30 m/s)
    const slatMod = 0.82 + 0.18 * Math.sin(2 * Math.PI * 11.5 * t);
    const hum = (Math.sin(motorPh1) * 0.45 + Math.sin(motorPh2) * 0.25 + whirFilter * 0.42 * slatMod) * 0.024 * amp;
    sfxL[i] += hum * 0.92;
    sfxR[i] += hum * 1.08;
  }

  // --------------------------------------------------------------------------
  // 3d. Crisp Digital UI Clicks, Reticle Locks & Whooshes
  // --------------------------------------------------------------------------
  function addUiTone(atSec, durSec, fStart, fEnd, gain = 0.055) {
    const s0 = Math.floor(atSec * SAMPLE_RATE);
    const len = Math.floor(durSec * SAMPLE_RATE);
    let ph = 0;
    for (let k = 0; k < len; k++) {
      const u = k / len;
      const env = Math.sin(Math.min(1, u * 6) * Math.PI * 0.5) * Math.exp(-u * 4.2);
      const f = fStart + (fEnd - fStart) * u;
      ph += (2 * Math.PI * f) / SAMPLE_RATE;
      const sig = (Math.sin(ph) + 0.25 * Math.sin(ph * 2)) * env * gain;
      addStereoSample(sfxL, sfxR, s0 + k, sig, sig);
    }
  }

  function addSoftWhoosh(atSec, durSec, centerFreq = 620, gain = 0.055) {
    const s0 = Math.floor(atSec * SAMPLE_RATE);
    const len = Math.floor(durSec * SAMPLE_RATE);
    let bp = 0;
    let lp = 0;
    for (let k = 0; k < len; k++) {
      const u = k / len;
      const env = Math.sin(u * Math.PI) * Math.pow(1 - u * 0.3, 1.4);
      const cutoff = clamp((2 * Math.PI * (centerFreq * (0.65 + 0.85 * Math.sin(u * Math.PI)))) / SAMPLE_RATE, 0.01, 0.65);
      const n = rng() * 2 - 1;
      lp += cutoff * (n - lp);
      bp += cutoff * (lp - bp);
      const sig = (lp - bp) * env * gain * 3.2;
      addStereoSample(sfxL, sfxR, s0 + k, sig * 0.95, sig * 1.05);
    }
  }

  // Beat 2 (3.10s): Eye target reticle snap lock + plumb-line drop sweep
  addUiTone(3.10, 0.09, 1320, 1980, 0.052);
  addUiTone(3.19, 0.14, 1980, 2640, 0.042);
  addUiTone(3.34, 0.32, 920, 440, 0.028);

  // Beat 3 (5.08s): Hold Phase freeze & chest displacement vector node ping
  addUiTone(5.08, 0.18, 1046.5, 1046.5, 0.044);
  addUiTone(5.22, 0.12, 1568.0, 1568.0, 0.030);

  // Beat 4 (9.00s): Rapid neck thrust aerodynamic whoosh + triple chevron ticks + stride bracket lock
  addSoftWhoosh(8.98, 0.42, 740, 0.065);
  addUiTone(9.14, 0.06, 1760, 1880, 0.036);
  addUiTone(9.26, 0.06, 1880, 2020, 0.038);
  addUiTone(9.38, 0.07, 2020, 2240, 0.040);
  addUiTone(9.50, 0.11, 1180, 1480, 0.035);

  // Beat 5 (12.06s): "RETINA VIEW" circular PiP HUD lens pop-open
  addSoftWhoosh(12.04, 0.26, 980, 0.045);
  addUiTone(12.10, 0.12, 1174.6, 1760.0, 0.046);

  // Beat 6 (15.90s): HUD overlays retract smoothly
  addUiTone(15.90, 0.24, 1320, 660, 0.030);

  // Beat 8 (22.08s): Stationary Retina Proof lock & "0 mm SHIFT" badge chime
  addUiTone(22.08, 0.14, 880, 1320, 0.045);
  addUiTone(22.20, 0.22, 1320, 1760, 0.038);

  // Beat 9 (25.92s): HUD overlays fade out
  addUiTone(25.92, 0.24, 1100, 550, 0.026);

  return { sfxL, sfxR };
}

function writeStereoWav16Bit(filePath, leftFloat, rightFloat) {
  const numSamples = leftFloat.length;
  const numChannels = 2;
  const bytesPerSample = 2;
  const dataBytes = numSamples * numChannels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataBytes);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * numChannels * bytesPerSample, 28);
  buf.writeUInt16LE(numChannels * bytesPerSample, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const sL = Math.max(-1, Math.min(1, leftFloat[i]));
    const sR = Math.max(-1, Math.min(1, rightFloat[i]));
    buf.writeInt16LE(Math.round(sL * 32767), offset);
    buf.writeInt16LE(Math.round(sR * 32767), offset + 2);
    offset += 4;
  }

  fs.writeFileSync(filePath, buf);
}

async function generateMasterAudioTrack(footsteps) {
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  const totalSamples = Math.round(DURATION_SEC * SAMPLE_RATE);
  const voiceTrack = new Float32Array(totalSamples);

  console.log('[Audio] Synthesizing 9 event-synced narration segments...');
  let usedEngine = '';

  for (const seg of NARRATION_SEGMENTS) {
    const segBase = path.join(BUILD_DIR, `tts_seg_${seg.index}`);
    const { path: rawAudioPath, engine } = await synthesizeSegmentAudio(seg.spoken, segBase);
    usedEngine = engine;

    const maxWindow = seg.end - seg.start;
    const pcm = decodeAudioToFloat32Mono(rawAudioPath, maxWindow);
    const startSample = Math.floor(seg.start * SAMPLE_RATE);

    // Peak-normalize individual segment cleanly to 0.82 so voice level is rock-steady across all 9 beats
    let peak = 0.001;
    for (let i = 0; i < pcm.length; i++) {
      const a = Math.abs(pcm[i]);
      if (a > peak) peak = a;
    }
    const normGain = 0.82 / peak;

    for (let i = 0; i < pcm.length && startSample + i < totalSamples; i++) {
      voiceTrack[startSample + i] += pcm[i] * normGain;
    }

    console.log(
      `  -> Beat ${seg.index + 1} [${seg.start.toFixed(2)}s..${(seg.start + pcm.length / SAMPLE_RATE).toFixed(2)}s / limit ${seg.end.toFixed(2)}s]`
    );
  }
  console.log(`[Audio] Voiceover synthesized via ${usedEngine}`);

  console.log(`[Audio] Synthesizing procedural foley (${footsteps.length} footsteps, treadmill whir, UI reticles, park ambience)...`);
  const { sfxL, sfxR } = synthesizeProceduralFoleyAndAmbience(totalSamples, footsteps);

  // Smooth sidechain-style envelope follower to gently duck background SFX by ~3.5 dB under active speech
  const mixL = new Float32Array(totalSamples);
  const mixR = new Float32Array(totalSamples);
  let voiceEnv = 0;

  for (let i = 0; i < totalSamples; i++) {
    const t = i / SAMPLE_RATE;
    const vAbs = Math.abs(voiceTrack[i]);
    const coeff = vAbs > voiceEnv ? 0.008 : 0.00045;
    voiceEnv += coeff * (vAbs - voiceEnv);

    const sfxDuck = 1.0 - Math.min(0.36, voiceEnv * 0.55);
    // Final 0.5s master fade-out matching 32.0s..32.5s visual fade to black
    const endFade = t >= 32.0 ? 1.0 - smoothstep(32.0, 32.5, t) : 1.0;

    // Soft tanh limiter prevents any transient clipping prior to loudnorm
    const rawL = (voiceTrack[i] * 0.86 + sfxL[i] * sfxDuck) * endFade;
    const rawR = (voiceTrack[i] * 0.86 + sfxR[i] * sfxDuck) * endFade;
    mixL[i] = Math.tanh(rawL);
    mixR[i] = Math.tanh(rawR);
  }

  const rawMixWav = path.join(BUILD_DIR, 'raw_mix.wav');
  const masterWav = path.join(BUILD_DIR, 'master_audio.wav');
  writeStereoWav16Bit(rawMixWav, mixL, mixR);

  // Broadcast EBU R128 / YouTube Shorts / Reels loudness normalization (-16 LUFS, -1.5 dBTP)
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      rawMixWav,
      '-af',
      'loudnorm=I=-16:TP=-1.5:LRA=7',
      '-ar',
      String(SAMPLE_RATE),
      '-ac',
      '2',
      masterWav,
    ],
    { stdio: 'pipe' }
  );

  console.log(`[Audio] Master stereo soundtrack ready: ${masterWav}`);
  return masterWav;
}

// ============================================================================
// 4. DETERMINISTIC HEADLESS PUPPETEER + FFMPEG STREAMING RENDER PIPELINE
// ============================================================================
async function main() {
  const args = process.argv.slice(2);
  const serveOnly = args.includes('--serve-only');
  const maxFramesArg = args.find((a) => a.startsWith('--frames='));
  const frameLimit = maxFramesArg ? parseInt(maxFramesArg.split('=')[1], 10) : TOTAL_FRAMES;

  const { server, url } = await startStaticServer(__dirname, serveOnly ? 8080 : 0);
  console.log(`[Server] Serving project at ${url}`);

  if (serveOnly) {
    console.log('[Server] Preview server active. Open in browser to watch live.');
    return;
  }

  console.log('[Browser] Launching headless Chrome at 1080x1920 (deviceScaleFactor=1)...');
  const launchArgs = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    '--enable-unsafe-swiftshader',
    `--window-size=${WIDTH},${HEIGHT}`,
  ];

  // On headless Linux CI without a physical GPU (e.g. GitHub Actions ubuntu-latest), explicitly select ANGLE SwiftShader
  if (process.platform === 'linux' && (process.env.GITHUB_ACTIONS === 'true' || !process.env.DISPLAY)) {
    launchArgs.push('--use-gl=angle', '--use-angle=swiftshader');
  }

  let executablePath;
  try {
    const pupPath = puppeteer.executablePath();
    if (typeof pupPath === 'string' && pupPath.length > 0 && fs.existsSync(pupPath)) {
      executablePath = pupPath;
    }
  } catch {
    // Fallback to system Chrome discovery below
  }
  if (!executablePath) {
    const candidates = [
      process.env.CHROME_PATH,
      process.env.PUPPETEER_EXECUTABLE_PATH,
      '/usr/bin/google-chrome-stable',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium-browser',
      '/usr/bin/chromium',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    ].filter((p) => typeof p === 'string' && p.length > 0);
    executablePath = candidates.find((p) => fs.existsSync(p));
  }

  const browser = await puppeteer.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    defaultViewport: {
      width: WIDTH,
      height: HEIGHT,
      deviceScaleFactor: 1,
    },
    args: launchArgs,
  });

  try {
    const page = await browser.newPage();
    page.on('pageerror', (err) => {
      console.error('[PageError]', err);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        console.error('[BrowserConsole]', msg.text());
      }
    });

    await page.goto(`${url}/index.html?capture=1`, { waitUntil: 'networkidle0', timeout: 60000 });
    await page.waitForFunction('window.__SCENE_READY__ === true && typeof window.renderFrame === "function"', {
      timeout: 60000,
    });
    console.log('[Scene] Three.js WebGL scene, PBR procedural textures, and kinematics initialized.');

    // Query exact deterministic footstep events from the Three.js biomechanical solver
    const audioSync = await page.evaluate(() => window.getAudioSyncEvents());
    const masterAudioPath = await generateMasterAudioTrack(audioSync.footsteps);

    const effectiveDuration = (frameLimit / FPS).toFixed(4);
    console.log(
      `[Render] Piping ${frameLimit} deterministic frames (${WIDTH}x${HEIGHT} @ ${FPS}fps, ${effectiveDuration}s) + master audio into FFmpeg...`
    );

    const ffmpegArgs = [
      '-y',
      '-hide_banner',
      '-loglevel',
      'warning',
      '-f',
      'image2pipe',
      '-vcodec',
      'png',
      '-framerate',
      String(FPS),
      '-i',
      '-',
      '-i',
      masterAudioPath,
      '-c:v',
      'libx264',
      '-preset',
      'medium',
      '-crf',
      '17',
      '-pix_fmt',
      'yuv420p',
      '-profile:v',
      'high',
      '-level',
      '4.2',
      '-r',
      String(FPS),
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-movflags',
      '+faststart',
      '-t',
      effectiveDuration,
      OUTPUT_MP4,
    ];

    const ffmpegProc = spawn('ffmpeg', ffmpegArgs, {
      stdio: ['pipe', 'inherit', 'inherit'],
    });

    const ffmpegDone = new Promise((resolve, reject) => {
      ffmpegProc.on('error', reject);
      ffmpegProc.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`FFmpeg exited with non-zero code ${code}`));
      });
    });

    const tStart = Date.now();
    for (let frame = 0; frame < frameLimit; frame++) {
      const timeInSeconds = frame / FPS;

      await page.evaluate((t) => {
        window.renderFrame(t);
      }, timeInSeconds);

      const pngBuffer = await page.screenshot({
        type: 'png',
        optimizeForSpeed: true,
        clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT },
      });

      const canContinue = ffmpegProc.stdin.write(pngBuffer);
      if (!canContinue) {
        await new Promise((resolve) => ffmpegProc.stdin.once('drain', resolve));
      }

      if ((frame + 1) % 120 === 0 || frame + 1 === frameLimit) {
        const elapsedSec = (Date.now() - tStart) / 1000;
        const rate = (frame + 1) / Math.max(0.001, elapsedSec);
        const etaSec = (frameLimit - (frame + 1)) / Math.max(0.01, rate);
        console.log(
          `  [Frame ${String(frame + 1).padStart(4, ' ')}/${frameLimit}] t=${timeInSeconds.toFixed(2)}s | ${rate.toFixed(1)} fps | ETA ${etaSec.toFixed(0)}s`
        );
      }
    }

    ffmpegProc.stdin.end();
    await ffmpegDone;

    const stats = fs.statSync(OUTPUT_MP4);
    console.log(
      `[Done] Rendered ${OUTPUT_MP4} (${(stats.size / (1024 * 1024)).toFixed(2)} MB, ${WIDTH}x${HEIGHT} @ ${FPS}fps)`
    );
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error('[Fatal Render Error]', err);
  process.exit(1);
});
