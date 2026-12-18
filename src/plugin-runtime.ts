/** Typed source adapter for the imported JavaScript Feishu runtime. */

import { Config as configSchema, apply as mountSurface } from './plugin.js'

/** Runtime configuration schema implemented by the imported Feishu surface. */
export const runtimeConfigSchema = configSchema

/** Runtime mount function implemented by the imported Feishu surface. */
export const mountRuntimeSurface = mountSurface
