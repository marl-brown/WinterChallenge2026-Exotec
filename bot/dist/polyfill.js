"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const readline_1 = require("./readline");
global.print = console.log.bind(console);
global.printErr = console.warn.bind(console);
global.readline = readline_1.readline;
global.putstr = (str) => process.stdout.write(str);
