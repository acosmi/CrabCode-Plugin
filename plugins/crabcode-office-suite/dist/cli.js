#!/usr/bin/env node
import { createRequire } from "node:module";
var __require = /* @__PURE__ */ createRequire(import.meta.url);

// src/cli.ts
import { realpathSync } from "node:fs";
import { resolve as resolve2 } from "node:path";
import { fileURLToPath } from "node:url";

// src/common/errors.ts
class OfficeSuiteError extends Error {
  code;
  details;
  constructor(code, message, details) {
    super(message);
    this.name = "OfficeSuiteError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}
var ERROR_CODES = {
  UNSUPPORTED_FORMAT: "UNSUPPORTED_FORMAT",
  INVALID_INPUT: "INVALID_INPUT",
  IO_FAILURE: "IO_FAILURE",
  NOT_IMPLEMENTED: "NOT_IMPLEMENTED"
};

// src/common/logger.ts
var LEVEL_ORDER = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40
};
function createLogger(opts = {}) {
  const minLevel = LEVEL_ORDER[opts.level ?? "info"];
  const sink = opts.sink ?? ((line) => process.stderr.write(line + `
`));
  function emit(level, message, fields) {
    if (LEVEL_ORDER[level] < minLevel)
      return;
    const payload = { ts: new Date().toISOString(), level, message, ...fields ?? {} };
    sink(JSON.stringify(payload));
  }
  return {
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f)
  };
}

// src/common/io.ts
import { promises as fs } from "node:fs";
import { extname, resolve } from "node:path";
var EXTENSION_TO_FORMAT = {
  ".xlsx": "xlsx",
  ".xlsm": "xlsx",
  ".csv": "csv",
  ".tsv": "tsv",
  ".docx": "docx",
  ".pptx": "pptx",
  ".pdf": "pdf"
};
function detectFormat(path) {
  const ext = extname(path).toLowerCase();
  const format = EXTENSION_TO_FORMAT[ext];
  if (!format) {
    throw new OfficeSuiteError(ERROR_CODES.UNSUPPORTED_FORMAT, `Unsupported file extension: ${ext || "(none)"} for path ${path}`);
  }
  return format;
}
async function readBytes(path) {
  const absolute = resolve(path);
  try {
    return await fs.readFile(absolute);
  } catch (cause) {
    throw new OfficeSuiteError(ERROR_CODES.IO_FAILURE, `Failed to read ${absolute}`, cause);
  }
}

// src/xlsx/index.ts
async function summarize(path) {
  const format = detectFormat(path);
  if (format !== "xlsx" && format !== "csv" && format !== "tsv") {
    throw new OfficeSuiteError(ERROR_CODES.UNSUPPORTED_FORMAT, `summarize() requires a spreadsheet format; got ${format} for ${path}`);
  }
  const bytes = await readBytes(path);
  return { path, format, byteLength: bytes.byteLength };
}

// src/docx/index.ts
async function summarize2(path) {
  const format = detectFormat(path);
  if (format !== "docx") {
    throw new OfficeSuiteError(ERROR_CODES.UNSUPPORTED_FORMAT, `summarize() requires a docx file; got ${format} for ${path}`);
  }
  const bytes = await readBytes(path);
  return { path, format, byteLength: bytes.byteLength };
}

// src/pptx/index.ts
async function summarize3(path) {
  const format = detectFormat(path);
  if (format !== "pptx") {
    throw new OfficeSuiteError(ERROR_CODES.UNSUPPORTED_FORMAT, `summarize() requires a pptx file; got ${format} for ${path}`);
  }
  const bytes = await readBytes(path);
  return { path, format, byteLength: bytes.byteLength };
}

// src/pdf/index.ts
async function summarize4(path) {
  const format = detectFormat(path);
  if (format !== "pdf") {
    throw new OfficeSuiteError(ERROR_CODES.UNSUPPORTED_FORMAT, `summarize() requires a pdf file; got ${format} for ${path}`);
  }
  const bytes = await readBytes(path);
  return { path, format, byteLength: bytes.byteLength };
}

// src/cli.ts
var logger = createLogger({ level: process.env.CRABCODE_OFFICE_LOG_LEVEL ?? "info" });
var HELP = `crabcode-office <module> <action> <path>

modules: xlsx | docx | pptx | pdf
actions:
  summarize <path>   Report basic file metadata for the input.

This entry point is intentionally narrow. Domain workflows are delegated to
per-module adapters once those adapters land.`;
function parseArgs(argv) {
  if (argv.length < 3) {
    throw new OfficeSuiteError("INVALID_INPUT", "Expected: <module> <action> <path>");
  }
  const [moduleName, action, path] = argv;
  const allowedModules = new Set(["xlsx", "docx", "pptx", "pdf"]);
  if (!moduleName || !allowedModules.has(moduleName)) {
    throw new OfficeSuiteError("INVALID_INPUT", `Unknown module: ${moduleName ?? "(missing)"}`);
  }
  if (action !== "summarize") {
    throw new OfficeSuiteError("INVALID_INPUT", `Unknown action: ${action ?? "(missing)"}`);
  }
  if (!path) {
    throw new OfficeSuiteError("INVALID_INPUT", "Path argument is required");
  }
  return {
    module: moduleName,
    action: "summarize",
    path
  };
}
async function dispatch(args) {
  switch (args.module) {
    case "xlsx":
      return await summarize(args.path);
    case "docx":
      return await summarize2(args.path);
    case "pptx":
      return await summarize3(args.path);
    case "pdf":
      return await summarize4(args.path);
  }
}
async function main(argv) {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    process.stdout.write(HELP + `
`);
    return 0;
  }
  try {
    const args = parseArgs(argv);
    const result = await dispatch(args);
    process.stdout.write(JSON.stringify(result, null, 2) + `
`);
    return 0;
  } catch (err) {
    if (err instanceof OfficeSuiteError) {
      logger.error(err.message, { code: err.code });
      return 2;
    }
    logger.error("Unexpected failure", { error: err instanceof Error ? err.message : String(err) });
    return 1;
  }
}
function isDirectInvocation() {
  if (__require.main == __require.module)
    return true;
  if (!process.argv[1])
    return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve2(process.argv[1]));
  } catch {
    return fileURLToPath(import.meta.url) === resolve2(process.argv[1]);
  }
}
if (isDirectInvocation()) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
export {
  main
};
