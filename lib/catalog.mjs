/**
 * 模型目录：跟着桌面端走，不再靠发版补条目。
 *
 * 客户端真正在用的目录写在账号配置
 * `~/.config/TeleAgent/users/<scope>/TeleAgent.jsonc` 的 `provider.NewApi`：
 *
 *   - `models`：`{ id, name, limit: { context, input?, output }, options }`，
 *     桌面端更新目录时（上新模型、调窗口）会重写这份文件；
 *   - `blacklist`：客户端自己已经下架 / 屏蔽的 id，插件同样不暴露。
 *
 * 本模块只读本地文件，**不联网、不发模型请求**（上游对合成探测敏感，
 * 见 docs/PROTOCOL.md 的封号复盘）。读取带 30 秒 TTL 的缓存：magpie 每次
 * 列模型、每个请求都会问目录，不能每次都 stat + parse；30 秒也意味着
 * 桌面端上了新模型，最多半分钟后插件的 404 拦截就放行。
 *
 * 目录读不到（没装桌面端 / 文件损坏）时回退到 `FALLBACK_MODELS`——
 * 内置清单只作保底，不再是唯一事实来源。
 *
 * ## 实测覆盖
 *
 * 图片能力与积分倍率是实测结论，目录里没有（或标错，见 docs/PROTOCOL.md）：
 * 按 id 覆盖在目录条目上。目录新增的模型没有实测记录时一律按
 * 「不支持图片」处理（保守，图片会在本地被拦而不是发给上游挨 400）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { appPaths, currentScope, listCredentialScopes } from './credential.mjs'

/**
 * 保底目录（桌面端配置读不到时才用）。数值是收录当时的实测 / 目录快照，
 * 正常路径下以桌面端账号配置为准。
 */
export const FALLBACK_MODELS = [
  { id: 'chat-pro', name: '智能', contextWindow: 400_000, maxTokens: 65_536, rate: 'x0.6', vision: true },
  { id: 'chat-flagship', name: '旗舰', contextWindow: 400_000, maxTokens: 65_536, rate: 'x1.0', vision: false },
  { id: 'chat-flash', name: '极速', contextWindow: 400_000, maxTokens: 65_536, rate: 'x0.2', vision: true },
  { id: 'xing4.1-preview', name: 'Xing4.1-Preview', contextWindow: 1_024_000, inputWindow: 896_000, maxTokens: 128_000, vision: false },
  { id: 'qwen4-max', name: 'Qwen4-Max', contextWindow: 200_000, maxTokens: 65_536, rate: 'x2.1', vision: false },
  { id: 'kimi-k3.1-pro-a', name: 'Kimi K3.1 Pro', contextWindow: 200_000, maxTokens: 65_536, rate: 'x4.3', vision: false },
  { id: 'chat-lite', name: '轻量', contextWindow: 100_000, maxTokens: 16_384, rate: 'x0.5', vision: false },
  { id: 'chat-nano', name: '轻速', contextWindow: 100_000, maxTokens: 16_384, rate: 'x0.1', vision: false },
]

/** 按 id 的实测覆盖：图片能力（目录的声明与实测不符）与积分倍率（目录没有） */
const KNOWN_OVERRIDES = Object.fromEntries(FALLBACK_MODELS.map((m) => [m.id, { rate: m.rate, vision: m.vision }]))

/**
 * 内部模型（不是给用户选的对话模型）。目录里有也不暴露：
 * `tele-safety-answer` 是客户端的安全审核通道，混进选择器只会误导。
 */
const HIDDEN_MODEL_IDS = new Set(['tele-safety-answer'])

/** 新目录条目的保守默认（读不到 limit 时兜底，宁小勿大） */
const DEFAULT_CONTEXT = 100_000
const DEFAULT_OUTPUT = 16_384

/** 选择器顺序：已知模型按保底清单的先后，新模型排在轻量/轻速之前、按 id 排 */
const FALLBACK_ORDER = FALLBACK_MODELS.map((m) => m.id)
const TAIL_IDS = new Set(['chat-lite', 'chat-nano'])

const CATALOG_TTL_MS = 30_000

/** scope → { at, models }；`__current__` 是「当前账号」的缓存槽 */
const cache = new Map()

/** 剥掉 JSONC 的注释与尾逗号（字符串字面量里的 `//` 不受影响） */
export function parseJsonc(text) {
  let out = ''
  let inString = false
  let inLine = false
  let inBlock = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    const next = text[i + 1]
    if (inLine) {
      if (ch === '\n') { inLine = false; out += ch }
      continue
    }
    if (inBlock) {
      if (ch === '*' && next === '/') { inBlock = false; i += 1 }
      continue
    }
    if (inString) {
      out += ch
      if (ch === '\\') { out += next ?? ''; i += 1 }
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; out += ch; continue }
    if (ch === '/' && next === '/') { inLine = true; i += 1; continue }
    if (ch === '/' && next === '*') { inBlock = true; i += 1; continue }
    out += ch
  }
  out = out.replace(/,(\s*[}\]])/g, '$1')
  return JSON.parse(out)
}

/** 账号配置里的 provider.NewApi（读不到 / 坏了返回 null） */
function readNewApi(scope) {
  const file = path.join(appPaths().config, 'users', scope, 'TeleAgent.jsonc')
  try {
    const parsed = parseJsonc(fs.readFileSync(file, 'utf8'))
    const section = parsed?.provider?.NewApi
    if (section && typeof section === 'object') return section
  } catch { /* 文件缺失 / 损坏：换下一个候选 */ }
  return null
}

/**
 * 选一个能读出目录的账号：指定的 scope 优先；否则当前账号，
 * 再退回其余已登录账号（某个账号的配置坏了不该让所有模型消失——
 * 目录是同一份上游目录，账号之间只有新旧差别）。
 */
function catalogSection(scope) {
  const candidates = []
  if (scope) candidates.push(scope)
  else {
    try { candidates.push(currentScope()) } catch { /* 没有已登录账号 */ }
  }
  for (const listed of listCredentialScopes()) {
    if (!candidates.includes(listed)) candidates.push(listed)
  }
  for (const candidate of candidates) {
    const section = readNewApi(candidate)
    if (section && section.models && typeof section.models === 'object') return section
  }
  return null
}

function positiveNumber(value) {
  const num = Number(value)
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : undefined
}

/** 一条目录记录 → 插件的模型条目；形状太破（无 id）返回 null */
function modelFromEntry(key, entry) {
  if (!entry || typeof entry !== 'object') return null
  const id = typeof entry.id === 'string' && entry.id ? entry.id : key
  if (typeof id !== 'string' || id.length === 0) return null
  const overrides = KNOWN_OVERRIDES[id] ?? {}
  const limit = entry.limit && typeof entry.limit === 'object' ? entry.limit : {}
  const contextWindow = positiveNumber(limit.context) ?? DEFAULT_CONTEXT
  const inputWindow = positiveNumber(limit.input)
  const model = {
    id,
    name: typeof entry.name === 'string' && entry.name ? entry.name : id,
    contextWindow,
    maxTokens: positiveNumber(limit.output) ?? DEFAULT_OUTPUT,
    vision: overrides.vision === true,
  }
  if (inputWindow !== undefined && inputWindow !== contextWindow) model.inputWindow = inputWindow
  if (typeof overrides.rate === 'string') model.rate = overrides.rate
  return model
}

/** provider.NewApi → 排序后的模型数组（过滤 blacklist 与内部模型） */
export function modelsFromNewApi(section) {
  const blacklist = new Set(Array.isArray(section?.blacklist) ? section.blacklist.filter((x) => typeof x === 'string') : [])
  const seen = new Set()
  const models = []
  for (const [key, entry] of Object.entries(section?.models ?? {})) {
    const model = modelFromEntry(key, entry)
    if (!model) continue
    if (blacklist.has(model.id) || HIDDEN_MODEL_IDS.has(model.id) || seen.has(model.id)) continue
    seen.add(model.id)
    models.push(model)
  }
  models.sort((a, b) => {
    const tailA = TAIL_IDS.has(a.id) ? 1 : 0
    const tailB = TAIL_IDS.has(b.id) ? 1 : 0
    if (tailA !== tailB) return tailA - tailB
    const rankA = FALLBACK_ORDER.indexOf(a.id)
    const rankB = FALLBACK_ORDER.indexOf(b.id)
    if (rankA !== -1 && rankB !== -1) return rankA - rankB
    if (rankA !== -1) return -1
    if (rankB !== -1) return 1
    return a.id.localeCompare(b.id)
  })
  return models
}

/**
 * 当前模型清单（30 秒缓存）。桌面端目录优先，读不到回退内置清单。
 * 每次返回同一份数组引用直到缓存过期，调用方不要原地改它。
 */
export function catalogModels(scope) {
  const slot = scope || '__current__'
  const hit = cache.get(slot)
  const now = Date.now()
  if (hit && now - hit.at < CATALOG_TTL_MS) return hit.models
  let models = FALLBACK_MODELS
  const section = catalogSection(scope)
  if (section) {
    const live = modelsFromNewApi(section)
    if (live.length > 0) models = live
  }
  cache.set(slot, { at: now, models })
  return models
}

/** 丢掉缓存（桌面端刚更新完目录 / 测试用），下一次读取立即重读文件 */
export function invalidateCatalog() {
  cache.clear()
}
