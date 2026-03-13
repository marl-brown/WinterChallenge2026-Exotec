"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.readline = readline;
const fs = __importStar(require("fs"));
let stdin = '';
let fd = null;
const BUFSIZE = 256;
function getStdin(endByte) {
    const buf = Buffer.allocUnsafe(BUFSIZE);
    let totalBuf = Buffer.allocUnsafe(0);
    let bytesRead;
    let endBytePos;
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
function readline() {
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
    }
    else {
        const line = stdin;
        stdin = '';
        return line;
    }
}
