import * as fs from 'fs';

let stdin: string = '';
let fd: number | null = null;

const BUFSIZE = 256;

function getStdin(endByte: number): Buffer {
  const buf = Buffer.allocUnsafe(BUFSIZE);
  let totalBuf = Buffer.allocUnsafe(0);
  let bytesRead: number;
  let endBytePos: number;

  if (fd === null) {
    fd = 0; // stdin file descriptor
  }

  do {
    bytesRead = fs.readSync(fd, buf, 0, BUFSIZE, null);
    totalBuf = Buffer.concat([totalBuf, buf], totalBuf.length + bytesRead);
    endBytePos = buf.indexOf(endByte);
  } while (bytesRead > 0 && (endBytePos < 0 || endBytePos >= bytesRead));

  return totalBuf;
}

function readline(): string | null {
  if (stdin.indexOf('\n') === -1) {
    stdin = stdin + getStdin('\n'.charCodeAt(0)).toString('utf-8');
  }

  if (stdin.length === 0) {
    return null;
  }

  const newline = stdin.indexOf('\n');
  if (newline !== -1) {
    const line = stdin.slice(0, newline);
    stdin = stdin.slice(newline + 1);
    return line;
  } else {
    const line = stdin;
    stdin = '';
    return line;
  }
}

export { readline };
