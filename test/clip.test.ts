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

test('clip: keeps a small, faint change next to a blinking cursor, and still cuts the wait', { skip: ffmpeg ? false : 'ffmpeg is not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gridbuild-clip-'));
  try {
    // A cursor that blinks for 20 seconds, and a light grey mark, fainter than the cursor, that shows only from 8 to 12.
    const video = join(dir, 'ios-after.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=720x1280:r=30:d=20',
      '-vf', "drawbox=x=200:y=400:w=5:h=40:color=blue:t=fill:enable='lt(mod(t,1),0.5)',drawbox=x=400:y=400:w=24:h=24:color=0xC8C8C8:t=fill:enable='between(t,8,12)'", '-pix_fmt', 'yuv420p', video]);
    const clip = await toClip(run, video);
    const mark = execFileSync('ffmpeg', ['-v', 'error', '-i', clip, '-vf', 'crop=16:16:404:404,scale=1:1,format=gray', '-f', 'rawvideo', '-']);
    const shown = [...mark].filter((level) => level < 225).length;
    assert.ok(shown >= 30, `the mark is on screen for at least a second, not ${shown} of ${mark.length} frames`);
    assert.ok(mark.length < 9 * 30, `the waits are cut: ${mark.length / 30} seconds, and 13.3 with none cut`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
