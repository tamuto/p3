#!/usr/bin/env node
// p3-gitstats の起動（README.md）。依存を持たず Node だけで動く
import { main } from "../src/cli.mjs";

process.exitCode = await main(process.argv.slice(2));
