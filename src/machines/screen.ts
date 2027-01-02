// The lists you move through with the arrow keys, and the part of the screen that updates while work goes on.
import { emitKeypressEvents } from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters, styleText } from 'node:util';
import { ConfigError } from '../config.ts';
import { terminalAsk, type Ask } from '../setup.ts';

export const bold = (t: string) => styleText('bold', t);
export const dim = (t: string) => styleText('dim', t);
export const green = (t: string) => styleText('green', t);
export const yellow = (t: string) => styleText('yellow', t);
export const cyan = (t: string) => styleText('cyan', t);

export interface Row {
  text: string;
  note?: string;
  picked?: boolean;
  /** Always picked. */
  fixed?: boolean;
}

export interface Screen extends Ask {
  /** Tick any of them. `add` types in one more: it returns the new row, or why not. */
  many(rows: Row[], add?: { what: string; row: (typed: string) => Row | string }): Promise<Row[]>;
  one(rows: Row[], at: number): Promise<number>;
  /** Something to type or paste that never shows; empty to skip it. */
  secret(question: string): Promise<string>;
  /** Redraws `lines` until the work is done, then leaves the last version there. */
  live<T>(lines: (spinner: string) => string[], work: Promise<T>): Promise<T>;
}

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const out = process.stdout;

/** A line that wraps would break redrawing, so a long one is cut. */
const fit = (line: string) => {
  const text = stripVTControlCharacters(line);
  const width = (out.columns || 80) - 1;
  return text.length <= width ? line : `${text.slice(0, width - 1)}…`;
};

/** Draws over what it drew before. */
function painter() {
  let height = 0;
  return (lines: string[]) => {
    out.write(`${height ? `\x1b[${height}A` : ''}${lines.map((l) => `\x1b[2K${fit(l)}\n`).join('')}\x1b[J`);
    height = lines.length;
  };
}

/** One key at a time, until `on` returns something. */
function keys<T>(on: (key: string) => T | undefined): Promise<T> {
  const input = process.stdin;
  return new Promise((resolve, reject) => {
    const stop = () => {
      input.off('keypress', press);
      input.off('end', ended);
      if (input.isTTY) input.setRawMode(false);
      input.pause();
    };
    const ended = () => { stop(); reject(new ConfigError('The terminal closed before you answered, so nothing more was done.')); };
    const press = (text: string | undefined, key: { name?: string; ctrl?: boolean }) => {
      if (key.ctrl && key.name === 'c') { stop(); process.kill(process.pid, 'SIGINT'); return; }
      if (key.ctrl && key.name === 'd') return ended();
      const answer = on(key.name ?? text ?? '');
      if (answer !== undefined) { stop(); resolve(answer); }
    };
    emitKeypressEvents(input);
    input.on('keypress', press);
    input.on('end', ended);
    input.setRawMode(true);
    input.resume();
  });
}

interface Typed extends NodeJS.EventEmitter { isTTY?: boolean; setRawMode?(on: boolean): unknown; resume(): unknown; pause(): unknown }

/**
 * Reads one line that never shows. What comes right after it, such as the rest of a paste of several lines, belongs
 * to it: left alone, it would show up as the answer to the next question. Such a paste counts as one value with line breaks.
 */
export function readHidden(question: string, input: Typed = process.stdin, print = (t: string): unknown => out.write(t), settleMs = 150): Promise<string> {
  return new Promise((resolve, reject) => {
    // Without raw mode the terminal itself would show it.
    if (!input.isTTY || !input.setRawMode) { reject(new ConfigError('There is no terminal to type it in without showing it.')); return; }
    const decoder = new StringDecoder('utf8');
    let typed = '';
    let done: NodeJS.Timeout | undefined;
    const stop = () => {
      clearTimeout(done);
      input.off('data', read);
      input.off('end', ended);
      input.setRawMode!(false);
      input.pause();
      print('\n');
    };
    const ended = () => { stop(); reject(new ConfigError('The terminal closed before you answered, so nothing more was done.')); };
    const finish = () => { stop(); resolve(typed.replace(/[\r\n]+$/, '')); };
    const read = (chunk: Buffer | string) => {
      // Arrow keys and the like are not part of a key.
      const text = (typeof chunk === 'string' ? chunk : decoder.write(chunk)).replace(/\x1b(\[[0-9;?]*[ -/]*[@-~]|O.)/g, '');
      for (const c of text) {
        if (c === '\x03') { stop(); process.kill(process.pid, 'SIGINT'); return; }
        if (c === '\x04') return ended();
        if (c === '\x7f' || c === '\b') typed = [...typed].slice(0, -1).join('');
        else if (c === '\x15') typed = '';
        else typed += c;
      }
      clearTimeout(done);
      if (/[\r\n]/.test(typed)) done = setTimeout(finish, settleMs);
    };
    input.setRawMode(true);
    input.on('data', read);
    input.on('end', ended);
    print(question);
    input.resume();
  });
}

export function terminalScreen(write: (line: string) => void): Screen {
  const ask = terminalAsk(write);
  /** Moves `at` with the arrows, and returns the key that isn't one. */
  const choose = (rows: Row[], start: number, draw: (r: Row, i: number, at: number) => string, foot: string, other: (key: string, at: number) => 'done' | 'add' | undefined) => {
    ask.pause?.();
    const paint = painter();
    let at = start;
    const show = () => paint([...rows.map((r, i) => `${i === at ? cyan('›') : ' '} ${draw(r, i, at)}`), '', dim(foot)]);
    show();
    return keys((key) => {
      if (key === 'up' || key === 'k') at = (at + rows.length - 1) % rows.length;
      else if (key === 'down' || key === 'j') at = (at + 1) % rows.length;
      const answer = other(key, at);
      show();
      return answer && { answer, at };
    });
  };
  const width = (rows: Row[]) => Math.max(...rows.map((r) => r.text.length));
  return {
    ...ask,
    async many(rows, add) {
      const list = rows.map((r) => ({ ...r, picked: r.picked || r.fixed }));
      for (let at = 0; ;) {
        const wide = list.length ? width(list) : 0;
        const r = list.length ? await choose(list, at, (x) => `${x.picked ? green('[x]') : dim('[ ]')} ${x.text.padEnd(wide)}${x.note ? `  ${dim(x.note)}` : ''}`,
          `Space picks · Enter goes on${add ? ` · A adds ${add.what}` : ''}`, (key, i) => {
            if (key === 'space' && !list[i].fixed) list[i].picked = !list[i].picked;
            return key === 'return' || key === 'enter' ? 'done' : key === 'a' && add ? 'add' : undefined;
          }) : { answer: 'add' as const, at: 0 };
        if (r.answer === 'done' || !add) return list.filter((x) => x.picked);
        const typed = await ask.text(`Type ${add.what}${list.length ? '' : ' (Enter for none)'}: `);
        if (!typed && !list.length) return [];
        const row = typed ? add.row(typed) : undefined;
        if (typeof row === 'string') write(yellow(row));
        else if (row) {
          const known = list.find((x) => x.text === row.text);
          if (known) known.picked = true;
          else list.push({ ...row, picked: true });
        }
        at = list.length ? list.length - 1 : 0;
      }
    },
    async one(rows, at) {
      const wide = width(rows);
      return (await choose(rows, at, (x) => `${x.text.padEnd(wide)}${x.note ? `  ${dim(x.note)}` : ''}`, 'Arrows move · Enter picks', (key) => (key === 'return' || key === 'enter' ? 'done' : undefined))).at;
    },
    secret(question) {
      ask.pause?.();
      return readHidden(question);
    },
    async live(lines, work) {
      ask.pause?.();
      const paint = painter();
      let turn = 0;
      const draw = () => paint(lines(cyan(SPINNER[turn++ % SPINNER.length])));
      draw();
      const timer = setInterval(draw, 120);
      try {
        return await work;
      } finally {
        clearInterval(timer);
        draw();
      }
    },
  };
}

/** No one is there: never asks, and shows only how things ended. */
export function quietScreen(ask: Ask, write: (line: string) => void): Screen {
  return {
    ...ask,
    many: async (rows) => rows.filter((r) => r.picked || r.fixed),
    one: async (_rows, at) => at,
    secret: async () => '',
    async live(lines, work) {
      try { return await work; } finally { for (const l of lines(' ')) write(l); }
    },
  };
}
