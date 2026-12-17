// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Service worker entry: listeners must register synchronously at startup.
import { startBackground } from "./background-service.js";

startBackground({ chrome, fetch: globalThis.fetch.bind(globalThis) });
