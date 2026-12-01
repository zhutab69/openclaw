// Preloaded into OpenClaw gateway processes via NODE_OPTIONS (see OpenClaw.ps1).
// Node 24 worker threads emit "File descriptor N closed but not opened in
// unmanaged mode" whenever a worker closes an fd opened on another thread.
// OpenClaw 2026.11.x does this constantly; the warning is harmless but floods
// the gateway console. Only that exact message is dropped; every other
// process warning is passed through unchanged.
// NODE_OPTIONS (unlike --require on the command line) also reaches workers
// created with `execArgv: []`, which is how OpenClaw starts its workers.
"use strict";
const FD_NOISE = /closed but not opened in unmanaged mode/;
const originalEmitWarning = process.emitWarning;
process.emitWarning = function emitWarning(warning, ...rest) {
  const text = typeof warning === "string" ? warning : warning && warning.message;
  if (typeof text === "string" && FD_NOISE.test(text)) return;
  return originalEmitWarning.call(this, warning, ...rest);
};
