/* ══════════════════════════════════════════════════════════
   videoProcessing.js — the Drive course pipeline's FFmpeg work

   Used by the new-from-drive course-creation pipeline. The Vercel
   side hands us a Drive file id + the fixed recipe of every course
   from outside CourseLina (founder 2026-11-29). We:
     1. Stream-download the file from Drive into /tmp.
     2. Run silencedetect to find true leading + trailing silence
        (not interstitial pauses — we keep those).
     3. Trim the file with `-c copy` (stream copy, fast).
     4. Clean + level the speech (DeepFilterNet + loudnorm).
     5. Burn our watermark + logo and the warning strip at a random
        second (one full re-encode to 1920×1080 8-bit High).
     6. Build a 1-second tail clip (last frame held + fade) encoded to
        match the main's params.
     7. SMART CONCAT: stream-copy main + tail via the concat demuxer.
     8. FALLBACK CONCAT: if the main is HEVC, VFR, has avc3-inline
        params, non-AAC audio, or an exotic H.264 profile we can't
        reproduce, full-re-encode every segment to a fixed standard
        before stream-copy concat. Slower but always correct.
     9. Hand the final file off to bunnyTus for upload.
    10. Clean up /tmp.

   No intro: it was dropped for good on 2026-11-29.

   Founder rule (2026-05-07): silence trim only kills TRUE leading +
   trailing silence (the dead space before the speaker starts and
   after the last word). Speech pauses inside the lecture are
   preserved. Last-frame hold + fade-out emulate the founder's
   original Adobe montage outro.
   ══════════════════════════════════════════════════════════ */

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

const ffmpegPath = require("@ffmpeg-installer/ffmpeg").path;
const ffprobePath = require("@ffprobe-installer/ffprobe").path;

// DeepFilterNet speech denoise (founder-approved 2026-06-15). Reused here
// so the new-from-drive pipeline (processLecture) cleans audio with the
// SAME settings as the standalone reprocess pipeline (processLessonVideo).
// audioEnhance.js only requires bunnyTus, so there's no load-order cycle.
const { ensureDeepFilter, denoiseVideoAudio } = require("./audioEnhance");

// The burned-in watermark is a full-frame overlay, so the lecture body is
// forced to this canonical size before compositing — matches the founder's
// 1920×1080 transparent PNG and the existing concat standard (stretch, no
// aspect-ratio preservation). Founder rule 2026-06-16.
const WATERMARK_WIDTH = 1920;
const WATERMARK_HEIGHT = 1080;

// Silence detection — the previous values (-35 dB, 0.5 s) were too
// aggressive: lecturer pauses 1-2s mid-sentence at -40 dB got flagged
// as silence and the trim chopped 80% of the content (test job 8).
// -50 dB only catches the actual mic noise floor; 2s requires a real
// breath-pause-end, not a sentence breath.
const TRIM_THRESHOLD_DB = -50;
const TRIM_MIN_DURATION = 2.0;

const TAIL_HOLD_SECONDS = 0.5; // hold last frame
const TAIL_FADE_SECONDS = 0.5; // fade to black over

/* ─── Process spawn helper ──────────────────────────────────── */

function runProcess(bin, args, { onStderr } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (b) => {
      stdout += b.toString();
    });
    proc.stderr.on("data", (b) => {
      const text = b.toString();
      stderr += text;
      if (onStderr) onStderr(text);
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${bin} exited ${code}: ${stderr.slice(-1000)}`));
    });
  });
}

/* ─── ffprobe duration ──────────────────────────────────────── */

async function probeDurationSeconds(file) {
  const { stdout } = await runProcess(ffprobePath, [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    file,
  ]);
  const seconds = Number(String(stdout).trim());
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`bad duration from ffprobe: ${stdout}`);
  }
  return seconds;
}

/* ─── ffprobe full stream params (smart-concat) ──────────────────
 *
 * Returns codec/profile/level/fps/timebase/pix_fmt/audio params so
 * the smart-concat path can encode the tail to MATCH the main video
 * exactly, then stream-copy the main body untouched ("smart rendering":
 * encode only the 1s boundary, bit-copy the long middle).
 */
async function probeStreamParams(file) {
  const { stdout } = await runProcess(ffprobePath, [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_streams",
    "-show_format",
    file,
  ]);
  const json = JSON.parse(stdout);
  const v = json.streams.find((s) => s.codec_type === "video");
  const a = json.streams.find((s) => s.codec_type === "audio");
  if (!v) throw new Error("no video stream in input");
  return {
    duration: Number(json.format?.duration ?? 0),
    video: {
      codec: v.codec_name,
      profile: v.profile,
      level: v.level,
      width: v.width,
      height: v.height,
      pixFmt: v.pix_fmt,
      fps: v.r_frame_rate,
      avgFps: v.avg_frame_rate,
      timeBase: v.time_base,
      tag: v.codec_tag_string,
      hasBFrames: v.has_b_frames,
    },
    audio: a
      ? {
          codec: a.codec_name,
          profile: a.profile,
          sampleRate: Number(a.sample_rate),
          channels: a.channels,
          channelLayout: a.channel_layout,
        }
      : null,
  };
}

/** True if r_frame_rate and avg_frame_rate disagree by >0.5 fps —
 *  classic VFR signature. Stream-copy concat across VFR boundaries
 *  drifts audio over long durations, so we full-re-encode VFR sources. */
function isVariableFramerate(params) {
  if (!params.video.fps || !params.video.avgFps) return false;
  const parseRate = (s) => {
    const [n, d] = s.split("/").map(Number);
    return d ? n / d : n;
  };
  const r = parseRate(params.video.fps);
  const a = parseRate(params.video.avgFps);
  if (!Number.isFinite(r) || !Number.isFinite(a)) return false;
  return Math.abs(r - a) > 0.5;
}

/** Returns a string reason if this source needs full-re-encode
 *  fallback instead of smart-concat, or null if smart-concat is safe.
 *
 *  Smart-concat needs all segments to share codec/profile/audio-codec
 *  exactly. The tail is encoded to match the main, but if
 *  the main's params land outside what the matched-encode flags can
 *  produce (HEVC, VFR, avc3-inline-params, non-AAC audio, exotic
 *  profile not in the map), we bail out and full-re-encode everything. */
function needsFullReencodeFallback(params) {
  if (params.video.codec === "hevc") return "hevc_source";
  if (params.video.codec !== "h264") return `non_h264_${params.video.codec}`;
  if (params.video.tag === "avc3") return "avc3_inline_params";
  if (isVariableFramerate(params)) return "vfr_source";
  if (!params.audio) return "no_audio_stream";
  if (params.audio.codec !== "aac") return `non_aac_audio_${params.audio.codec}`;
  // Profile must be one our matched-encode mapping understands.
  const supportedProfiles = new Set([
    "High",
    "Main",
    "Baseline",
    "Constrained Baseline",
    "High 10",
  ]);
  if (params.video.profile && !supportedProfiles.has(params.video.profile)) {
    return `unsupported_profile_${params.video.profile}`;
  }
  return null;
}

/** Builds the libx264 + AAC ffmpeg flag array that produces output
 *  matching `target` (probed from the main video) so segments can be
 *  stream-copy-concatenated. Profile string mapping handles common
 *  ffprobe outputs ("High", "Main", "Baseline", "Constrained Baseline").
 */
function buildMatchedEncodeArgs(target) {
  const v = target.video;
  const a = target.audio;

  const profileMap = {
    High: "high",
    Main: "main",
    Baseline: "baseline",
    "Constrained Baseline": "baseline",
    "High 10": "high10",
  };
  const profile = profileMap[v.profile] || "high";
  // ffprobe reports level as integer (40 = 4.0). x264 wants "4.0".
  const level = v.level ? (Number(v.level) / 10).toFixed(1) : "4.0";

  // r_frame_rate "30000/1001" → pass straight to ffmpeg -r
  const fpsRatio = v.fps || "30/1";
  const [fpsN, fpsD] = fpsRatio.split("/").map(Number);
  const fpsValue = fpsD ? fpsN / fpsD : fpsN;
  const gop = Math.max(1, Math.round(fpsValue));

  // Time base "1/15360" → timescale 15360 for -video_track_timescale
  const [, tbD] = (v.timeBase || "1/15360").split("/").map(Number);
  const timescale = Number.isFinite(tbD) && tbD > 0 ? tbD : 15360;

  return {
    fpsRatio,
    gop,
    timescale,
    profile,
    level,
    width: v.width,
    height: v.height,
    pixFmt: v.pixFmt || "yuv420p",
    audioSampleRate: a?.sampleRate || 44100,
    audioChannels: a?.channels || 2,
  };
}

/** Re-encodes one input to exactly match `target` params so it can be
 *  stream-copy-concatenated with segments that already use those params.
 *  RAM-tightened for Render Standard headroom (peaks ~150-180 MB at
 *  1080p with these flags). */
async function reencodeToMatch(inputFile, outputFile, target) {
  await runProcess(ffmpegPath, [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    inputFile,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "20",
    "-profile:v",
    target.profile,
    "-level:v",
    target.level,
    "-pix_fmt",
    target.pixFmt,
    "-r",
    target.fpsRatio,
    "-vsync",
    "cfr",
    "-video_track_timescale",
    String(target.timescale),
    // Closed-GOP at 1s, no B-frames, no lookahead — segments splice
    // cleanly and RAM stays bounded.
    "-x264-params",
    `keyint=${target.gop}:min-keyint=${target.gop}:scenecut=0:open-gop=0:rc-lookahead=0:ref=1:bframes=0:sync-lookahead=0:sliced-threads=0`,
    "-me_method",
    "dia",
    "-trellis",
    "0",
    "-vf",
    `scale=${target.width}:${target.height},setsar=1,setpts=PTS-STARTPTS,format=${target.pixFmt}`,
    "-c:a",
    "aac",
    "-profile:a",
    "aac_low",
    "-ar",
    String(target.audioSampleRate),
    "-ac",
    String(target.audioChannels),
    "-af",
    "aresample=async=1:first_pts=0,asetpts=PTS-STARTPTS",
    // avc1 codec tag (not avc3) so SPS/PPS sit in the moov box where
    // the concat demuxer expects them. Without this libx264 can emit
    // avc3 on some builds, which doesn't concat cleanly with avc1
    // sources.
    "-tag:v",
    "avc1",
    "-movflags",
    "+faststart",
    "-threads",
    "1",
    outputFile,
  ]);
}

/** Verifies all segments share the codec params that the concat
 *  demuxer + stream-copy require. Throws with a precise diff if any
 *  segment drifts — better than producing a video that plays in some
 *  browsers and fails silently in others (Safari rejects mismatched
 *  SPS without surfacing an error). */
async function assertConcatCompatible(segments) {
  if (segments.length < 2) return;
  const probes = await Promise.all(segments.map(probeStreamParams));
  const fingerprint = (p) =>
    JSON.stringify({
      codec: p.video.codec,
      profile: p.video.profile,
      width: p.video.width,
      height: p.video.height,
      pixFmt: p.video.pixFmt,
      fps: p.video.fps,
      audioCodec: p.audio?.codec,
      audioSampleRate: p.audio?.sampleRate,
      audioChannels: p.audio?.channels,
    });
  const ref = fingerprint(probes[0]);
  for (let i = 1; i < probes.length; i++) {
    const got = fingerprint(probes[i]);
    if (got !== ref) {
      throw new Error(
        `concat compat check failed at segment ${i} (${segments[i]}):\nexpected ${ref}\ngot      ${got}`,
      );
    }
  }
}

/* ─── silencedetect → trim window ───────────────────────────── */

/** Parse ffmpeg silencedetect log lines + figure out where the
 *  first real audio starts and where the last real audio ends.
 *  Returns { trimStart, trimEnd } in seconds, both inclusive. */
async function detectSilenceBoundaries(file, durationSeconds, keepTailSeconds = 0) {
  // ffmpeg writes silencedetect output on stderr. We don't need a
  // re-encoded file, so we use `-f null -` to discard frames.
  const { stderr } = await runProcess(ffmpegPath, [
    "-hide_banner",
    "-nostats",
    "-i",
    file,
    "-af",
    `silencedetect=noise=${TRIM_THRESHOLD_DB}dB:d=${TRIM_MIN_DURATION}`,
    "-f",
    "null",
    "-",
  ]).catch((e) => {
    // ffmpeg may exit non-zero on malformed audio; we still want
    // whatever silence info it printed.
    return { stderr: String(e.message ?? "") };
  });

  // [silencedetect @ 0x...] silence_start: 0
  // [silencedetect @ 0x...] silence_end: 1.234 | silence_duration: 1.234
  const events = [];
  for (const line of stderr.split(/\r?\n/)) {
    let m = line.match(/silence_start:\s*(-?\d+(?:\.\d+)?)/);
    if (m) events.push({ kind: "start", t: Number(m[1]) });
    m = line.match(/silence_end:\s*(-?\d+(?:\.\d+)?)/);
    if (m) events.push({ kind: "end", t: Number(m[1]) });
  }

  // Leading silence: only counts if it starts within the first 0.2s
  // (i.e. genuine dead air at the very beginning).
  let trimStart = 0;
  if (events.length >= 2 && events[0].kind === "start" && events[0].t <= 0.2) {
    if (events[1].kind === "end") {
      trimStart = Math.max(0, events[1].t);
    }
  }

  // Trailing silence: trim the silence that runs to the very end of the
  // file, but KEEP the last `keepTailSeconds` of it.
  //
  // Founder rule 2026-06-17: "write N → keep EXACTLY N seconds of the
  // silent ending; if the trailing silence is shorter than N, keep all of
  // it; N=0 → trim ALL the trailing silence." There is deliberately NO
  // upper bound on how long the trailing silence may be — a 60s silent
  // practical-assignment image with keepTailSeconds=10 keeps 10s and trims
  // the other 50s. We only act on silence that actually reaches EOF
  // (reachesEof) so a mid-lecture pause is never mistaken for the ending.
  let trimEnd = durationSeconds;
  const keep = Math.max(0, Number(keepTailSeconds) || 0);
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].kind === "start") {
      const candidate = events[i].t;
      const matchingEnd = events
        .slice(i + 1)
        .find((e) => e.kind === "end");
      const endsAt = matchingEnd?.t ?? durationSeconds;
      const reachesEof = endsAt >= durationSeconds - 0.5;
      if (reachesEof) {
        // Cut point = where the speech stopped (candidate). Keep exactly
        // `keep` seconds of the silent tail after it, capped at the real
        // end of the file so "keep 10s" when only 5s of silence remain
        // keeps 5s. keep === 0 trims all the trailing silence.
        const cut = Math.max(trimStart + 1, candidate);
        trimEnd = Math.min(durationSeconds, cut + keep);
      }
      break;
    }
  }

  return { trimStart, trimEnd };
}

/* ─── Stream-copy trim ──────────────────────────────────────── */

async function trimStreamCopy(inputFile, outputFile, trimStart, trimEnd) {
  // -ss BEFORE -i is fast (seek to nearest keyframe before decoding).
  // -to is exclusive; we use the absolute timestamp.
  const args = ["-y", "-hide_banner", "-loglevel", "error"];
  if (trimStart > 0) args.push("-ss", String(trimStart));
  args.push("-i", inputFile);
  if (trimEnd > trimStart) {
    // -t is duration relative to the new start
    args.push("-t", String(trimEnd - trimStart));
  }
  args.push("-c", "copy", "-avoid_negative_ts", "make_zero", outputFile);
  await runProcess(ffmpegPath, args);
}

/* ─── Build a 1s tail clip: last frame held + fade ──────────── */

async function buildTailClip(sourceFile, outputFile, target) {
  // Step 1: extract last frame as PNG
  const tmpPng = outputFile + ".lastframe.png";
  const { stdout: durRaw } = await runProcess(ffprobePath, [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    sourceFile,
  ]);
  const sourceDuration = Number(durRaw.trim());
  await runProcess(ffmpegPath, [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-ss",
    String(Math.max(0, sourceDuration - 0.1)),
    "-i",
    sourceFile,
    "-frames:v",
    "1",
    "-q:v",
    "2",
    tmpPng,
  ]);
  // The picture can end a little before the sound does, so the seek above
  // lands past the last frame and writes nothing. Walk the last few seconds
  // instead and keep whatever frame comes last.
  const gotFrame = await fsp
    .stat(tmpPng)
    .then((s) => s.size > 0)
    .catch(() => false);
  if (!gotFrame) {
    await runProcess(ffmpegPath, [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-sseof",
      "-10",
      "-i",
      sourceFile,
      "-update",
      "1",
      "-q:v",
      "2",
      tmpPng,
    ]);
  }

  // Step 2: render TAIL_HOLD + TAIL_FADE seconds of video from that
  // single frame, with fade-to-black over the second half.
  // The encode params come from the MAIN video (target) so this
  // clip can be stream-copy-concatenated to the main without re-
  // encoding the main itself. That's the smart-concat principle:
  // re-encode only the boundary segment (the tail), bit-copy
  // the long middle.
  const totalSeconds = TAIL_HOLD_SECONDS + TAIL_FADE_SECONDS;
  const fadeStart = TAIL_HOLD_SECONDS;
  const fadeDur = TAIL_FADE_SECONDS;

  const channelLayout = target.audioChannels === 1 ? "mono" : "stereo";

  await runProcess(ffmpegPath, [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-loop",
    "1",
    "-t",
    String(totalSeconds),
    "-i",
    tmpPng,
    "-f",
    "lavfi",
    "-t",
    String(totalSeconds),
    "-i",
    `anullsrc=channel_layout=${channelLayout}:sample_rate=${target.audioSampleRate}`,
    "-vf",
    `fade=t=out:st=${fadeStart}:d=${fadeDur},scale=${target.width}:${target.height},setsar=1,format=${target.pixFmt}`,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "23",
    "-profile:v",
    target.profile,
    "-level:v",
    target.level,
    "-pix_fmt",
    target.pixFmt,
    "-r",
    target.fpsRatio,
    "-vsync",
    "cfr",
    "-video_track_timescale",
    String(target.timescale),
    "-x264-params",
    `keyint=${target.gop}:min-keyint=${target.gop}:scenecut=0:open-gop=0:rc-lookahead=0:ref=1:bframes=0:sync-lookahead=0:sliced-threads=0`,
    "-me_method",
    "dia",
    "-trellis",
    "0",
    "-c:a",
    "aac",
    "-profile:a",
    "aac_low",
    "-ar",
    String(target.audioSampleRate),
    "-ac",
    String(target.audioChannels),
    "-tag:v",
    "avc1",
    "-shortest",
    "-movflags",
    "+faststart",
    "-threads",
    "1",
    outputFile,
  ]);

  await fsp.unlink(tmpPng).catch(() => {});
}

/* ─── Concat multiple files into one ─────────────────────────── */

/** Re-encode a single input to a standardized format so concat
 *  demuxer can stream-copy it later without artifacts. Founder rule:
 *  1920x1080 stretched (no aspect-ratio preservation), 30 fps,
 *  yuv420p, AAC stereo 44.1 kHz.
 *
 *  Memory tuning (FFmpeg expert review, 2026-05-07): with the flags
 *  below libx264 veryfast at 1080p peaks ~150-200 MB. The expensive
 *  bits cut: rc-lookahead 10 (saves ~40 MB, was 40), refs 1 (saves
 *  ~20 MB), bf 0 (no B-frames → no reorder buffer), me_method dia
 *  (smallest motion-estimation window), trellis 0. Combined headroom
 *  is enough to fit Node + ffmpeg under Render Starter's 512 MB cap.
 *
 *  -video_track_timescale 90000 + aligned keyframes lets phase-2
 *  concat-demuxer stream-copy reliably across boundaries. */
async function normalizeForConcat(inputFile, outputFile) {
  await runProcess(ffmpegPath, [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    inputFile,
    "-vf",
    "scale=1920:1080,setsar=1,fps=30,format=yuv420p",
    "-af",
    "aresample=44100:async=1:first_pts=0,aformat=channel_layouts=stereo",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "23",
    // RAM-trimming x264 flags
    "-x264-params",
    "rc-lookahead=10:ref=1:bframes=0:sync-lookahead=0:sliced-threads=0",
    "-me_method",
    "dia",
    "-trellis",
    "0",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    // GOP every second so concat boundaries align with keyframes.
    "-g",
    "30",
    "-keyint_min",
    "30",
    "-sc_threshold",
    "0",
    // Stable timebase for clean concat seams across inputs.
    "-video_track_timescale",
    "90000",
    "-vsync",
    "cfr",
    "-max_muxing_queue_size",
    "256",
    "-movflags",
    "+faststart",
    "-threads",
    "1",
    outputFile,
  ]);
}

async function runConcatDemuxer(segments, listFile, outputFile) {
  const listBody = segments
    .map((f) => `file '${f.replace(/'/g, "'\\''")}'`)
    .join("\n");
  await fsp.writeFile(listFile, listBody, "utf8");
  try {
    await runProcess(ffmpegPath, [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-fflags",
      "+genpts",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      listFile,
      "-c",
      "copy",
      "-avoid_negative_ts",
      "make_zero",
      "-movflags",
      "+faststart",
      outputFile,
    ]);
  } finally {
    await fsp.unlink(listFile).catch(() => {});
  }
}

/** SMART CONCAT — the fast path.
 *
 *  Re-encodes ONLY the tail (~1 s) to match the main video's exact codec
 *  params (unless it was already built against them), then bit-copies the
 *  entire main body via the concat demuxer with `-c copy`. A 30-min main
 *  video adds ~0 seconds of encode time.
 *
 *  Caller must pass `target` produced by buildMatchedEncodeArgs() on
 *  the main video. The main file is stream-copied as-is.
 */
async function smartConcat({
  mainFile,
  tailFile,
  tailAlreadyMatched, // tail is built post-target so it's already matched
  outputFile,
  workDir,
  target,
}) {
  const segments = [mainFile];
  const cleanups = [];

  if (tailFile) {
    if (tailAlreadyMatched) {
      segments.push(tailFile);
    } else {
      const tailNorm = path.join(
        workDir,
        `tail-norm-${crypto.randomBytes(3).toString("hex")}.mp4`,
      );
      await reencodeToMatch(tailFile, tailNorm, target);
      segments.push(tailNorm);
      cleanups.push(tailNorm);
    }
  }

  // Pre-flight: bail loudly if anything drifted from `target`. Saves
  // us from emitting a video that plays in Chrome and silently rejects
  // in Safari.
  await assertConcatCompatible(segments);

  const listFile = path.join(
    workDir,
    `concat-${crypto.randomBytes(4).toString("hex")}.txt`,
  );
  try {
    await runConcatDemuxer(segments, listFile, outputFile);
  } finally {
    for (const f of cleanups) {
      await fsp.unlink(f).catch(() => {});
    }
  }
}

/** FALLBACK CONCAT — full re-encode of every segment to a fixed
 *  standard (1080p30 / yuv420p / AAC stereo 44.1 kHz). Used when the
 *  main video is HEVC, VFR, or has codec params that can't be matched
 *  cleanly. Slower (re-encodes the whole main) but always works.
 */
async function fallbackConcat(inputFiles, outputFile, workDir) {
  if (inputFiles.length === 1) {
    await fsp.copyFile(inputFiles[0], outputFile);
    return;
  }

  const normalized = [];
  for (let i = 0; i < inputFiles.length; i++) {
    const norm = path.join(
      workDir,
      `norm-${i}-${crypto.randomBytes(3).toString("hex")}.mp4`,
    );
    await normalizeForConcat(inputFiles[i], norm);
    normalized.push(norm);
  }

  const listFile = path.join(
    workDir,
    `concat-${crypto.randomBytes(4).toString("hex")}.txt`,
  );
  try {
    await runConcatDemuxer(normalized, listFile, outputFile);
  } finally {
    for (const f of normalized) {
      await fsp.unlink(f).catch(() => {});
    }
  }
}

/* ─── Drive download → /tmp ──────────────────────────────────── */

async function downloadDriveFile({
  driveFileId,
  accessToken,
  destPath,
}) {
  let url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
    driveFileId,
  )}?alt=media&supportsAllDrives=true`;
  // "apikey:<key>" = a folder shared "anyone with the link", read with the
  // site's Drive API key instead of a picker OAuth token (no browser
  // consent needed). The key is referrer-restricted, hence the Referer.
  let headers = { Authorization: `Bearer ${accessToken}` };
  if (typeof accessToken === "string" && accessToken.startsWith("apikey:")) {
    url += `&key=${encodeURIComponent(accessToken.slice(7))}`;
    headers = { Referer: "https://easyt.online/" };
  }
  let res = await fetch(url, { headers });
  // Drive turns a busy minute away with 403 rateLimitExceeded (or 429 /
  // 5xx) even on a valid token: the per-minute quota belongs to the OAuth
  // client, not to us (rclone's shared client hit it on lesson 2 of «لماذا
  // لا يشتري العملاء؟», 2026-11-29). Google's answer is backoff and retry,
  // so wait and ask again (~4 min in all) before failing the lesson.
  for (let attempt = 0; !res.ok && !headers.Referer && attempt < 8; attempt++) {
    const why = await res.text().catch(() => "");
    const busy =
      res.status === 429 ||
      res.status >= 500 ||
      (res.status === 403 && /rate ?limit/i.test(why));
    if (!busy) {
      throw new Error(`Drive download failed: ${res.status}`);
    }
    await new Promise((r) =>
      setTimeout(r, Math.min(60_000, 2_000 * 2 ** attempt) + Math.random() * 1_000),
    );
    res = await fetch(url, { headers });
  }
  // Google sometimes 403s the API-key download from Render's IP while the
  // same file still downloads fine elsewhere (Excel course 2026-10-07: 22
  // lessons passed, the last 7 got 403 on every retry). A folder shared
  // "anyone with the link" also serves the plain public download URL, which
  // is not under the API-key limit — use it as the second way in.
  if (!res.ok && headers.Referer && (res.status === 403 || res.status === 429)) {
    const first = res.status;
    res = await fetch(
      `https://drive.usercontent.google.com/download?id=${encodeURIComponent(
        driveFileId,
      )}&export=download&confirm=t`,
    );
    const type = res.headers.get("content-type") || "";
    if (res.ok && type.startsWith("text/html")) {
      throw new Error(`Drive download failed: ${first} (public link returned a page, not the file)`);
    }
    if (!res.ok) {
      throw new Error(`Drive download failed: ${first}, public link ${res.status}`);
    }
  }
  if (!res.ok) {
    throw new Error(`Drive download failed: ${res.status}`);
  }
  const fileStream = fs.createWriteStream(destPath);
  await new Promise(async (resolve, reject) => {
    fileStream.on("error", reject);
    fileStream.on("finish", resolve);
    try {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!fileStream.write(value)) {
          await new Promise((r) => fileStream.once("drain", r));
        }
      }
      fileStream.end();
    } catch (e) {
      reject(e);
    }
  });
  return destPath;
}

/* ─── Watermark download + burn ─────────────────────────────── */

/** Stream a public HTTP file (the watermark PNG on Bunny storage) to
 *  disk. The watermark is a plain unsigned CDN object. */
async function downloadHttpFile(url, destPath) {
  // Second layer (the website already allowlists before dispatch): only
  // ever fetch an https Bunny-CDN object, never an arbitrary host. Guards
  // against SSRF if a bad URL ever reaches here.
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("watermark url invalid");
  }
  if (parsed.protocol !== "https:" || !parsed.hostname.endsWith(".b-cdn.net")) {
    throw new Error(`watermark url host not allowed: ${parsed.hostname}`);
  }
  const res = await fetch(url);
  if (!res.ok || !res.body) {
    throw new Error(`watermark download failed: ${res.status}`);
  }
  const fileStream = fs.createWriteStream(destPath);
  await new Promise(async (resolve, reject) => {
    fileStream.on("error", reject);
    fileStream.on("finish", resolve);
    try {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!fileStream.write(value)) {
          await new Promise((r) => fileStream.once("drain", r));
        }
      }
      fileStream.end();
    } catch (e) {
      reject(e);
    }
  });
  return destPath;
}

/* ─── Warning strip (founder 2026-10-05) ─────────────────────────
   A news-style bar at the TOP of the picture: a running anti-piracy
   line, then (first lesson only) the team credits. It is burned in the
   same encode as the watermark and shows ONCE per lesson at a random
   second, so a ripped copy can't be cleaned with one fixed cut.

   All text arrives as ready PNGs from the website (ffmpeg's drawtext
   can't shape Arabic); this side only downloads and animates them. */
const STRIP_HEIGHT = 72;
const STRIP_LABEL_WIDTH = 180;
const STRIP_SPEED = 150; // px/sec the line travels
const STRIP_SLIDE = 240; // px/sec the bar slides in/out
const STRIP_MAX_START = 90; // latest second the strip may start at
const STRIP_CREDITS_SECONDS = 10;
const STRIP_MAX_CREDITS = 8;
// Credit cards (founder 2026-10-06): a small box in the bottom-right
// corner at the very start of the first lesson, the names taking turns.
const CARD_START = 1; // second the box comes in
const CARD_EACH = 2; // seconds per name
const CARD_FADE = 0.4; // cross-fade between names / box in and out
const CARD_MARGIN_X = 40;
const CARD_MARGIN_Y = 48;
const CARD_RISE = 24; // px the box rises while it comes in

/** Download the strip's PNGs and pick its timing for this lesson.
 *  `desc` is the website's descriptor ({bar_url, ticker_url,
 *  ticker_width, label_url, credits_label_url?, credit_urls?});
 *  null/empty → no strip. A bad descriptor or a failed download THROWS
 *  (the job fails visibly) instead of silently shipping without it. */
async function prepareWarningStrip(desc, workDir, bodyDuration) {
  if (!desc || typeof desc !== "object") return null;
  if (!desc.bar_url || !desc.ticker_url || !desc.label_url) {
    throw new Error("warning strip: incomplete descriptor");
  }
  const tickerWidth = Number(desc.ticker_width);
  if (!Number.isFinite(tickerWidth) || tickerWidth <= 0) {
    throw new Error("warning strip: bad ticker_width");
  }
  const fetchPng = (url, name) =>
    downloadHttpFile(url, path.join(workDir, name));
  const barFile = await fetchPng(desc.bar_url, "strip-bar.png");
  const tickerFile = await fetchPng(desc.ticker_url, "strip-ticker.png");
  const labelFile = await fetchPng(desc.label_url, "strip-label.png");

  const creditUrls =
    desc.credits_label_url && Array.isArray(desc.credit_urls)
      ? desc.credit_urls.filter(Boolean).slice(0, STRIP_MAX_CREDITS)
      : [];
  let creditsLabelFile = null;
  const creditFiles = [];
  if (creditUrls.length > 0) {
    creditsLabelFile = await fetchPng(
      desc.credits_label_url,
      "strip-credits-label.png",
    );
    for (let i = 0; i < creditUrls.length; i++) {
      creditFiles.push(await fetchPng(creditUrls[i], `strip-credit-${i}.png`));
    }
  }

  const cardUrls = Array.isArray(desc.credit_card_urls)
    ? desc.credit_card_urls.filter(Boolean).slice(0, STRIP_MAX_CREDITS)
    : [];
  const cardFiles = [];
  let cardBoxFile = null;
  if (cardUrls.length > 0 && desc.credit_box_url) {
    cardBoxFile = await fetchPng(desc.credit_box_url, "credit-box.png");
    for (let i = 0; i < cardUrls.length; i++) {
      cardFiles.push(await fetchPng(cardUrls[i], `credit-text-${i}.png`));
    }
  }

  // Size + speed ride the descriptor (the thin 40-px strip, 2026-10-20);
  // a descriptor stored before that is the old 72-px strip.
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  const height = num(desc.height, STRIP_HEIGHT);
  const labelWidth = num(desc.label_width, STRIP_LABEL_WIDTH);
  const speed = num(desc.speed, STRIP_SPEED);

  // The line is done once its tail slides under the label box.
  const tickerSeconds =
    (tickerWidth + WATERMARK_WIDTH - labelWidth) / speed;
  const total =
    tickerSeconds + (creditFiles.length > 0 ? STRIP_CREDITS_SECONDS : 0);
  // Random start, but never so late that the strip runs off the end.
  const room = Math.max(0, (Number(bodyDuration) || 0) - total - 2);
  const start = Math.round(Math.random() * Math.min(STRIP_MAX_START, room));

  return {
    barFile,
    tickerFile,
    labelFile,
    creditsLabelFile,
    creditFiles,
    cardBoxFile,
    cardFiles,
    tickerSeconds,
    start,
    height,
    labelWidth,
    speed,
    files: [barFile, tickerFile, labelFile, creditsLabelFile, ...creditFiles, cardBoxFile, ...cardFiles].filter(Boolean),
  };
}

/** Build the overlay chain for the watermark and/or the warning strip.
 *  Returns the extra ffmpeg inputs + the filter graph ending in [v]. */
function buildBurnGraph({ watermarkFile, strip, pixFmt }) {
  const inputs = [];
  const parts = [
    `[0:v]scale=${WATERMARK_WIDTH}:${WATERMARK_HEIGHT},setsar=1[s0]`,
  ];
  let cur = "s0";
  let n = 0;
  const add = (file, overlayArgs, pre = "") => {
    inputs.push("-i", file);
    const idx = inputs.length / 2;
    let src = `${idx}:v`;
    if (pre) {
      parts.push(`[${src}]${pre}[p${idx}]`);
      src = `p${idx}`;
    }
    n += 1;
    parts.push(`[${cur}][${src}]overlay=${overlayArgs}[s${n}]`);
    cur = `s${n}`;
  };

  if (watermarkFile) {
    add(
      watermarkFile,
      "0:0:eof_action=repeat",
      `scale=${WATERMARK_WIDTH}:${WATERMARK_HEIGHT}`,
    );
  }

  if (strip) {
    const S = strip.start;
    const T = S + strip.tickerSeconds; // the running line is done
    const hasCredits = strip.creditFiles.length > 0;
    const E = T + (hasCredits ? STRIP_CREDITS_SECONDS : 0); // bar leaves
    const f = (x) => x.toFixed(2);
    // Every layer shares this y so the whole bar slides in and out as one.
    const H = strip.height || STRIP_HEIGHT;
    const y = `'min(0,min(-${H}+${STRIP_SLIDE}*(t-${f(S)}),-${H}+${STRIP_SLIDE}*(${f(E)}-t)))'`;
    const on = (a, b) => `enable='between(t,${f(a)},${f(b)})'`;
    const labelX = WATERMARK_WIDTH - (strip.labelWidth || STRIP_LABEL_WIDTH);

    add(strip.barFile, `x=0:y=${y}:${on(S, E)}`);
    // Enters from the left edge and travels right (the Arabic line's
    // first word is at the image's right end, so it reads in order).
    add(
      strip.tickerFile,
      `x='-w+${strip.speed || STRIP_SPEED}*(t-${f(S)})':y=${y}:${on(S, T)}`,
    );
    if (hasCredits) {
      const per = STRIP_CREDITS_SECONDS / strip.creditFiles.length;
      strip.creditFiles.forEach((file, i) => {
        add(
          file,
          `x='(${labelX}-w)/2':y=${y}:${on(T + i * per, T + (i + 1) * per)}`,
        );
      });
    }
    // Label boxes go on LAST so the line disappears under them.
    add(strip.labelFile, `x=${labelX}:y=${y}:${on(S, hasCredits ? T : E)}`);
    if (hasCredits) {
      add(strip.creditsLabelFile, `x=${labelX}:y=${y}:${on(T, E)}`);
    }

    // Credit box: drawn once, rising into the bottom-right corner; the
    // names take turns inside it, each fading out as the next fades in.
    const cards = strip.cardFiles || [];
    if (strip.cardBoxFile && cards.length > 0) {
      const a0 = CARD_START;
      const end = a0 + cards.length * CARD_EACH + CARD_FADE;
      const rise = `+${CARD_RISE}*max(0,1-(t-${f(a0)})/${CARD_FADE})`;
      const pos = `x=W-w-${CARD_MARGIN_X}:y='H-h-${CARD_MARGIN_Y}${rise}':eof_action=pass`;
      const fades = (st, en) =>
        `loop=loop=-1:size=1,setpts=N/30/TB,format=rgba,` +
        `fade=t=in:st=${f(st)}:d=${CARD_FADE}:alpha=1,` +
        `fade=t=out:st=${f(en - CARD_FADE)}:d=${CARD_FADE}:alpha=1,` +
        `trim=end=${f(en)}`;
      add(strip.cardBoxFile, `${pos}:${on(a0, end)}`, fades(a0, end));
      cards.forEach((file, i) => {
        const st = a0 + i * CARD_EACH;
        const en = st + CARD_EACH + CARD_FADE;
        add(file, `${pos}:${on(st, en)}`, fades(st, en));
      });
    }
  }

  parts.push(`[${cur}]format=${pixFmt}[v]`);
  return { inputs, graph: parts.join(";") };
}

/** Burn the full-frame watermark and/or the warning strip onto the
 *  lecture body (`watermarkFile` and `strip` are each optional).
 *
 *  The picture is FORCED to 1920×1080 (stretch — same convention as the
 *  concat normalizer) then the transparent PNG (also scaled to
 *  1920×1080) is composited on top. This is a full re-encode of the main
 *  body — unavoidable once we change pixels — so we standardize to an
 *  8-bit High/yuv420p/AAC output. The tail is later encoded to MATCH
 *  this output's probed params, then stream-copy-concatenated.
 *
 *  `copyAudio` is true when the input already carries the clean AAC track
 *  from the denoise mux (we don't want to re-encode it a second time);
 *  false re-encodes whatever audio the trimmed source has to AAC. */
async function burnWatermark({
  inputVideo,
  watermarkFile,
  strip = null,
  outputFile,
  target,
  copyAudio,
}) {
  const { inputs: overlayInputs, graph } = buildBurnGraph({
    watermarkFile,
    strip,
    pixFmt: target.pixFmt,
  });
  const audioArgs = copyAudio
    ? ["-c:a", "copy"]
    : [
        "-c:a",
        "aac",
        "-profile:a",
        "aac_low",
        "-ar",
        String(target.audioSampleRate),
        "-ac",
        String(target.audioChannels),
        "-af",
        "aresample=async=1:first_pts=0,asetpts=PTS-STARTPTS",
      ];
  await runProcess(ffmpegPath, [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    inputVideo,
    ...overlayInputs,
    // Composite in the source pixel format, then convert to 8-bit 4:2:0
    // ONCE on the final output — alpha-blending the RGBA mark over an
    // already-subsampled plane would soften its anti-aliased edges.
    "-filter_complex",
    graph,
    "-map",
    "[v]",
    // Optional audio (?). It's present in practice — the trimmed/denoised
    // main always has a track — but `?` keeps a silent clip from failing.
    "-map",
    "0:a:0?",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "20",
    "-profile:v",
    target.profile,
    "-level:v",
    target.level,
    "-pix_fmt",
    target.pixFmt,
    "-r",
    target.fpsRatio,
    "-vsync",
    "cfr",
    "-video_track_timescale",
    String(target.timescale),
    "-x264-params",
    `keyint=${target.gop}:min-keyint=${target.gop}:scenecut=0:open-gop=0:rc-lookahead=0:ref=1:bframes=0:sync-lookahead=0:sliced-threads=0`,
    "-me_method",
    "dia",
    "-trellis",
    "0",
    "-tag:v",
    "avc1",
    ...audioArgs,
    "-movflags",
    "+faststart",
    "-threads",
    "1",
    outputFile,
  ]);
}

/** Mux a cleaned WAV onto a video without touching the picture (stream
 *  copy). Mirrors the denoise mux in processLessonVideo so the
 *  new-from-drive flow produces identical results. */
async function muxCleanAudio(inputVideo, cleanWav, outputFile) {
  await runProcess(ffmpegPath, [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    inputVideo,
    "-i",
    cleanWav,
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-shortest",
    "-movflags",
    "+faststart",
    outputFile,
  ]);
}

/* ─── Public: full pipeline ─────────────────────────────────── */

/** Process one lecture end-to-end. Returns the path to the final
 *  .mp4 ready for Bunny upload + the trim metadata.
 *
 *  Caller is responsible for cleaning up the workDir afterwards
 *  (it's their /tmp/<job_token> so they own the lifecycle). */
async function processLecture({
  driveFileId,
  driveAccessToken,
  applySilenceTrim,
  applyDenoise, // optional — DeepFilterNet speech denoise on the body
  applyWatermark, // optional — burn the full-frame watermark on the body
  watermarkUrl, // optional — public PNG URL; required when applyWatermark
  warningStrip, // optional — the website's warning-strip descriptor
  keepTailSeconds, // optional — keep the last N sec of silent tail (assignment)
  workDir,
}) {
  await fsp.mkdir(workDir, { recursive: true });
  const rawPath = path.join(workDir, "raw.mp4");
  const trimmedPath = path.join(workDir, "trimmed.mp4");
  const denoisedPath = path.join(workDir, "denoised.mp4");
  const watermarkPng = path.join(workDir, "watermark.png");
  const watermarkedPath = path.join(workDir, "watermarked.mp4");
  const tailPath = path.join(workDir, "tail.mp4");
  const finalPath = path.join(workDir, "final.mp4");

  console.log(`[processLecture] start: drive=${driveFileId} workDir=${workDir}`);

  // 1. Download from Drive
  await downloadDriveFile({
    driveFileId,
    accessToken: driveAccessToken,
    destPath: rawPath,
  });
  const rawDuration = await probeDurationSeconds(rawPath);
  const rawSize = (await fsp.stat(rawPath)).size;
  console.log(`[processLecture] raw downloaded: dur=${rawDuration.toFixed(2)}s size=${rawSize}B`);

  // 2. Detect silence boundaries
  let trimStart = 0;
  let trimEnd = rawDuration;
  if (applySilenceTrim !== false) {
    const detected = await detectSilenceBoundaries(
      rawPath,
      rawDuration,
      Math.max(0, Number(keepTailSeconds) || 0),
    );
    trimStart = detected.trimStart;
    trimEnd = detected.trimEnd;
  }
  console.log(`[processLecture] silence detected: trim_start=${trimStart.toFixed(2)} trim_end=${trimEnd.toFixed(2)}`);

  // 3. Trim (stream copy — `-c copy` so codec params are preserved)
  if (trimStart > 0 || trimEnd < rawDuration - 0.05) {
    await trimStreamCopy(rawPath, trimmedPath, trimStart, trimEnd);
  } else {
    // No trim needed — symlink-style fallback (just rename)
    await fsp.copyFile(rawPath, trimmedPath);
  }
  const trimmedDuration = await probeDurationSeconds(trimmedPath);
  console.log(`[processLecture] trimmed: dur=${trimmedDuration.toFixed(2)}s`);

  // 3b. Denoise + watermark the trimmed main (founder rules 2026-06-16
  //     and 2026-11-29). Each step is gated by the website's switch (always
  //     on since the fixed recipe); when both are off, processedPath stays
  //     the trimmed file.
  let processedPath = trimmedPath;

  // Denoise: extract → DeepFilterNet (-D) → highpass+loudnorm → mux back
  // (picture stream-copied). Identical settings to processLessonVideo.
  if (applyDenoise) {
    const dfBin = await ensureDeepFilter();
    const cleanWav = await denoiseVideoAudio({
      inputVideo: processedPath,
      dfBin,
      dir: workDir,
      logTag: "[processLecture]",
    });
    await muxCleanAudio(processedPath, cleanWav, denoisedPath);
    await fsp.unlink(cleanWav).catch(() => {});
    processedPath = denoisedPath;
    console.log(`[processLecture] denoised audio muxed`);
  }

  // Watermark: force 1920×1080 + composite the transparent PNG, then
  // re-encode the body to a standard 8-bit High/yuv420p/AAC output. The
  // audio out of the denoise mux is already clean AAC → stream-copy it;
  // otherwise the trimmed source audio is re-encoded to AAC.
  const burnMark = Boolean(applyWatermark && watermarkUrl);
  const strip = await prepareWarningStrip(
    warningStrip,
    workDir,
    trimmedDuration,
  );
  if (burnMark || strip) {
    if (burnMark) await downloadHttpFile(watermarkUrl, watermarkPng);
    const srcParams = await probeStreamParams(processedPath);
    const wmTarget = {
      ...buildMatchedEncodeArgs(srcParams),
      // Standardize to 8-bit High no matter the source profile — we're
      // re-encoding the whole body anyway, and an exotic source profile
      // (High 10, etc.) would later break the matched tail encode.
      profile: "high",
      level: "4.0",
      pixFmt: "yuv420p",
    };
    await burnWatermark({
      inputVideo: processedPath,
      watermarkFile: burnMark ? watermarkPng : null,
      strip,
      outputFile: watermarkedPath,
      target: wmTarget,
      copyAudio: applyDenoise === true,
    });
    processedPath = watermarkedPath;
    if (strip) {
      await Promise.all(strip.files.map((p) => fsp.unlink(p).catch(() => {})));
    }
    console.log(
      `[processLecture] burned: watermark=${burnMark} strip=${strip ? `at ${strip.start}s credits=${strip.creditFiles.length}` : "none"}`,
    );
  }

  const processedDuration = await probeDurationSeconds(processedPath);

  // 4. Probe the processed main's codec params so smart-concat can
  //    build the tail to match (then stream-copy the
  //    main untouched). For HEVC/VFR/avc3 sources we fall back to
  //    full re-encode of all segments.
  const mainParams = await probeStreamParams(processedPath);
  const fallbackReason = needsFullReencodeFallback(mainParams);
  const useSmartConcat = !fallbackReason;
  if (fallbackReason) {
    console.log(
      `[processLecture] fallback to full re-encode: ${fallbackReason}`,
    );
  } else {
    console.log(
      `[processLecture] smart-concat: codec=${mainParams.video.codec} ${mainParams.video.profile} ${mainParams.video.width}x${mainParams.video.height} ${mainParams.video.fps}`,
    );
  }
  const target = useSmartConcat ? buildMatchedEncodeArgs(mainParams) : null;

  // 5. Build tail clip. On smart path, render it directly to match
  //    target params so we skip the second normalization pass.
  if (useSmartConcat) {
    await buildTailClip(processedPath, tailPath, target);
  } else {
    // Fallback path will re-encode everything anyway, so any
    // reasonable tail params will do — pass a default-shaped target.
    await buildTailClip(processedPath, tailPath, {
      profile: "high",
      level: "4.0",
      pixFmt: "yuv420p",
      fpsRatio: "30",
      timescale: 90000,
      gop: 30,
      width: 1920,
      height: 1080,
      audioSampleRate: 44100,
      audioChannels: 2,
    });
  }
  const tailDuration = await probeDurationSeconds(tailPath);
  console.log(`[processLecture] tail: dur=${tailDuration.toFixed(2)}s`);

  // 6. Concat main + tail — smart (tail-only encode) or fallback (all)
  const segmentDescription = `${processedDuration.toFixed(0)}s+1s`;
  if (useSmartConcat) {
    console.log(`[processLecture] smart concat: ${segmentDescription}`);
    await smartConcat({
      mainFile: processedPath,
      tailFile: tailPath,
      tailAlreadyMatched: true,
      outputFile: finalPath,
      workDir,
      target,
    });
  } else {
    console.log(`[processLecture] fallback concat: ${segmentDescription}`);
    await fallbackConcat([processedPath, tailPath], finalPath, workDir);
  }

  const finalDuration = await probeDurationSeconds(finalPath);
  const finalSize = (await fsp.stat(finalPath)).size;
  console.log(`[processLecture] FINAL: dur=${finalDuration.toFixed(2)}s size=${finalSize}B path=${finalPath}`);

  // Free up Render's tight ephemeral disk (1 GB) before we hand the
  // final file to the TUS uploader. We keep finalPath; everything
  // else can go now.
  await Promise.all(
    [
      rawPath,
      trimmedPath,
      denoisedPath,
      watermarkPng,
      watermarkedPath,
      tailPath,
    ].map((p) => fsp.unlink(p).catch(() => {})),
  );

  return {
    finalPath,
    trimStart,
    trimEnd,
    finalDuration,
  };
}

/* ─── Workspace lifecycle ────────────────────────────────────── */

function makeWorkDir() {
  const id = crypto.randomBytes(8).toString("hex");
  return path.join(os.tmpdir(), `easyt-process-${id}`);
}

async function cleanupWorkDir(workDir) {
  try {
    await fsp.rm(workDir, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}

module.exports = {
  processLecture,
  makeWorkDir,
  cleanupWorkDir,
  // Lower-level building blocks reused by the unified "معالجة الفيديو"
  // pipeline (processLessonVideo.js): trim → denoise → watermark + strip,
  // without processLecture's tail.
  ffmpegPath,
  ffprobePath,
  probeDurationSeconds,
  probeStreamParams,
  needsFullReencodeFallback,
  buildMatchedEncodeArgs,
  detectSilenceBoundaries,
  trimStreamCopy,
  smartConcat,
  fallbackConcat,
  downloadHttpFile,
  burnWatermark,
  prepareWarningStrip,
};
