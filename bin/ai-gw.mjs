#!/usr/bin/env node
// ai-gw · bin/ai-gw.mjs — process entry point (thin: parse nothing, decide nothing).
import { main } from '../lib/cli.mjs';

const code = await main(process.argv.slice(2));
process.exitCode = Number.isInteger(code) ? code : 1;
