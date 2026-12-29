import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/exec.ts';
import { toClip } from '../src/proof/clip.ts';

const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

test('clip: keeps a last screen that is a single frame at the very end', { skip: ffmpeg ? false : 'ffmpeg is not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gridbuild-clip-'));
  try {
    // Like an iOS Simulator recording: red, nothing for 3 seconds, then one blue frame marked as lasting 0.01 seconds.
    const video = join(dir, 'ios-after.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=360x640:r=1:d=1', '-f', 'lavfi', '-i', 'color=blue:s=360x640:r=1:d=1',
      '-filter_complex', '[0]settb=1/600[a];[1]settb=1/600[b];[a][b]concat,settb=1/600,setpts=if(eq(N\\,0)\\,0\\,1812)', '-fps_mode', 'passthrough', '-enc_time_base', '1/600', '-video_track_timescale', '600', '-bsf:v', 'setts=duration=6', '-pix_fmt', 'yuv420p', video]);
    const clip = await toClip(run, video);
    const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', clip, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    const [red, , blue] = pixels.subarray(-3);
    assert.ok(blue > 200 && red < 50, `the clip ends on the last screen, not on rgb ${[...pixels.subarray(-3)]}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('clip: keeps a small, grey digit that changes next to a blinking cursor, and still cuts the wait', { skip: ffmpeg ? false : 'ffmpeg is not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gridbuild-clip-'));
  try {
    // A cursor that blinks for 20 seconds, and a light grey 3, 20 pixels high, that is an 8 only from 8 to 12.
    const line = (x: number, y: number, w: number, h: number, when = '') => `,drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=0xC8C8C8:t=fill${when}`;
    const three = line(400, 400, 12, 3) + line(400, 409, 12, 3) + line(400, 418, 12, 3) + line(409, 400, 3, 20);
    const eight = line(400, 400, 3, 20, ":enable='between(t,8,12)'");
    const video = join(dir, 'ios-after.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=720x1280:r=30:d=20',
      '-vf', `drawbox=x=200:y=400:w=5:h=40:color=blue:t=fill:enable='lt(mod(t,1),0.5)'${three}${eight}`, '-pix_fmt', 'yuv420p', video]);
    const clip = await toClip(run, video);
    const left = execFileSync('ffmpeg', ['-v', 'error', '-i', clip, '-vf', 'crop=4:4:400:412,scale=1:1,format=gray', '-f', 'rawvideo', '-']);
    const shown = [...left].filter((level) => level < 235).length;
    assert.ok(shown >= 30, `the 8 is on screen for at least a second, not ${shown} of ${left.length} frames`);
    assert.ok(left.length < 9 * 30, `the waits are cut: ${left.length / 30} seconds, and 13.3 with none cut`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
