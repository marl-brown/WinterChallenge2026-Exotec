import { readline } from './readline';

declare global {
  function print(message?: unknown, ...optionalParams: unknown[]): void;
  function printErr(message?: unknown, ...optionalParams: unknown[]): void;
  function readline(): string;
  function putstr(str: string): void;
}

(global as typeof globalThis & Record<string, unknown>).print = console.log.bind(console);
(global as typeof globalThis & Record<string, unknown>).printErr = console.warn.bind(console);
(global as typeof globalThis & Record<string, unknown>).readline = readline as () => string;
(global as typeof globalThis & Record<string, unknown>).putstr = (str: string) => process.stdout.write(str);
