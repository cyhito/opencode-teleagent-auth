/**
 * 活目录（lib/catalog.mjs）：模型跟着桌面端账号配置走，上新不用发版。
 *
 * 回归的真实缺口（2026-12-29）：桌面端目录里已有
 * `deepseek-v4.1-flash-1214-53zmyk`（旧的无后缀 id 进了 blacklist），
 * 而插件的静态清单没有它——请求被本地 404，选择器里也不出现。
 *
 * 全部用临时目录里的假账号配置，不碰真实账号与网络。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { parseJsonc, modelsFromNewApi, catalogModels, invalidateCatalog, FALLBACK_MODELS } from '../lib/catalog.mjs'
import { buildModels, visionOf } from '../lib/models.mjs'
import TeleAgentPlugin, { PROVIDER } from '../index.mjs'

const SCOPE = 'v1_public_1'

/** 桌面端真实目录的最小复刻（2026-12-29 实测那份的形状） */
function liveSection(extra = {}) {
  const entry = (id, name, limit) => ({ id, name, limit, options: { tool_stream: true } })
  return {
    blacklist: ['deepseek-v4.1-flash-1214'],
    models: {
      'chat-pro': entry('chat-pro', '智能', { context: 1_000_000, input: 1_000_000, output: 65_536 }),
      'chat-flagship': entry('chat-flagship', '旗舰', { context: 1_000_000, input: 1_000_000, output: 65_536 }),
      'chat-flash': entry('chat-flash', '极速', { context: 1_000_000, input: 1_000_000, output: 65_536 }),
      'chat-lite': entry('chat-lite', '轻量', { context: 100_000, output: 16_384 }),
      'chat-nano': entry('chat-nano', '轻速', { context: 100_000, output: 16_384 }),
      'xing4.1-preview': entry('xing4.1-preview', 'Xing4.1-Preview', { context: 1_024_000, input: 896_000, output: 128_000 }),
      'qwen4-max': entry('qwen4-max', 'Qwen4-Max', { context: 1_000_000, output: 65_536 }),
      'kimi-k3.1-pro-a': entry('kimi-k3.1-pro-a', 'Kimi K3.1 Pro', { context: 1_000_000, output: 65_536 }),
      'deepseek-v4.1-flash-1214': entry('deepseek-v4.1-flash-1214', 'DeepSeek V4.1 Flash 1214', { context: 1_000_000, output: 65_536 }),
      'deepseek-v4.1-flash-1214-53zmyk': entry('deepseek-v4.1-flash-1214-53zmyk', 'DeepSeek V4.1 Flash 1214', { context: 1_000_000, output: 65_536 }),
      'tele-safety-answer': entry('tele-safety-answer', 'tele-safety-answer', { context: 100_000, output: 16_384 }),
      ...extra,
    },
  }
}

describe('parseJsonc', () => {
  it('剥掉行注释 / 块注释 / 尾逗号', () => {
    const text = `{
      // 行注释
      "a": 1, /* 块注释 */
      "b": [1, 2,],
    }`
    expect(parseJsonc(text)).toEqual({ a: 1, b: [1, 2] })
  })

  it('字符串里的 // 与 /* 不是注释', () => {
    expect(parseJsonc('{"url":"https://x/y","s":"a /* b */ c"}')).toEqual({ url: 'https://x/y', s: 'a /* b */ c' })
  })

  it('转义引号不破坏字符串状态', () => {
    expect(parseJsonc('{"s":"a \\" // b","n":2}')).toEqual({ s: 'a " // b', n: 2 })
  })
})

describe('modelsFromNewApi', () => {
  it('blacklist 里的 id 不暴露（旧 DeepSeek id 已下架，带后缀的新 id 保留）', () => {
    const ids = modelsFromNewApi(liveSection()).map((m) => m.id)
    expect(ids).toContain('deepseek-v4.1-flash-1214-53zmyk')
    expect(ids).not.toContain('deepseek-v4.1-flash-1214')
  })

  it('内部安全模型 tele-safety-answer 不暴露', () => {
    expect(modelsFromNewApi(liveSection()).map((m) => m.id)).not.toContain('tele-safety-answer')
  })

  it('窗口取桌面端目录的值（1M 就是 1M，不再是收录时的 400K）', () => {
    const byId = Object.fromEntries(modelsFromNewApi(liveSection()).map((m) => [m.id, m]))
    expect(byId['chat-pro'].contextWindow).toBe(1_000_000)
    expect(byId['chat-lite'].maxTokens).toBe(16_384)
    expect(byId['xing4.1-preview'].inputWindow).toBe(896_000)
    expect(byId['deepseek-v4.1-flash-1214-53zmyk'].contextWindow).toBe(1_000_000)
  })

  it('已知模型保留实测覆盖（图片 / 倍率）；新模型保守：无图片、无倍率', () => {
    const byId = Object.fromEntries(modelsFromNewApi(liveSection()).map((m) => [m.id, m]))
    expect(byId['chat-pro'].vision).toBe(true)
    expect(byId['chat-pro'].rate).toBe('x0.6')
    expect(byId['chat-flash'].vision).toBe(true)
    expect(byId['deepseek-v4.1-flash-1214-53zmyk'].vision).toBe(false)
    expect(byId['deepseek-v4.1-flash-1214-53zmyk'].rate).toBeUndefined()
  })

  it('顺序：已知模型按收录顺序，新模型排在轻量/轻速之前', () => {
    expect(modelsFromNewApi(liveSection()).map((m) => m.id)).toEqual([
      'chat-pro', 'chat-flagship', 'chat-flash',
      'xing4.1-preview', 'qwen4-max', 'kimi-k3.1-pro-a',
      'deepseek-v4.1-flash-1214-53zmyk',
      'chat-lite', 'chat-nano',
    ])
  })

  it('limit 缺失 / 形状破的条目兜底，不抛', () => {
    const models = modelsFromNewApi({ models: { 'brand-new': { id: 'brand-new', name: '全新模型' }, broken: null } })
    expect(models).toHaveLength(1)
    expect(models[0].contextWindow).toBeGreaterThan(0)
    expect(models[0].maxTokens).toBeGreaterThan(0)
  })
})

describe('catalogModels / 钩子跟着目录走', () => {
  let home = ''
  const prev = {
    TELEAGENT_DATA: process.env.TELEAGENT_DATA,
    TELEAGENT_CONFIG: process.env.TELEAGENT_CONFIG,
  }

  /** 在临时 HOME 里写一份账号配置（data 目录里放 token.json 让 scope 可发现） */
  function writeConfig(section) {
    const configDir = path.join(home, '.config', 'TeleAgent', 'users', SCOPE)
    fs.mkdirSync(configDir, { recursive: true })
    const file = path.join(configDir, 'TeleAgent.jsonc')
    if (section === null) {
      fs.rmSync(file, { force: true })
      return
    }
    fs.writeFileSync(file, `// TeleAgent 账号配置\n${JSON.stringify({ provider: { NewApi: section } }, null, 2)}\n`)
  }

  function writeToken() {
    const dir = path.join(home, '.local', 'share', 'TeleAgent', 'users', SCOPE, 'app-auth')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'token.json'), '{}')
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'te-magpie-catalog-'))
    process.env.TELEAGENT_DATA = path.join(home, '.local', 'share', 'TeleAgent')
    process.env.TELEAGENT_CONFIG = path.join(home, '.config', 'TeleAgent')
    invalidateCatalog()
  })

  afterEach(() => {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    invalidateCatalog()
    fs.rmSync(home, { recursive: true, force: true })
  })

  it('读不到桌面端配置时回退保底清单', () => {
    expect(catalogModels(SCOPE)).toEqual(FALLBACK_MODELS)
  })

  it('读到目录时用目录（DeepSeek 出现在 buildModels 里）', () => {
    writeToken()
    writeConfig(liveSection())
    const models = buildModels(SCOPE)
    expect(models['deepseek-v4.1-flash-1214-53zmyk']).toBeTruthy()
    expect(models['deepseek-v4.1-flash-1214-53zmyk'].limit.context).toBe(1_000_000)
    expect(models['deepseek-v4.1-flash-1214']).toBeUndefined()
    expect(models['tele-safety-answer']).toBeUndefined()
    expect(visionOf('deepseek-v4.1-flash-1214-53zmyk', SCOPE)).toBe(false)
    expect(visionOf('chat-pro', SCOPE)).toBe(true)
  })

  it('30 秒内走缓存；invalidate 后立即看到目录变化（上新模型不用重启）', () => {
    writeToken()
    writeConfig(liveSection())
    expect(catalogModels(SCOPE).map((m) => m.id)).toContain('deepseek-v4.1-flash-1214-53zmyk')
    writeConfig(liveSection({
      'future-model': { id: 'future-model', name: '未来模型', limit: { context: 500_000, output: 32_768 } },
    }))
    expect(catalogModels(SCOPE).map((m) => m.id)).not.toContain('future-model')
    invalidateCatalog()
    expect(catalogModels(SCOPE).map((m) => m.id)).toContain('future-model')
  })

  it('config 钩子声明目录里的模型（含 DeepSeek）', async () => {
    writeToken()
    writeConfig(liveSection())
    const h = await TeleAgentPlugin({ magpie: { options: {} }, client: { app: { log() {} } } })
    const cfg = {}
    await h.config(cfg)
    expect(cfg.provider[PROVIDER].models['deepseek-v4.1-flash-1214-53zmyk']).toBeTruthy()
  })

  it('provider.models 钩子把目录新增的模型补进旧列表，收走已下架的插件模型', async () => {
    writeToken()
    writeConfig(liveSection())
    const h = await TeleAgentPlugin({ magpie: { options: {} }, client: { app: { log() {} } } })
    const stale = {
      'chat-pro': { id: 'chat-pro', name: '智能 · x0.6', limit: { context: 400_000, input: 400_000, output: 65_536 }, reasoning: true, tool_call: true, interleaved: { field: 'reasoning_content' } },
      'retired-model': { id: 'retired-model', name: '旧模型', reasoning: true, tool_call: true, interleaved: { field: 'reasoning_content' } },
      'my-own': { name: '用户自己的条目' },
    }
    const listed = await h.provider.models({ models: stale }, { auth: { key: SCOPE } })
    expect(listed['deepseek-v4.1-flash-1214-53zmyk']).toBeTruthy()
    expect(listed['chat-pro'].limit.context).toBe(1_000_000)
    expect(listed['chat-pro'].rate).toBe('x0.6')
    expect(listed['retired-model']).toBeUndefined()
    expect(listed['my-own'].name).toBe('用户自己的条目')
  })

  it('loader 放行目录新增的 id，仍然 404 目录外与 blacklist 的 id（不读凭据、不发请求）', async () => {
    writeToken()
    writeConfig(liveSection())
    const h = await TeleAgentPlugin({ magpie: { options: {} }, client: { app: { log() {} } } })
    const opts = await h.auth.loader(async () => ({ key: SCOPE }))
    const url = 'https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions'

    const blocked = await opts.fetch(url, { method: 'POST', body: JSON.stringify({ model: 'deepseek-v4.1-flash-1214' }) })
    expect(blocked.status).toBe(404)
    expect((await blocked.json()).error.message).toContain('deepseek-v4.1-flash-1214-53zmyk')

    const ghost = await opts.fetch(url, { method: 'POST', body: JSON.stringify({ model: 'ghost-model' }) })
    expect(ghost.status).toBe(404)

    // 新 id 过了目录拦截，走到凭据检查（临时 token 是坏的）：证明不再被 404
    try {
      await opts.fetch(url, { method: 'POST', body: JSON.stringify({ model: 'deepseek-v4.1-flash-1214-53zmyk', messages: [] }) })
      throw new Error('应该抛错')
    } catch (error) {
      expect(error.message).toContain('TeleAgent 凭据不可用')
    }
  })

  it('指定 scope 的配置坏了时回退其它已登录账号的目录', () => {
    writeToken()
    writeConfig(liveSection())
    const other = 'v1_public_2'
    const dir = path.join(home, '.local', 'share', 'TeleAgent', 'users', other, 'app-auth')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'token.json'), '{}')
    expect(catalogModels(other).map((m) => m.id)).toContain('deepseek-v4.1-flash-1214-53zmyk')
  })
})
