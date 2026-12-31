/** Loader entry for the built-in Feishu and Lark conversational client. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-settings'
import { mountRuntimeSurface, runtimeConfigSchema } from './plugin-runtime.ts'
import { FeishuSetupController, registerFeishuSetupRoutes } from './setup-admin.ts'

export const name = 'feishu'
export const inject: string[] = []

/** Configuration accepted by the Feishu and Lark conversational client. */
export interface Config {
  /** Feishu app id; falls back to the `FEISHU_APP_ID` environment variable. */
  readonly appId?: string
  /** Feishu app secret; falls back to the `FEISHU_APP_SECRET` environment variable. */
  readonly appSecret?: string
  /** Feishu outbound proxy; falls back to `FEISHU_PROXY_URL`, then the deployment default. */
  readonly proxyUrl?: string
  /** Working directory for Sessions created by the bridge. */
  readonly defaultCwd?: string
  /** Directory for durable surface state and Session mappings. */
  readonly dataDir?: string
  /** Provider route selected for newly created Agents. */
  readonly provider?: string
  /** Model selected for newly created Agents. */
  readonly model?: string
  /** Agent preset selected for newly created Feishu Sessions. */
  readonly agentPreset?: string
  /** Minimum interval in milliseconds between streaming-card updates. */
  readonly cardThrottleMs?: number
  /** Maximum wait in milliseconds for approval or question input. */
  readonly interactionTimeoutMs?: number
  /** Environment variable whose model API key is promoted into DSH credentials. */
  readonly apiKeyEnv?: string
  /** Group-message policy that controls when the bot requires an at-mention. */
  readonly groupMentionMode?: 'always' | 'never' | 'ambient' | 'topic'
  /** Chat ids allowed to use the client. Empty means no chat allowlist; without any allowlist inbound access is denied by default. */
  readonly allowedChats?: string[]
  /** User open ids allowed to use the client. Empty means no user allowlist; without any allowlist inbound access is denied by default. */
  readonly allowedUsers?: string[]
  /** Explicitly allow every Feishu user and chat (dangerous; default false). */
  readonly allowAll?: boolean
  /** Whether `/log` is permitted without a chat or user allowlist. */
  readonly allowLogExport?: boolean
  /** Maximum byte size of the active Feishu-only log before rotation. */
  readonly logMaxBytes?: number
  /** Number of rotated Feishu-only log files to retain. */
  readonly logMaxFiles?: number
  /** Maximum turns waiting behind one running chat turn. */
  readonly maxQueuedTurns?: number
  /** Maximum attachments waiting for a chat's next instruction. */
  readonly maxPendingAttachments?: number
  /** Handling policy for an unrecognized slash-command line. */
  readonly unknownCommand?: 'error' | 'passthrough'
  /** Root directories scanned one level deep when the user opens the workspace picker. */
  readonly repoRoots?: string[]
  /** Whether a chat must select a working directory before it can start a turn. */
  readonly requireWorkingDir?: boolean
  /** Maximum Session scope visible through the Feishu client. */
  readonly sessionVisibility?: 'all' | 'workspace' | 'chat'
  /** Locale used for bot cards, panels, labels, and notices. */
  readonly locale?: 'en-US' | 'zh-CN'
  /** Emoji names used for received, completed, failed, and stopped acknowledgements. */
  readonly reactions?: {
    /** Emoji added when an inbound message is accepted. */
    readonly received?: string
    /** Emoji added when a turn completes successfully. */
    readonly done?: string
    /** Emoji added when a turn fails. */
    readonly error?: string
    /** Emoji added when a turn is stopped. */
    readonly stopped?: string
  }
}

export const Config: typeof runtimeConfigSchema = runtimeConfigSchema

/**
 * Mount the Feishu client for one Loader entry.
 * @param ctx - Plugin context that supplies DSH services as they become available.
 * @param config - Validated Feishu application and behavior settings.
 * @returns A promise settled after durable state is loaded and the runtime surface is mounted.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  await mountRuntimeSurface(ctx, config)
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), 'feishu: custom settings page')
  })
  ctx.inject(['webServer', 'profileContext'], (child) => {
    const controller = new FeishuSetupController(child.profileContext, config)
    child.effect(() => {
      const unregister = registerFeishuSetupRoutes(child.webServer, controller)
      return async () => {
        unregister()
        await controller.dispose()
      }
    }, 'feishu: setup management routes')
  })
}
