// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// @userland-run/nano/runners/wasm — wasm32-wasip1 programs on the host engine.

export { runWasm, scopesToPreopens, moduleCacheStats } from "./wasm-runtime.mjs";
export { registerWasmDelegate } from "./wasm-delegate.mjs";
export { createWasmAppRunner, appPreopens, WASM_APP_TIER, WASM_APP_DEFAULT_TIMEOUT_MS } from "./wasm-app.mjs";
export { createWasiService, createWarmWasmService, registerWasmServiceFromManifest } from "./wasi-service.mjs";
export { createWasiShim, WasiExit } from "./wasi-shim.mjs";
export { inspectWasm } from "./inspect.mjs";
