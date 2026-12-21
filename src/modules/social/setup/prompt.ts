import { createInterface } from "node:readline";
import type { Interface } from "node:readline";
import type { Output, Prompt } from "./types.js";
import { SetupAborted } from "./types.js";

/** Terminal input/output used by the prompter (a subset of `process.stdin`/`stdout`). */
export interface TerminalIn {
  isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
  setEncoding(encoding: BufferEncoding): unknown;
  resume(): unknown;
  pause(): unknown;
  on(event: "data", listener: (chunk: string) => void): unknown;
  off(event: "data", listener: (chunk: string) => void): unknown;
}
export interface TerminalOut { write(text: string): unknown }

/**
 * Line editor on raw stdin: no echo for hidden answers, backspace, paste, Ctrl-C/Ctrl-D abort. Terminal state is always restored.
 * Returns `undefined` when the user aborted.
 */
export function readRawLine(input: TerminalIn, output: TerminalOut, hidden: boolean): Promise<string | undefined> {
  return new Promise((resolveLine) => {
    let value = "";
    let escape = false;
    const finish = (result: string | undefined): void => {
      input.off("data", onData);
      input.setRawMode?.(false);
      input.pause();
      output.write("\n");
      resolveLine(result);
    };
    const onData = (chunk: string): void => {
      for (const char of chunk) {
        if (escape) { if (/[A-Za-z~]/.test(char)) escape = false; continue; } // swallow arrow keys and other CSI sequences
        if (char === "\x1b") { escape = true; continue; }
        if (char === "\x03") return finish(undefined);
        if (char === "\x04") return finish(value === "" ? undefined : value);
        if (char === "\r" || char === "\n") return finish(value);
        if (char === "\x7f" || char === "\b") {
          const chars = [...value];
          if (chars.pop() !== undefined) { value = chars.join(""); if (!hidden) output.write("\b \b"); }
          continue;
        }
        if (char < " ") continue;
        value += char;
        if (!hidden) output.write(char);
      }
    };
    input.setEncoding("utf8");
    input.setRawMode?.(true);
    input.resume();
    input.on("data", onData);
  });
}

/**
 * Real prompter. On a terminal, answers are read in raw mode (hidden ones are never echoed). Without a terminal (piped input) a line
 * is read from stdin; nothing is echoed back either way.
 */
export function createTerminalPrompt(input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stdout): Prompt {
  let lines: Interface | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const pending: string[] = [];
  const waiting: ((line: string | undefined) => void)[] = [];
  let closed = false;

  function pipedLine(): Promise<string | undefined> {
    if (lines === undefined) {
      lines = createInterface({ input, terminal: false });
      lines.on("line", (line) => { const next = waiting.shift(); if (next === undefined) pending.push(line); else next(line); });
      lines.on("close", () => { closed = true; for (const next of waiting.splice(0)) next(undefined); });
    }
    const buffered = pending.shift();
    if (buffered !== undefined) return Promise.resolve(buffered);
    if (closed) return Promise.resolve(undefined);
    return new Promise((done) => waiting.push(done));
  }

  return (question, options) => {
    const run = async (): Promise<string> => {
      output.write(`${question} `);
      const answer = input.isTTY === true ? await readRawLine(input, output, options?.hidden === true) : await pipedLine();
      if (answer === undefined) throw new SetupAborted();
      if (input.isTTY !== true) output.write("\n");
      return answer.trim();
    };
    const result = queue.then(run, run);
    queue = result.catch(() => undefined);
    return result;
  };
}

export function createConsoleOutput(stdout: NodeJS.WriteStream = process.stdout, stderr: NodeJS.WriteStream = process.stderr): Output {
  return {
    line: (text) => { stdout.write(`${text}\n`); },
    warn: (text) => { stderr.write(`${text}\n`); },
  };
}
