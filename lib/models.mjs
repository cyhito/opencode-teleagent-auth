/**
 * magpie 插件的模型清单。
 *
 * **目录是活的**：模型来自桌面端账号配置
 * `~/.config/TeleAgent/users/<scope>/TeleAgent.jsonc` 的 `provider.NewApi.models`
 * （客户端真正在用的那份，读法与缓存见 `lib/catalog.mjs`）。桌面端上新模型
 * （如 2026-12 的 DeepSeek）不需要插件发版：config / provider.models 钩子每次
 * 都重读目录，loader 的未知 id 拦截也按目录放行。
 *
 * `vision` 是实测结论，不是上游目录的声明（目录甚至标错，见
 * `docs/PROTOCOL.md` 第二节）：用同一张「蓝色三角形 + 文字 42」的图片逐个测，
 * 能正确读出的才算支持。目录新增、尚无实测记录的模型一律按不支持处理。
 *
 *   chat-pro       ✅ 正确识别
 *   chat-flash     ✅ 正确识别
 *   chat-lite      ❌ 返回 200 但内容与图片无关（胡编），不算支持
 *   chat-nano      ❌ HTTP 400 "telechat-29b is not a multimodal model"
 *   chat-flagship  ❌ HTTP 400 code 1210（参数不支持 image 内容块）
 */
import { ACCEPTED_EFFORTS, DEFAULT_EFFORT } from './effort.mjs'
import { catalogModels, FALLBACK_MODELS } from './catalog.mjs'

/**
 * 当前模型清单（顺序即选择器顺序）。**每次读都是活的**（30 秒缓存），
 * 不要解构后长期持有；保底清单在 `lib/catalog.mjs` 的 `FALLBACK_MODELS`。
 */
export function currentModels(scope) {
  return catalogModels(scope)
}

export { FALLBACK_MODELS }

/** 上游接受的思考档位（唯一事实来源在 `lib/effort.mjs`，这里转出方便同文件使用） */
export const TELEAI_ACCEPTED_EFFORTS = ACCEPTED_EFFORTS
export const TELEAI_DEFAULT_EFFORT = DEFAULT_EFFORT

/** 支持图片输入的模型 id 集合（实测结论，见 `lib/catalog.mjs` 的覆盖表） */
export function visionModelIds(scope) {
  return currentModels(scope).filter((m) => m.vision === true).map((m) => m.id)
}

/**
 * 某个模型 id 是否实测支持图片输入。
 *
 * 没有实测记录的 id 一律按「不支持」处理：插件已经在 loader 里把目录外的 id 404 掉了，
 * 真走到内容块检查时，保守一点只会多拦一次，不会把图片发给一个不认识的模型。
 */
export function visionOf(modelId, scope) {
  return visionModelIds(scope).includes(String(modelId ?? ''))
}

/** 上游聊天网关（OpenAI 兼容；签名用的 pathname 含 `/superCowork/sapi` 前缀） */
export const TELEAI_ORIGIN = 'https://agent.teleai.com.cn'
export const TELEAI_API_PREFIX = '/superCowork/sapi'
export const TELEAI_CHAT_PATH = '/api/v1/chat/completions'
/** 模型 API 基地址（magpie 拼 `/chat/completions`，所以这里到 `/v1` 为止） */
export const TELEAI_BASE_URL = TELEAI_ORIGIN + TELEAI_API_PREFIX + '/api/v1'
/** 签名时使用的完整 pathname */
export const TELEAI_SIGNED_PATH = TELEAI_API_PREFIX + TELEAI_CHAT_PATH
export const TELEAI_ROUTE_TARGET = 'ops-gateway'

/**
 * 把模型清单转成 OpenCode `Model`（magpie 的 `config` 钩子里的 `models`）。
 *
 * - `rate` 用厂商自己的写法（`x0.6`），magpie 会解析成倍率显示在选择器里；
 * - 只有实测支持视觉的模型才声明 `modalities.input.image`，否则 agent 会发图片
 *   而模型不接受（`1210` / `is not a multimodal model`）；
 * - `reasoning: true`：上游会返回 `reasoning_content`（实测有）；
 * - 思考档位：上游**只认 low / high / max**，且**不接受关闭思考**
 *   （「该模型始终思考，不支持关闭思考；请使用 low、high 或 max。」）。
 *   插件这一层**没有**声明档位的字段可用（magpie 的 `capabilities` 只认
 *   `reasoning` 这个布尔值，档位来自它自己的 provider 配置），所以档位是在
 *   发请求前削的，见 `lib/effort.mjs`；
 * - `tool_call: true`：上游支持 tools，且 magpie 会把工具的调用统一交给 agent 执行。
 */
export function buildModels(scope) {
  return Object.fromEntries(currentModels(scope).map((m) => [m.id, {
    name: m.rate ? `${m.name} · ${m.rate}` : m.name,
    id: m.id,
    limit: { context: m.contextWindow, input: m.inputWindow ?? m.contextWindow, output: m.maxTokens },
    reasoning: true,
    tool_call: true,
    attachment: m.vision,
    modalities: { input: m.vision ? ['text', 'image'] : ['text'], output: ['text'] },
    interleaved: { field: 'reasoning_content' },
    rate: m.rate,
  }]))
}
