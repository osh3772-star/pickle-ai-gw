#!/usr/bin/env node
// ai-gw · bin/ai-gw-notes.mjs — process entry for the vault verbs.
import { runNotesCli } from '../lib/notes-cli.mjs';

const code = runNotesCli(process.argv.slice(2));
process.exitCode = Number.isInteger(code) ? code : 1;
