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
