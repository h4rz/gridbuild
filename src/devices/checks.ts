// The devices in `proof.devices`: more simulators and emulators (a size, dark mode, large text,
// an older iOS) to film the after-state on. Each falls back to the platform's proof device.
import type { Config } from '../config.ts';
import type { Exec } from '../exec.ts';
import type { DeviceProvider } from '../types.ts';
import { androidEmulator } from './android.ts';
import { iosSimulator } from './ios.ts';

export function deviceChecks(config: Config, exec?: Exec, platform?: NodeJS.Platform): DeviceProvider[] {
  return config.proof.devices.map((c) => c.platform === 'ios'
    ? iosSimulator({ name: c.name, device: c.device ?? config.proof.ios?.device, os: c.os, appearance: c.appearance, textSize: c.textSize, exec, platform })
    : androidEmulator({ name: c.name, avd: c.device ?? config.proof.android?.device, appearance: c.appearance, textSize: c.textSize, exec, platform }));
}
