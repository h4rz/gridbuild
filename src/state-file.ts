// JSON files in the state folder: written to a temporary file and renamed into place, so a crash
// never leaves half a file, and read with a clear error when one is damaged anyway.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { hideKeysIn } from './redact.ts';

export class StateFileError extends Error {}

/** The parsed file, or undefined when there is none. Throws StateFileError when it is not valid JSON. */
export async function readState(file: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new StateFileError(`${file} is not valid JSON (${(err as Error).message}). Fix it, or move it away to start that part over.`);
  }
}

export async function writeState(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(hideKeysIn(value), null, 2) + '\n');
  await rename(tmp, file);
}
