// Generates H.264 MP4 fixtures with ffmpeg. Usage: node scripts/make-fixtures.mjs [--long] [--huge]
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const candidates = [
  process.env.FFMPEG,
  '/opt/homebrew/bin/ffmpeg',
  '/usr/local/bin/ffmpeg',
  '/Applications/OpenScreen Studio.app/Contents/MacOS/ffmpeg',
].filter(Boolean);
const ffmpeg = candidates.find((p) => existsSync(p));
if (!ffmpeg) {
  console.error('ffmpeg not found; set FFMPEG=/path/to/ffmpeg');
  process.exit(1);
}

const out = join(process.cwd(), 'fixtures');
mkdirSync(out, { recursive: true });
const args = new Set(process.argv.slice(2));

// testsrc2 draws a moving pattern plus a frame counter; audio is a tone so we exercise multi-track files.
const fixtures = [
  {
    name: 'short-bframes.mp4',
    args: ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      '-t', '6', '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-bf', '3', '-g', '30', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart'],
  },
  {
    name: 'short-baseline.mp4',
    args: ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-t', '6', '-c:v', 'libx264', '-preset', 'veryfast',
      '-profile:v', 'baseline', '-bf', '0', '-g', '15', '-pix_fmt', 'yuv420p', '-an', '-movflags', '+faststart'],
  },
  {
    name: 'moov-at-end.mp4',
    args: ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-t', '6', '-c:v', 'libx264', '-preset', 'veryfast',
      '-bf', '2', '-g', '30', '-pix_fmt', 'yuv420p', '-an'],
  },
  {
    name: 'vfr.mp4',
    args: ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=60', '-t', '8',
      '-vf', "select='not(mod(n\\,3))+not(mod(n\\,7))'", '-fps_mode', 'vfr',
      '-c:v', 'libx264', '-preset', 'veryfast', '-bf', '2', '-g', '40', '-pix_fmt', 'yuv420p', '-an', '-movflags', '+faststart'],
  },
  {
    name: 'mp3-audio.mp4',
    args: ['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=44100',
      '-t', '4', '-c:v', 'libx264', '-preset', 'veryfast', '-g', '30', '-pix_fmt', 'yuv420p', '-c:a', 'libmp3lame', '-b:a', '128k', '-movflags', '+faststart'],
  },
  {
    name: 'long.mp4',
    only: '--long',
    args: ['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-t', '600', '-c:v', 'libx264', '-preset', 'ultrafast',
      '-crf', '30', '-bf', '2', '-g', '60', '-pix_fmt', 'yuv420p', '-an', '-movflags', '+faststart'],
  },
  {
    name: 'huge.mp4',
    only: '--huge',
    args: ['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30', '-t', '3600', '-c:v', 'libx264', '-preset', 'ultrafast',
      '-crf', '18', '-bf', '2', '-g', '60', '-pix_fmt', 'yuv420p', '-an'],
  },
];

for (const f of fixtures) {
  if (f.only && !args.has(f.only)) continue;
  const path = join(out, f.name);
  if (existsSync(path) && !args.has('--force')) {
    console.log(`skip ${f.name} (${statSync(path).size} bytes)`);
    continue;
  }
  console.log(`generating ${f.name}`);
  const r = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...f.args, path], { stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`ffmpeg failed for ${f.name}`);
    process.exit(1);
  }
  console.log(`  ${statSync(path).size} bytes`);
}
