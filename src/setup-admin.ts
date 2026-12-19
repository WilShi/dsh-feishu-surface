/** Loopback settings API for manual and QR-guided Feishu onboarding. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import type { ProfileContext } from '@deepseek-ai/dsh-app-boot'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import { toDataURL } from 'qrcode'
import type { Config as FeishuConfig, Credentials } from './plugin.js'
import { resolveCredentials } from './plugin.js'
import { createDisposableProxyFetch, resolveFeishuProxyUrl } from './proxy.js'
import type { DisposableProxyFetch } from './proxy.js'
import { createOpenPlatformApiClient } from './setup/client.js'
import type { OpenPlatformApiClient } from './setup/client.js'
import { configureFeishuApp } from './setup/configure.js'
import { createFeishuOpenPlatformApp } from './setup/create-app.js'
import { DEFAULT_APP_NAME } from './setup/manifest.js'
import { fetchOpenPlatformAppSecret, listOpenPlatformApps } from './setup/payloads.js'
import type { OpenPlatformAppSummary } from './setup/payloads.js'
import { writeProfileCredentialsAtPath } from './setup/profile-writer.js'
import type { GuidedConfig } from './setup/profile-writer.js'
import { classifyFeishuLoginError, loginFeishuWebSession } from './setup/qr-login.js'
import { feishuSessionFilePath, readStoredCookiesFromSessionFile, writeStoredCookiesToSessionFile } from './setup/session.js'

export const FEISHU_SETUP_API_PREFIX = '/feishu-setup-api'

/** Stable setup phases projected to the browser. */
export type FeishuSetupPhase =
  | 'starting'
  | 'awaiting_scan'
  | 'scan_confirm'
  | 'creating'
  | 'choosing'
  | 'configuring'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

/** Stable failure codes; arbitrary remote or credential-bearing errors never reach the browser. */
export type FeishuSetupFailureCode =
  | 'busy'
  | 'invalid_request'
  | 'credentials_rejected'
  | 'network'
  | 'login_timeout'
  | 'login_expired'
  | 'login_failed'
  | 'app_creation_failed'
  | 'app_configuration_failed'
  | 'profile_write_failed'
  | 'cancelled'
  | 'internal'

/** Non-secret current settings displayed by the browser page. */
export interface FeishuSetupConfigView {
  readonly configured: boolean
  readonly appId?: string
  readonly hasSecret: boolean
  readonly proxyUrl: string
  readonly locale: 'en-US' | 'zh-CN'
  readonly groupMentionMode: 'always' | 'never' | 'ambient' | 'topic'
  readonly requireWorkingDir: boolean
  readonly sessionVisibility: 'all' | 'workspace' | 'chat'
  readonly repoRoots: readonly string[]
}

/** One app the logged-in Open Platform account may configure. */
export interface FeishuSetupAppView {
  readonly appId: string
  readonly name: string
}

/** Public snapshot of one automatic setup task. */
export interface FeishuSetupTaskView {
  readonly id: string
  readonly phase: FeishuSetupPhase
  readonly mode: 'new' | 'select'
  readonly qrDataUrl?: string
  readonly apps?: readonly FeishuSetupAppView[]
  readonly appId?: string
  readonly failure?: FeishuSetupFailureCode
}

/** Manual credentials and behavior settings submitted by the browser. */
export interface FeishuManualSetupInput extends GuidedConfig {
  readonly appId: string
  readonly appSecret?: string
}

/** Automatic setup request. */
export interface FeishuAutomaticSetupInput extends GuidedConfig {
  readonly mode: 'new' | 'select'
  readonly appName?: string
  readonly description?: string
}

interface SetupNetwork {
  readonly fetch: typeof globalThis.fetch
  dispose(): Promise<void>
}

export interface FeishuSetupDependencies {
  readonly openNetwork: (proxyUrl: string) => SetupNetwork
  readonly login: typeof loginFeishuWebSession
  readonly createClient: typeof createOpenPlatformApiClient
  readonly createApp: typeof createFeishuOpenPlatformApp
  readonly configureApp: typeof configureFeishuApp
  readonly listApps: typeof listOpenPlatformApps
  readonly readAppSecret: typeof fetchOpenPlatformAppSecret
  readonly renderQr: (payload: string) => Promise<string>
  readonly readCachedCookies: typeof readStoredCookiesFromSessionFile
  readonly writeCachedCookies: typeof writeStoredCookiesToSessionFile
  readonly writeProfile: typeof writeProfileCredentialsAtPath
}

interface TaskState {
  readonly id: string
  readonly mode: 'new' | 'select'
  readonly abort: AbortController
  readonly settings: GuidedConfig
  phase: FeishuSetupPhase
  failure?: FeishuSetupFailureCode
  qrDataUrl?: string
  apps?: FeishuSetupAppView[]
  appId?: string
  network?: SetupNetwork
  client?: OpenPlatformApiClient
  selectionTimer?: ReturnType<typeof setTimeout>
}

const DEFAULT_DEPENDENCIES: FeishuSetupDependencies = {
  openNetwork: (proxyUrl: string): DisposableProxyFetch => createDisposableProxyFetch(proxyUrl),
  login: loginFeishuWebSession,
  createClient: createOpenPlatformApiClient,
  createApp: createFeishuOpenPlatformApp,
  configureApp: configureFeishuApp,
  listApps: listOpenPlatformApps,
  readAppSecret: fetchOpenPlatformAppSecret,
  renderQr: async payload => await toDataURL(payload, {
    errorCorrectionLevel: 'M', margin: 2, width: 320,
    color: { dark: '#171A21', light: '#FFFFFFFF' },
  }),
  readCachedCookies: readStoredCookiesFromSessionFile,
  writeCachedCookies: writeStoredCookiesToSessionFile,
  writeProfile: writeProfileCredentialsAtPath,
}

function appView(app: OpenPlatformAppSummary): FeishuSetupAppView {
  return { appId: app.clientId, name: app.name }
}

function validAppId(value: string): boolean {
  return /^cli_[A-Za-z0-9_-]{4,}$/.test(value)
}

function normalizeSettings(input: GuidedConfig): GuidedConfig {
  const proxyUrl = resolveFeishuProxyUrl(input.proxyUrl === undefined ? {} : { proxyUrl: input.proxyUrl })
  const repoRoots = (input.repoRoots ?? []).map(value => value.trim()).filter(value => value !== '')
  return {
    proxyUrl,
    locale: input.locale === 'en-US' ? 'en-US' : 'zh-CN',
    groupMentionMode: input.groupMentionMode ?? 'always',
    requireWorkingDir: input.requireWorkingDir ?? true,
    sessionVisibility: input.sessionVisibility ?? 'workspace',
    repoRoots,
  }
}

function taskView(task: TaskState | undefined): FeishuSetupTaskView | undefined {
  if (task === undefined) return undefined
  return {
    id: task.id,
    phase: task.phase,
    mode: task.mode,
    ...(task.qrDataUrl === undefined ? {} : { qrDataUrl: task.qrDataUrl }),
    ...(task.apps === undefined ? {} : { apps: task.apps.map(app => ({ ...app })) }),
    ...(task.appId === undefined ? {} : { appId: task.appId }),
    ...(task.failure === undefined ? {} : { failure: task.failure }),
  }
}

function active(task: TaskState | undefined): boolean {
  return task !== undefined && !['succeeded', 'failed', 'cancelled'].includes(task.phase)
}

function loginFailure(error: unknown): FeishuSetupFailureCode {
  switch (classifyFeishuLoginError(error)) {
    case 'cancelled': return 'cancelled'
    case 'network': return 'network'
    case 'timeout': return 'login_timeout'
    case 'qr_expired': return 'login_expired'
    default: return 'login_failed'
  }
}

/** Owns one automatic setup task and profile-safe manual writes. */
export class FeishuSetupController {
  private task: TaskState | undefined
  private closed = false

  constructor(
    private readonly profile: ProfileContext,
    private readonly config: FeishuConfig,
    private readonly deps: FeishuSetupDependencies = DEFAULT_DEPENDENCIES,
  ) {}

  /** Read non-secret current configuration and the active task. */
  status(): { config: FeishuSetupConfigView; task?: FeishuSetupTaskView } {
    const credentials = resolveCredentials(this.config)
    const proxyUrl = resolveFeishuProxyUrl(this.config)
    const currentTask = taskView(this.task)
    return {
      config: {
        configured: credentials !== undefined,
        ...(credentials?.appId === undefined ? {} : { appId: credentials.appId }),
        hasSecret: credentials?.appSecret !== undefined,
        proxyUrl,
        locale: this.config.locale === 'en-US' ? 'en-US' : 'zh-CN',
        groupMentionMode: this.config.groupMentionMode ?? 'always',
        requireWorkingDir: this.config.requireWorkingDir ?? true,
        sessionVisibility: this.config.sessionVisibility ?? 'workspace',
        repoRoots: [...(this.config.repoRoots ?? [])],
      },
      ...(currentTask === undefined ? {} : { task: currentTask }),
    }
  }

  /** Validate changed credentials and atomically update the active profile. */
  async saveManual(input: FeishuManualSetupInput): Promise<FeishuSetupConfigView> {
    if (this.closed || active(this.task)) throw new FeishuSetupError('busy')
    const appId = input.appId.trim()
    if (!validAppId(appId)) throw new FeishuSetupError('invalid_request')
    const existing = resolveCredentials(this.config)
    const submittedSecret = input.appSecret?.trim() ?? ''
    const appSecret = submittedSecret !== '' ? submittedSecret : existing?.appId === appId ? existing.appSecret : undefined
    if (appSecret === undefined || appSecret.length < 8) throw new FeishuSetupError('invalid_request')
    const settings = normalizeSettings(input)
    if (submittedSecret !== '' || existing?.appId !== appId) {
      const network = this.deps.openNetwork(settings.proxyUrl as string)
      try {
        if (!(await this.validateCredentials({ appId, appSecret }, network.fetch))) {
          throw new FeishuSetupError('credentials_rejected')
        }
      } catch (error) {
        if (error instanceof FeishuSetupError) throw error
        throw new FeishuSetupError('network')
      } finally {
        await network.dispose().catch(() => undefined)
      }
    }
    try {
      this.deps.writeProfile(this.profile.patchPath, { appId, appSecret }, settings)
    } catch {
      throw new FeishuSetupError('profile_write_failed')
    }
    return {
      configured: true,
      appId,
      hasSecret: true,
      proxyUrl: settings.proxyUrl as string,
      locale: settings.locale ?? 'zh-CN',
      groupMentionMode: settings.groupMentionMode ?? 'always',
      requireWorkingDir: settings.requireWorkingDir ?? true,
      sessionVisibility: settings.sessionVisibility ?? 'workspace',
      repoRoots: [...(settings.repoRoots ?? [])],
    }
  }

  /** Start a QR-guided create-or-select flow without holding the HTTP response. */
  startAutomatic(input: FeishuAutomaticSetupInput): FeishuSetupTaskView {
    if (this.closed || active(this.task)) throw new FeishuSetupError('busy')
    const settings = normalizeSettings(input)
    const task: TaskState = {
      id: randomUUID(), mode: input.mode, phase: 'starting', abort: new AbortController(), settings,
    }
    this.task = task
    void this.runAutomatic(task, input).catch(() => {
      if (task.phase === 'cancelled') return
      task.phase = 'failed'
      task.failure ??= 'internal'
      void this.releaseTaskResources(task)
    })
    return taskView(task) as FeishuSetupTaskView
  }

  /** Configure one app chosen from the current account's app list. */
  configureSelected(taskId: string, appId: string): FeishuSetupTaskView {
    const task = this.task
    if (task === undefined || task.id !== taskId || task.phase !== 'choosing' || task.client === undefined) {
      throw new FeishuSetupError('invalid_request')
    }
    if (!task.apps?.some(app => app.appId === appId)) throw new FeishuSetupError('invalid_request')
    task.phase = 'configuring'
    task.appId = appId
    if (task.selectionTimer !== undefined) clearTimeout(task.selectionTimer)
    delete task.selectionTimer
    void this.configureExisting(task, task.client, appId).catch(() => {
      if (task.phase === 'cancelled') return
      task.phase = 'failed'
      task.failure ??= 'app_configuration_failed'
      void this.releaseTaskResources(task)
    })
    return taskView(task) as FeishuSetupTaskView
  }

  /** Cancel the active task and release its proxy dispatcher. */
  async cancel(taskId: string): Promise<FeishuSetupTaskView> {
    const task = this.task
    if (task === undefined || task.id !== taskId) throw new FeishuSetupError('invalid_request')
    if (!active(task)) return taskView(task) as FeishuSetupTaskView
    task.phase = 'cancelled'
    task.failure = 'cancelled'
    task.abort.abort()
    await this.releaseTaskResources(task)
    return taskView(task) as FeishuSetupTaskView
  }

  /** Stop background work during plugin reload. */
  async dispose(): Promise<void> {
    this.closed = true
    if (this.task !== undefined && active(this.task)) await this.cancel(this.task.id)
  }

  private async validateCredentials(credentials: Credentials, fetchImpl: typeof globalThis.fetch): Promise<boolean> {
    const response = await fetchImpl('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: credentials.appId, app_secret: credentials.appSecret }),
    })
    const value: unknown = await response.json()
    return response.ok && typeof value === 'object' && value !== null && !Array.isArray(value)
      && Reflect.get(value, 'code') === 0
  }

  private async runAutomatic(task: TaskState, input: FeishuAutomaticSetupInput): Promise<void> {
    task.network = this.deps.openNetwork(task.settings.proxyUrl as string)
    const sessionPath = feishuSessionFilePath()
    let cookies = this.deps.readCachedCookies(sessionPath)
    let clientResult = cookies === null ? undefined : await this.deps.createClient(cookies, { fetchImpl: task.network.fetch })
    if (clientResult !== undefined && !clientResult.ok && clientResult.reason === 'network') {
      task.failure = 'network'
      throw new Error('network')
    }
    if (clientResult === undefined || !clientResult.ok) {
      cookies = await this.deps.login({
        fetchImpl: task.network.fetch,
        signal: task.abort.signal,
        maxWaitMs: 180_000,
        onQrCode: async ({ qrPayload }) => {
          task.qrDataUrl = await this.deps.renderQr(qrPayload)
          task.phase = 'awaiting_scan'
        },
        onStatus: (status) => { if (status.startsWith('scanned')) task.phase = 'scan_confirm' },
      }).catch((error: unknown) => {
        task.failure = loginFailure(error)
        throw error
      })
      this.deps.writeCachedCookies(sessionPath, cookies)
      clientResult = await this.deps.createClient(cookies, { fetchImpl: task.network.fetch })
    }
    if (!clientResult.ok) {
      task.failure = clientResult.reason === 'network' ? 'network' : 'login_failed'
      throw new Error('client')
    }
    task.client = clientResult.client
    if (task.mode === 'select') {
      const apps = await this.deps.listApps(clientResult.client)
      task.apps = apps.map(appView)
      task.phase = 'choosing'
      task.selectionTimer = setTimeout(() => {
        if (task.phase !== 'choosing') return
        task.phase = 'failed'
        task.failure = 'login_timeout'
        void this.releaseTaskResources(task)
      }, 10 * 60_000)
      return
    }
    if (clientResult.identity === undefined) {
      task.failure = 'login_failed'
      throw new Error('identity')
    }
    task.phase = 'creating'
    const created = await this.deps.createApp(clientResult.client, {
      name: input.appName?.trim() || DEFAULT_APP_NAME,
      description: input.description?.trim() || 'A DSH agent on Feishu.',
      creatorUserId: clientResult.identity.userId,
    })
    if (!created.ok || created.appId === undefined || created.appSecret === undefined) {
      task.failure = 'app_creation_failed'
      throw new Error('create')
    }
    task.appId = created.appId
    await this.complete(task, { appId: created.appId, appSecret: created.appSecret })
  }

  private async configureExisting(task: TaskState, client: OpenPlatformApiClient, appId: string): Promise<void> {
    const configured = await this.deps.configureApp(client, appId, { publish: true })
    if (!configured.ok) {
      task.failure = 'app_configuration_failed'
      throw new Error('configure')
    }
    const appSecret = await this.deps.readAppSecret(client, appId)
    await this.complete(task, { appId, appSecret })
  }

  private async complete(task: TaskState, credentials: Credentials): Promise<void> {
    try {
      this.deps.writeProfile(this.profile.patchPath, credentials, task.settings)
    } catch {
      task.failure = 'profile_write_failed'
      throw new Error('profile')
    }
    task.phase = 'succeeded'
    await this.releaseTaskResources(task)
  }

  private async releaseTaskResources(task: TaskState): Promise<void> {
    if (task.selectionTimer !== undefined) clearTimeout(task.selectionTimer)
    delete task.selectionTimer
    const network = task.network
    delete task.network
    delete task.client
    await network?.dispose().catch(() => undefined)
  }
}

/** Typed business error mapped by the route layer. */
export class FeishuSetupError extends Error {
  constructor(readonly code: FeishuSetupFailureCode) {
    super(code)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function parseSettings(value: Record<string, unknown>): GuidedConfig {
  const repoRoots = Array.isArray(value.repoRoots) && value.repoRoots.every(item => typeof item === 'string')
    ? value.repoRoots
    : undefined
  const groupMentionMode = ['always', 'never', 'ambient', 'topic'].includes(String(value.groupMentionMode))
    ? value.groupMentionMode as GuidedConfig['groupMentionMode']
    : undefined
  const locale = value.locale === 'en-US' || value.locale === 'zh-CN' ? value.locale : undefined
  const sessionVisibility = ['all', 'workspace', 'chat'].includes(String(value.sessionVisibility))
    ? value.sessionVisibility as GuidedConfig['sessionVisibility']
    : undefined
  return {
    ...(repoRoots === undefined ? {} : { repoRoots }),
    ...(groupMentionMode === undefined ? {} : { groupMentionMode }),
    ...(locale === undefined ? {} : { locale }),
    ...(sessionVisibility === undefined ? {} : { sessionVisibility }),
    ...(typeof value.requireWorkingDir === 'boolean' ? { requireWorkingDir: value.requireWorkingDir } : {}),
    ...(typeof value.proxyUrl === 'string' ? { proxyUrl: value.proxyUrl } : {}),
  }
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += buffer.length
    if (length > 64 * 1024) throw new FeishuSetupError('invalid_request')
    // Node's stream iterator types expose Buffer<any>; copying fixes the backing-store type.
    chunks.push(Buffer.from(buffer))
  }
  if (chunks.length === 0) return {}
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed
  } catch {
    throw new FeishuSetupError('invalid_request')
  }
}

function send(response: ServerResponse, status: number, body: object): void {
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.end(JSON.stringify(body))
}

/** Register the same-origin settings routes and return their disposer. */
export function registerFeishuSetupRoutes(webServer: WebServer, controller: FeishuSetupController): () => void {
  return webServer.register({
    kind: 'prefix',
    path: FEISHU_SETUP_API_PREFIX,
    handler: async (request, response) => {
      const method = request.method ?? 'GET'
      const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname.slice(FEISHU_SETUP_API_PREFIX.length) || '/status'
      try {
        if (method === 'GET' && (path === '/status' || path === '/task')) {
          send(response, 200, { ok: true, ...controller.status() })
          return
        }
        if (method !== 'POST') {
          send(response, 405, { ok: false, code: 'invalid_request' })
          return
        }
        if ((request.headers['content-type'] ?? '').split(';', 1)[0]?.trim() !== 'application/json') {
          send(response, 415, { ok: false, code: 'invalid_request' })
          return
        }
        const body = await readBody(request)
        if (!isRecord(body)) throw new FeishuSetupError('invalid_request')
        if (path === '/manual') {
          const appId = optionalString(body.appId)
          if (appId === undefined) throw new FeishuSetupError('invalid_request')
          const appSecret = optionalString(body.appSecret)
          const config = await controller.saveManual({
            ...parseSettings(body), appId,
            ...(appSecret === undefined ? {} : { appSecret }),
          })
          send(response, 200, { ok: true, config })
          return
        }
        if (path === '/automatic/start') {
          const mode = body.mode === 'new' || body.mode === 'select' ? body.mode : undefined
          if (mode === undefined) throw new FeishuSetupError('invalid_request')
          const appName = optionalString(body.appName)
          const description = optionalString(body.description)
          const task = controller.startAutomatic({
            ...parseSettings(body), mode,
            ...(appName === undefined ? {} : { appName }),
            ...(description === undefined ? {} : { description }),
          })
          send(response, 202, { ok: true, task })
          return
        }
        if (path === '/automatic/configure') {
          const taskId = optionalString(body.taskId)
          const appId = optionalString(body.appId)
          if (taskId === undefined || appId === undefined) throw new FeishuSetupError('invalid_request')
          send(response, 202, { ok: true, task: controller.configureSelected(taskId, appId) })
          return
        }
        if (path === '/automatic/cancel') {
          const taskId = optionalString(body.taskId)
          if (taskId === undefined) throw new FeishuSetupError('invalid_request')
          send(response, 200, { ok: true, task: await controller.cancel(taskId) })
          return
        }
        throw new FeishuSetupError('invalid_request')
      } catch (error) {
        const code = error instanceof FeishuSetupError ? error.code : 'internal'
        send(response, code === 'busy' ? 409 : 400, { ok: false, code })
      }
    },
  })
}
