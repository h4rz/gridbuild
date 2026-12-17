// Which machine Gridbuild runs on. iOS needs a Mac; Android works on a Mac or a Linux box.
export const IOS_NEEDS_MAC = 'iOS needs a Mac';

export const isMac = (platform: NodeJS.Platform = process.platform): boolean => platform === 'darwin';
export const isLinux = (platform: NodeJS.Platform = process.platform): boolean => platform === 'linux';
