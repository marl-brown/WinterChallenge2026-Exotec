// Global type declarations provided by polyfill at runtime.
// polyfill.ts installs these on the global object — no import needed in bot files.

declare function print(message?: unknown, ...optionalParams: unknown[]): void;
declare function printErr(message?: unknown, ...optionalParams: unknown[]): void;
declare function readline(): string;
declare function putstr(str: string): void;
