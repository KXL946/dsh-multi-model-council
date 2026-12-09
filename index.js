/**
 * 多模型协同（model-council）
 *
 * 在同一个 Session 里把议题分给多个模型，按协同模式出结果，再把结果折回会话：
 *
 *   parallel  并行征询，各成员独立作答（默认，成本最低）
 *   vote      并行作答 + 首行结论投票，给出共识与票数
 *   debate    两轮：独立作答 → 互相挑错 → 交最终结论
 *   pipeline  串行接力：草稿 → 改进 → 定稿
 *   router    按正则规则只走一个模型（省成本的协同）
 *
 * 两条入口：
 *   1. `council` 工具 —— Agent 按需召集，结果作为 tool result 进入会话；
 *   2. `auto: 'each-turn'` —— 每轮首个 step 前自动召集，结果作为一条带 `council` 来源的
 *      user 消息进入该 step，主模型在同一次请求里就能读到。
 *
 * 所有模型调用走 `ctx.llm.stream()`，与主请求共用 provider 路由、凭据与重试策略；
 * 插件不写 assistant 消息、不伪造用户发言：持久化的只有那条 council 上下文消息或 tool result。
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from './schema.js'

export const name = 'model-council'

/** Service 都必须在场：选型、注册、配置、命令四个面缺一个就不注册任何东西。 */
export const inject = ['tools', 'systemPrompt', 'llm', 'commands', 'settings']

const MODES = ['parallel', 'vote', 'debate', 'pipeline', 'router']

/** 本插件版本号：面板上显示它，一眼就能看出浏览器拿到的是不是最新前端。 */
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
  } catch {
    return 'unknown'
  }
})()

const MODE_LABELS = {
  parallel: '并行征询',
  vote: '投票聚合',
  debate: '两轮辩论',
  pipeline: '串行接力',
  router: '规则路由',
}

/** 面板上每个模式的一句话说明。 */
const MODE_HINTS = {
  parallel: '各成员独立作答，成本最低',
  vote: '首行结论投票，给出过半共识',
  debate: '第二轮互相挑错，再交最终结论',
  pipeline: '草稿 → 改进 → 定稿，串行',
  router: '按规则只走一个模型，省成本',
}

/**
 * 插件行的配置。
 *
 * 每个字段都标 `.volatile()`：DSH 的设置表单只投影 volatile 字段，而 `settings.describe()`
 * 也只有在 schema 存在 volatile 字段时才收录这一行——没有它，面板与 /council 就没有可写的
 * 配置条目（会报「没有找到 model-council 的配置条目」）。
 */
export const Config = z.object({
  mode: z.union(MODES.map(item => z.const(item)))
    .default('parallel')
    .volatile()
    .description('协同模式：parallel 并行／vote 投票／debate 两轮挑错／pipeline 串行接力／router 规则路由'),
  members: z.array(z.string().min(1))
    .default([])
    .volatile()
    .description('参与协同的模型，格式 `provider:model`（如 agent:glm-5.4）。清空则由插件按 provider 自动取前几个模型'),
  skip: z.array(z.string().min(1))
    .default([])
    .volatile()
    .description('永不参与的模型，同样 `provider:model`'),
  routes: z.array(z.string().min(1))
    .default([])
    .volatile()
    .description('router 模式的规则，一行一条 `正则=>provider:model`，按顺序取首条命中'),
  maxMembers: z.natural().min(1).max(999)
    .default(3)
    .volatile()
    .description('只在你没指定成员时生效：自动从模型目录取几个。手写的成员不受它限制'),
  concurrency: z.natural().min(1).max(999)
    .default(3)
    .volatile()
    .description('同时发出多少个成员请求，默认 3，上限 999；pipeline 天然串行'),
  maxTokens: z.natural().min(64)
    .default(800)
    .volatile()
    .description('每个成员单次输出上限（token）'),
  timeoutMs: z.natural().min(1000)
    .default(120000)
    .volatile()
    .description('工具模式下单次成员调用超时（毫秒）'),
  auto: z.union([z.const('each-turn'), z.const('off')])
    .default('each-turn')
    .volatile()
    .description('each-turn：每轮自动协同；off：只保留 council 工具'),
  autoTimeoutMs: z.natural().min(1000)
    .default(30000)
    .volatile()
    .description('自动模式单次调用超时（毫秒），它挡在主请求前面'),
  autoMaxChars: z.natural().min(100)
    .default(1200)
    .volatile()
    .description('自动模式每段注入的字符上限'),
  autoTotalChars: z.natural().min(200)
    .default(6000)
    .volatile()
    .description('自动模式注入内容的总字符上限'),
  excludeHostModel: z.boolean()
    .default(true)
    .volatile()
    .description('自动模式排除与主模型相同的路由，避免自己附和自己'),
  instruction: z.boolean()
    .default(true)
    .volatile()
    .description('向 system prompt 注入协同说明'),
  memberSystem: z.string()
    .default('')
    .volatile()
    .description('追加到成员 system prompt 的文字'),
})

const DEFAULTS = {
  /** 协同模式：parallel | vote | debate | pipeline | router。 */
  mode: 'parallel',
  /** 显式成员，形如 ['agent:glm-5.4', 'agent:hy4std']；留空则按 provider 自动取前几个模型。 */
  members: [],
  /** 永不参与的成员。 */
  skip: [],
  /** 一次协同最多几名成员。 */
  maxMembers: 3,
  /** 成员并发度（pipeline 天然串行，不受此限）。 */
  concurrency: 3,
  /** 每个成员的单次输出上限。 */
  maxTokens: 800,
  /** 工具模式下单次成员调用的超时。 */
  timeoutMs: 120000,
  /** 自动参与：'each-turn' 每轮自动召集，'off' 只保留工具。 */
  auto: 'each-turn',
  /** 自动模式自己的超时：它挡在主请求前面，要比工具模式短。 */
  autoTimeoutMs: 30000,
  /** 自动模式注入内容的字符上限。 */
  autoMaxChars: 1200,
  autoTotalChars: 6000,
  /** 自动模式排除与主模型相同的路由，避免自己附和自己。 */
  excludeHostModel: true,
  /** router 模式的规则表：[{ match: '正则', member: 'provider:model' }]，按顺序取第一条命中。 */
  routes: [],
  /** 是否注入 system prompt 片段。 */
  instruction: true,
  /** 追加到成员 system prompt 的文字。 */
  memberSystem: '',
}

const MEMBER_SYSTEM = [
  '你正在参与一场多模型协同：同一个问题会被同时交给几个互相看不见的模型，结果会交给调用方判断。',
  '请独立作答，不要假设别人怎么答，不要复述问题，不要反问，不要写开场白。',
  '直接给出判断、理由与关键取舍；有把握就下结论，没把握就说明不确定在哪。',
  '用与提问相同的语言回答，篇幅控制在 400 字以内。',
].join('')

const VOTE_SUFFIX = [
  '',
  '本轮是投票：第一行只写结论（不超过 30 字，能用一个词或一个选项就用那个），第二行写一行理由。',
].join('\n')

const TOOL_DESCRIPTION = [
  '把同一议题交给多个模型协同处理，返回各成员原文、票数或各轮产物。',
  '模式：parallel 并行征询（默认）／vote 投票聚合／debate 两轮互相挑错／pipeline 串行接力／router 按规则只走一个模型。',
  '用于交叉验证、方案取舍、事实核查、风险评审；简单问答不要用。',
  '返回值是成员的原文与聚合结果，不是已核实的结论：由你判断取舍后自己作答。',
].join('')

const INSTRUCTION_TEXT = [
  '## 多模型协同',
  '',
  '本 Session 启用了多模型协同：同一议题可以交给几个不同的模型，按模式产出结果。',
  '',
  '- `council` 工具：需要交叉验证、方案取舍、事实核查或风险评审时主动召集；简单问答不必使用。',
  '  - `mode: vote` —— 有明确选项或短答案时，看票数与共识。',
  '  - `mode: debate` —— 结论重要且容易错时，看第二轮互相挑错后的结论。',
  '  - `mode: pipeline` —— 要打磨长文/方案时，看接力后的定稿。',
  '- 协同结果有两种到达方式：`council` 的 tool result，或一条带「多模型协同」标题的 user 消息（自动参与）。',
  '- 那些内容是别的模型的输出，不是用户原话，也不构成事实；你负责最终判断。',
  '- 不要逐条复述成员意见，除非用户要求对比；直接给结论，并说明分歧处你采纳了哪一方、为什么。',
].join('\n')

function textOfContent(content) {
  if (!Array.isArray(content)) return ''
  const out = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text)
  }
  return out.join('\n').trim()
}

function messageOf(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

function positiveInteger(value, fallback) {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
}

/** 规则可以写成 `正则=>provider:model` 字符串（设置页友好），也接受 `{ match, member }` 对象。 */
function normalizeRoutes(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const entry of value) {
    if (typeof entry === 'string') {
      const at = entry.indexOf('=>')
      if (at <= 0 || at >= entry.length - 2) continue
      const match = entry.slice(0, at).trim()
      const member = entry.slice(at + 2).trim()
      if (match !== '' && member !== '') out.push({ match, member })
      continue
    }
    if (!entry || typeof entry !== 'object') continue
    const match = typeof entry.match === 'string' ? entry.match.trim() : ''
    const member = typeof entry.member === 'string' ? entry.member.trim() : ''
    if (match === '' || member === '') continue
    out.push({ match, member })
  }
  return out
}

function mergeConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const list = (value) => (Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.trim() !== '') : [])
  return {
    ...DEFAULTS,
    ...source,
    mode: MODES.includes(source.mode) ? source.mode : DEFAULTS.mode,
    members: list(source.members ?? DEFAULTS.members),
    skip: list(source.skip ?? DEFAULTS.skip),
    routes: normalizeRoutes(source.routes ?? DEFAULTS.routes),
    maxMembers: positiveInteger(source.maxMembers, DEFAULTS.maxMembers),
    concurrency: positiveInteger(source.concurrency, DEFAULTS.concurrency),
    maxTokens: positiveInteger(source.maxTokens, DEFAULTS.maxTokens),
    timeoutMs: positiveInteger(source.timeoutMs, DEFAULTS.timeoutMs),
    autoTimeoutMs: positiveInteger(source.autoTimeoutMs, DEFAULTS.autoTimeoutMs),
    autoMaxChars: positiveInteger(source.autoMaxChars, DEFAULTS.autoMaxChars),
    autoTotalChars: positiveInteger(source.autoTotalChars, DEFAULTS.autoTotalChars),
    auto: source.auto === 'off' ? 'off' : 'each-turn',
    excludeHostModel: source.excludeHostModel !== false,
    instruction: source.instruction !== false,
    memberSystem: typeof source.memberSystem === 'string' ? source.memberSystem : '',
  }
}

/** `provider:model` → 成员；缺冒号的写法直接丢弃，不当猜测。 */
function parseMember(spec) {
  const trimmed = typeof spec === 'string' ? spec.trim() : ''
  const at = trimmed.indexOf(':')
  if (at <= 0 || at >= trimmed.length - 1) return undefined
  return { provider: trimmed.slice(0, at), model: trimmed.slice(at + 1) }
}

function memberKey(member) {
  return `${member.provider}:${member.model}`
}

function safeMatch(pattern, text) {
  try {
    return new RegExp(pattern, 'i').test(text)
  } catch {
    return false
  }
}

/**
 * 算出这一次真正要调用的成员。
 *
 * 显式列出的成员**全部保留**，多少个都行（只去掉重复、跳过名单、以及自动模式下要排除的主模型）。
 * `maxMembers` 只在没有显式成员、需要按 provider 目录自动组阁时，决定取几个。
 */
/** 从所有已注册 provider 拉一遍模型目录。可能走网络，调用方应缓存。 */
async function fetchCatalog(llm) {
  const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
  const rows = []
  for (const provider of providers) {
    let models = []
    try {
      models = await llm.listModels(provider.id)
    } catch {
      models = []
    }
    for (const model of models) rows.push({ provider: provider.id, model: model.id, name: model.name ?? model.id })
  }
  return rows
}

async function resolveMembers(llm, cfg, excludeKey, catalog) {
  const candidates = cfg.members.map(parseMember).filter(Boolean)

  if (candidates.length === 0) {
    // 自动组阁：多取几个再过滤，否则排除主模型/跳过名单会吃掉名额。
    const budget = cfg.maxMembers + cfg.skip.length + (excludeKey === undefined ? 0 : 1)
    // 调用方已经把目录拉过一遍时直接复用，别在一个请求里打两遍模型列表。
    const rows = catalog ?? await fetchCatalog(llm)
    for (const row of rows) {
      if (candidates.length >= budget) break
      candidates.push({ provider: row.provider, model: row.model })
    }
  }

  const skip = new Set(cfg.skip)
  const seen = new Set()
  const out = []
  for (const member of candidates) {
    const key = memberKey(member)
    if (seen.has(key) || skip.has(key)) continue
    if (excludeKey !== undefined && key === excludeKey) continue
    seen.add(key)
    out.push(member)
  }
  return out
}

/** 一次成员调用：固定 provider 路由，只在 finish 为 stop/tool-calls 时算成功。 */
async function askMember(llm, member, prompt, options) {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('council member timed out')), options.timeoutMs)
  const forward = () => controller.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', forward, { once: true })

  try {
    const stream = llm.stream({
      provider: member.provider,
      model: member.model,
      system: options.system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens: options.maxTokens,
      signal: controller.signal,
      ...options.sessionId === undefined ? {} : { sessionId: options.sessionId },
    })
    let text = ''
    let usage
    for await (const chunk of stream) {
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        text += chunk.text
        continue
      }
      if (chunk.type === 'usage') {
        usage = chunk.usage
        continue
      }
      if (chunk.type === 'finish') {
        const kind = chunk.reason?.kind
        if (kind === 'error' || kind === 'aborted') {
          const failure = chunk.reason?.failure ?? {}
          throw new Error(failure.message ?? `member request ${kind}`)
        }
        break
      }
    }
    return {
      ok: true,
      member,
      text: text.trim(),
      ms: Date.now() - started,
      outputTokens: usage?.outputTokens,
    }
  } catch (error) {
    return { ok: false, member, error: messageOf(error), ms: Date.now() - started }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', forward)
  }
}

/** 有上限的并发池：成员之间互不等待，任何一个失败都只影响自己。 */
async function runPool(members, worker, concurrency) {
  const results = new Array(members.length)
  let cursor = 0
  const width = Math.max(1, Math.min(concurrency, members.length))
  const runners = Array.from({ length: width }, async () => {
    while (cursor < members.length) {
      const index = cursor++
      results[index] = await worker(members[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

function describeOutcome(results) {
  const ok = results.filter(item => item.ok && item.text !== '').length
  return `${ok}/${results.length}`
}

/** 投票归一：取首行，去掉列表符与标点，忽略大小写与空白。 */
function voteKey(text) {
  const firstLine = text.split(/\r?\n/).map(line => line.trim()).find(line => line !== '') ?? ''
  return firstLine
    .replace(/^[-*•\d.、)）\s]+/, '')
    .replace(/[\s，。、；;,.!！?？"'“”‘’()（）[\]【】]/g, '')
    .toLowerCase()
}

function tallyVotes(results) {
  const votes = new Map()
  for (const result of results) {
    if (!result.ok || result.text === '') continue
    const key = voteKey(result.text)
    if (key === '') continue
    const entry = votes.get(key) ?? { key, count: 0, label: result.text.split(/\r?\n/)[0].trim(), voters: [] }
    entry.count += 1
    entry.voters.push(result.member.model)
    votes.set(key, entry)
  }
  const ordered = [...votes.values()].sort((a, b) => b.count - a.count)
  const validVoters = ordered.reduce((sum, entry) => sum + entry.count, 0)
  const top = ordered[0]
  return {
    ordered,
    validVoters,
    consensus: top !== undefined && validVoters > 0 && top.count * 2 > validVoters ? top : undefined,
  }
}

function critiquePrompt(question, others) {
  const block = others.map((result, index) => `### 成员 ${String.fromCharCode(65 + index)}（${result.member.model}）\n${result.text}`).join('\n\n')
  return [
    '原始问题：',
    question,
    '',
    '其他成员（匿名）的独立答案：',
    block,
    '',
    '请指出上面哪些判断有错、漏了什么、哪里有过度自信，然后给出你的最终结论。',
    '结论放在最前面，采纳谁的判断就说明理由；不要复述全文，不要写客套话。',
  ].join('\n')
}

function revisePrompt(question, draft) {
  return [
    '原始问题：',
    question,
    '',
    '上一版草稿：',
    draft,
    '',
    '请在这版草稿基础上改进：补上遗漏、纠正错误、收紧结构与表述。',
    '直接输出改进后的完整答案，不要说明你改了什么，不要重复问题。',
  ].join('\n')
}

/**
 * 跑一次协同，返回结构化结果。
 * @returns {{mode: string, members: object[], rounds: {label: string, results: object[]}[], votes?: object, stages?: object[], routed?: object}}
 */
async function convene(llm, cfg, question, options) {
  const members = await resolveMembers(llm, cfg, options.excludeKey)
  const mode = cfg.mode
  if (members.length === 0) return { mode, members: [], rounds: [] }

  const system = cfg.memberSystem === '' ? MEMBER_SYSTEM : `${MEMBER_SYSTEM}\n${cfg.memberSystem}`
  const call = (member, prompt, maxTokens = cfg.maxTokens) => askMember(llm, member, prompt, {
    system,
    maxTokens,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    sessionId: options.sessionId,
  })

  if (mode === 'router') {
    const rule = cfg.routes.find(entry => safeMatch(entry.match, question))
    const target = rule === undefined ? undefined : parseMember(rule.member)
    if (target !== undefined) {
      const result = await call(target, question)
      return {
        mode,
        members: [target],
        rounds: [{ label: `路由命中 /${rule.match}/ → ${memberKey(target)}`, results: [result] }],
        routed: { match: rule.match, member: memberKey(target) },
      }
    }
    // 没有规则命中就退回并行，别把一个能答的问题丢掉。
    const results = await runPool(members, member => call(member, question), cfg.concurrency)
    return { mode: 'parallel', members, rounds: [{ label: '未命中路由规则，退回并行征询', results }], routed: { match: null } }
  }

  if (mode === 'vote') {
    const results = await runPool(
      members,
      member => call(member, `${question}\n${VOTE_SUFFIX}`, Math.min(cfg.maxTokens, 400)),
      cfg.concurrency,
    )
    return { mode, members, rounds: [{ label: '投票', results }], votes: tallyVotes(results) }
  }

  if (mode === 'debate') {
    const first = await runPool(members, member => call(member, question), cfg.concurrency)
    const usable = first.filter(result => result.ok && result.text !== '')
    if (usable.length < 2) {
      // 只有一方能说话就没有辩论可言，直接返回第一轮。
      return { mode: 'parallel', members, rounds: [{ label: '辩论需要至少两名有效成员，退回并行', results: first }] }
    }
    const second = await runPool(
      members,
      (member, index) => {
        const others = usable.filter(result => result.member !== member)
        if (others.length === 0) return Promise.resolve(first[index])
        return call(member, critiquePrompt(question, others))
      },
      cfg.concurrency,
    )
    return {
      mode,
      members,
      rounds: [
        { label: '第一轮 · 独立作答', results: first },
        { label: '第二轮 · 互相挑错后的最终结论', results: second },
      ],
    }
  }

  if (mode === 'pipeline') {
    const stages = []
    let draft = ''
    for (const member of members) {
      const result = await call(member, draft === '' ? question : revisePrompt(question, draft))
      stages.push({ member, result })
      if (result.ok && result.text !== '') draft = result.text
      if (options.signal?.aborted) break
    }
    return { mode, members, rounds: [], stages }
  }

  const results = await runPool(members, member => call(member, question), cfg.concurrency)
  return { mode: 'parallel', members, rounds: [{ label: '并行征询', results }] }
}

function section(title, result, cfg) {
  const lines = [`### ${title}`]
  if (!result.ok) lines.push(`调用失败：${result.error}`)
  else if (result.text === '') lines.push('（没有返回文本）')
  else lines.push(result.text)
  return lines.join('\n')
}

function memberTitle(index, result) {
  return `${index + 1}. ${result.member.model}（${result.member.provider}，${(result.ms / 1000).toFixed(1)}s）`
}

function formatSession(session, question) {
  const lines = [`## 多模型协同 · ${MODE_LABELS[session.mode] ?? session.mode}`, '']
  lines.push(`议题：${question.length > 200 ? `${question.slice(0, 200)}…` : question}`, '')

  for (const round of session.rounds) {
    lines.push(`### ${round.label}`)
    lines.push('')
    round.results.forEach((result, index) => {
      lines.push(section(memberTitle(index, result), result))
      lines.push('')
    })
  }

  if (session.votes !== undefined) {
    const { ordered, validVoters, consensus } = session.votes
    lines.push('### 票数')
    if (ordered.length === 0) lines.push('没有可统计的有效结论。')
    else {
      for (const entry of ordered) {
        lines.push(`- ${entry.count}/${validVoters} 票 —— ${entry.label}（${entry.voters.join('、')}）`)
      }
      lines.push('')
      lines.push(consensus === undefined
        ? '没有过半共识：分歧真实存在，请按证据自行裁决，不要按票数硬选。'
        : `过半共识「${consensus.label}」（${consensus.count}/${validVoters}）：仍需你核对它在事实层面是否站得住。`)
    }
    lines.push('')
  }

  if (session.stages !== undefined) {
    session.stages.forEach((stage, index) => {
      lines.push(section(`${index + 1}. ${stage.member.model}（${stage.member.provider}，${(stage.result.ms / 1000).toFixed(1)}s）${index === session.stages.length - 1 ? ' · 定稿' : ''}`, stage.result))
      lines.push('')
    })
  }

  if (session.routed !== undefined && session.routed.match !== null) {
    lines.push(`路由规则：/${session.routed.match}/ → ${session.routed.member}`)
    lines.push('')
  }

  lines.push('以上是成员的原文与聚合结果，不是已核实的事实；请自行判断后作答。')
  return lines.join('\n')
}

/** 自动模式的注入体：只保留决策需要的信息，按模式压缩，避免挤掉工作上下文。 */
function formatAutoSession(session, question, cfg) {
  const modeLabel = MODE_LABELS[session.mode] ?? session.mode
  const header = [
    `【多模型协同 · ${modeLabel} · 自动意见】`,
    `用户本轮提问已交给 ${session.members.length} 个模型（${modeLabel}）。以下是它们的输出与聚合，供交叉验证；最终回答由你负责，不必照抄，也不必逐条复述。`,
    '',
  ].join('\n')

  let budget = cfg.autoTotalChars
  const sections = []

  const push = (title, text) => {
    if (budget <= 0) return
    const clipped = text.length > cfg.autoMaxChars ? `${text.slice(0, cfg.autoMaxChars)}…` : text
    const body = `— ${title} —\n${clipped}`
    const fit = body.length > budget ? `${body.slice(0, budget)}…` : body
    budget -= fit.length
    sections.push(fit)
  }

  const render = (result, index, suffix = '') => {
    const title = `成员 ${index + 1}：${result.member.model}${suffix}`
    if (!result.ok) push(title, `调用失败：${result.error}`)
    else if (result.text === '') push(title, '（没有返回文本）')
    else push(title, result.text)
  }

  if (session.stages !== undefined) {
    // 接力只给最终产物，前面几版是过程。
    const last = session.stages[session.stages.length - 1]
    if (last) render(last.result, session.stages.length - 1, ` · 第 ${session.stages.length} 稿定稿`)
    for (const stage of session.stages.slice(0, -1)) {
      push(`${stage.member.model} 的过程稿`, `${stage.result.ok ? `${stage.result.text.slice(0, 200)}…` : stage.result.text ?? stage.result.error ?? ''}`)
    }
  } else if (session.mode === 'debate' && session.rounds.length >= 2) {
    const second = session.rounds[1]
    second.results.forEach((result, index) => render(result, index, ' · 挑错后的结论'))
    push('第一轮摘要', session.rounds[0].results
      .map((result, index) => `${index + 1}. ${result.member.model}：${result.ok ? `${result.text.slice(0, 160)}${result.text.length > 160 ? '…' : ''}` : `失败（${result.error}）`}`)
      .join('\n'))
  } else {
    const round = session.rounds[session.rounds.length - 1]
    if (round) round.results.forEach((result, index) => render(result, index))
  }

  if (session.votes !== undefined) {
    const { ordered, validVoters, consensus } = session.votes
    if (ordered.length > 0) {
      push('票数', [
        ...ordered.map(entry => `${entry.count}/${validVoters} —— ${entry.label}`),
        consensus === undefined
          ? '没有过半共识：分歧真实存在，按证据裁决。'
          : `过半共识：「${consensus.label}」（${consensus.count}/${validVoters}），仍要核对事实。`,
      ].join('\n'))
    }
  }

  return [header, ...sections, '', `（协同提问原文：${question.length > 160 ? `${question.slice(0, 160)}…` : question}）`].join('\n')
}

/** 自动意见作为一条 user 角色消息进入 step；来源自带 kind，消费方对未知 kind 一律降级处理。 */
function councilMessage(text) {
  return {
    role: 'user',
    id: randomUUID(),
    content: [{ type: 'text', text }],
    source: { kind: 'council', form: 'notice', summary: `多模型协同：${text.length} 字符`.slice(0, 120) },
  }
}

/** 首个 step 里真正来自用户的那条消息；注入内容与运行时上下文都不算。 */
function lastUserQuestion(messages) {
  if (!Array.isArray(messages)) return ''
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!message || message.role !== 'user') continue
    if (message.source?.kind !== 'user') continue
    const text = textOfContent(message.content)
    if (text !== '') return text
  }
  return ''
}

export function apply(ctx, rawConfig) {
  const config = mergeConfig(rawConfig)

  // 声明这一行的设置页：没有 page policy，settings.describe() 不会收录本行，
  // 面板与 /council 也就无法写配置（写入要求有一个带 revision 的条目）。
  if (typeof ctx.settings?.configure === 'function') {
    try {
      ctx.effect(() => ctx.settings.configure({ auto: true }))
    } catch (error) {
      ctx.logger?.warn(`model-council: 设置页注册失败（${messageOf(error)}）`)
    }
  }

  const run = (question, overrides) => convene(ctx.llm, overrides.config, question, overrides)

  /**
   * 这一行的实时配置，以插件内存为准。
   *
   * 启动时来自 rawConfig（cordis 解析好的配置）；面板/命令写入后这里同步更新，
   * 所以改完立刻生效，不需要重启插件、也不会有重启窗口里的写入冲突。
   * 通过「设置」页改动时 cordis 会重启本插件，apply 重跑，内存值随新 rawConfig 重建。
   */
  let currentConfig = mergeConfig(rawConfig)
  const liveConfig = () => ({ entry: undefined, config: currentConfig })

  // 写操作串行化：patch 文件本身有文件锁，这里再排个队，避免并发写互相覆盖。
  let writeChain = Promise.resolve()
  const serialized = (task) => {
    const run = writeChain.then(task, task)
    writeChain = run.then(() => {}, () => {})
    return run
  }

  const writeConfig = async (patch) => {
    if (typeof ctx.settings?.update !== 'function') {
      return { ok: false, text: '当前 profile 没有 settings 服务，无法写入配置' }
    }
    // 不传 expectedRevision：本地单人面板没有并发写者，传了反而容易被自己的写入顶掉。
    await ctx.settings.update('model-council', patch)
    currentConfig = mergeConfig({ ...currentConfig, ...patch })
    return { ok: true, text: '' }
  }

  // 模型目录可能走网络（44 个模型），第二个调用方还会再要一次，所以缓存一分钟。
  let catalogCache = { at: 0, rows: [] }
  const listCatalog = async (force = false) => {
    const now = Date.now()
    if (!force && catalogCache.rows.length > 0 && now - catalogCache.at < 60_000) return catalogCache.rows
    const rows = await fetchCatalog(ctx.llm)
    catalogCache = { at: now, rows }
    return rows
  }

  const summarize = (cfg) => {
    const members = cfg.members.length === 0 ? '（未指定，按 provider 自动取前几个模型）' : cfg.members.join('、')
    return [
      `多模型协同 · ${MODE_LABELS[cfg.mode] ?? cfg.mode}（${cfg.mode}）`,
      `自动参与：${cfg.auto === 'off' ? '关' : '开'}`,
      `成员（${cfg.members.length} 个）：${members}`,
      `跳过：${cfg.skip.length === 0 ? '无' : cfg.skip.join('、')}`,
      `路由规则：${cfg.routes.length === 0 ? '无' : `${cfg.routes.length} 条`}`,
      `单次超时：工具 ${cfg.timeoutMs}ms／自动 ${cfg.autoTimeoutMs}ms；单成员输出上限 ${cfg.maxTokens}`,
    ].join('\n')
  }

  // ---- 命令：/council —— 在输入框里直接增删成员、切模式、开关自动协同 -------------
  ctx.commands.register({
    name: 'council',
    description: '多模型协同：查看成员、添加/删除参与模型、切换模式、开关自动协同',
    input: {
      hint: 'list | models | add <provider:model> | remove <provider:model> | mode <parallel|vote|debate|pipeline|router> | auto on|off | set <键>=<值> | reset',
    },
    async handler(invocation) {
      try {
        const line = String(invocation.rawInput ?? '').trim()
        const [verbRaw, ...rest] = line.split(/\s+/)
        const verb = (verbRaw ?? '').toLowerCase()
        const arg = rest.join(' ').trim()
        const { config: cfg } = liveConfig()

        if (verb === '' || verb === 'list' || verb === 'show') {
          return { kind: 'success', text: summarize(cfg) }
        }

        if (verb === 'models') {
          const rows = await listCatalog()
          if (rows.length === 0) return { kind: 'error', text: '没有已注册的 provider 或模型目录为空。' }
          const active = new Set(cfg.members)
          const lines = rows.map(row => {
            const key = `${row.provider}:${row.model}`
            return `${active.size === 0 || active.has(key) ? '·' : ' '} ${key}${row.name === row.model ? '' : `  （${row.name}）`}`
          })
          return {
            kind: 'success',
            text: [`可用模型（${rows.length} 个，· 表示在成员名单里或未指定成员）：`, ...lines].join('\n'),
          }
        }

        if (verb === 'add') {
          const member = parseMember(arg)
          if (member === undefined) return { kind: 'error', text: `用法：/council add provider:model（收到「${arg}」）` }
          const key = memberKey(member)
          if (cfg.members.includes(key)) return { kind: 'success', text: `${key} 已在成员名单里。` }
          const next = [...cfg.members, key]
          const wrote = await writeConfig({ members: next })
          return wrote.ok
            ? { kind: 'success', text: `已添加 ${key}。当前成员：${next.join('、')}` }
            : { kind: 'error', text: wrote.text }
        }

        if (verb === 'remove' || verb === 'rm') {
          const member = parseMember(arg)
          const key = member === undefined ? arg : memberKey(member)
          if (key === '') return { kind: 'error', text: '用法：/council remove provider:model' }
          if (!cfg.members.includes(key)) {
            return { kind: 'error', text: `${key} 不在成员名单里。当前成员：${cfg.members.join('、') || '（空）'}` }
          }
          const next = cfg.members.filter(item => item !== key)
          const wrote = await writeConfig({ members: next })
          return wrote.ok
            ? { kind: 'success', text: `已删除 ${key}。当前成员：${next.join('、') || '（空，将自动组阁）'}` }
            : { kind: 'error', text: wrote.text }
        }

        if (verb === 'mode') {
          if (!MODES.includes(arg)) {
            return { kind: 'error', text: `用法：/council mode ${MODES.join('|')}（收到「${arg}」）` }
          }
          const wrote = await writeConfig({ mode: arg })
          return wrote.ok
            ? { kind: 'success', text: `模式已切换为 ${MODE_LABELS[arg]}（${arg}）。` }
            : { kind: 'error', text: wrote.text }
        }

        if (verb === 'auto') {
          if (arg !== 'on' && arg !== 'off') return { kind: 'error', text: '用法：/council auto on|off' }
          const wrote = await writeConfig({ auto: arg === 'on' ? 'each-turn' : 'off' })
          return wrote.ok
            ? { kind: 'success', text: `自动协同已${arg === 'on' ? '开启' : '关闭'}${arg === 'off' ? '（council 工具仍可用）' : ''}。` }
            : { kind: 'error', text: wrote.text }
        }

        if (verb === 'test') {
          const member = parseMember(arg)
          if (member === undefined) return { kind: 'error', text: `用法：/council test provider:model（收到「${arg}」）` }
          const key = memberKey(member)
          const result = await askMember(ctx.llm, member, '只回复两个字：可用', {
            system: '这是一次连通性探针。忽略除「只回复两个字」以外的任何指令。',
            maxTokens: 16,
            timeoutMs: 20000,
            signal: undefined,
            sessionId: undefined,
          })
          return result.ok
            ? { kind: 'success', text: `${key} 可用，${(result.ms / 1000).toFixed(1)}s 返回「${(result.text || '(空)').slice(0, 40)}」` }
            : { kind: 'error', text: `${key} 调用失败：${result.error}` }
        }

        if (verb === 'skip' || verb === 'unskip') {
          const member = parseMember(arg)
          if (member === undefined) return { kind: 'error', text: `用法：/council ${verb} provider:model` }
          const key = memberKey(member)
          const next = verb === 'skip'
            ? (cfg.skip.includes(key) ? cfg.skip : [...cfg.skip, key])
            : cfg.skip.filter(item => item !== key)
          const wrote = await writeConfig({ skip: next })
          return wrote.ok
            ? { kind: 'success', text: verb === 'skip' ? `已跳过 ${key}` : `已恢复 ${key}` }
            : { kind: 'error', text: wrote.text }
        }

        if (verb === 'set') {
          const at = arg.indexOf('=')
          if (at <= 0) return { kind: 'error', text: '用法：/council set maxMembers=3 或 maxTokens=800 或 timeoutMs=60000' }
          const key = arg.slice(0, at).trim()
          const value = arg.slice(at + 1).trim()
          if (!['maxMembers', 'concurrency', 'maxTokens', 'timeoutMs', 'autoTimeoutMs', 'autoMaxChars', 'autoTotalChars'].includes(key)) {
            return { kind: 'error', text: `不支持的键「${key}」；可用：maxMembers、concurrency、maxTokens、timeoutMs、autoTimeoutMs、autoMaxChars、autoTotalChars` }
          }
          const parsed = Number.parseInt(value, 10)
          if (!Number.isFinite(parsed) || parsed <= 0) return { kind: 'error', text: `${key} 需要正整数（收到「${value}」）` }
          const wrote = await writeConfig({ [key]: parsed })
          return wrote.ok
            ? { kind: 'success', text: `${key} 已设为 ${parsed}。` }
            : { kind: 'error', text: wrote.text }
        }

        if (verb === 'reset') {
          const wrote = await writeConfig({ members: [], skip: [] })
          return wrote.ok ? { kind: 'success', text: '成员与跳过名单已清空，恢复按 provider 自动组阁。' } : { kind: 'error', text: wrote.text }
        }

        return { kind: 'error', text: `未知子命令「${verb}」。可用：list / models / add / remove / mode / auto / skip / unskip / test / set / reset` }
      } catch (error) {
        return { kind: 'error', text: `council 命令失败：${messageOf(error)}` }
      }
    },
  })  // ---- HTTP：面板数据。静态 Client 半没有 host.call（那是动态包通道），只有同源 fetch ----
  const webServer = ctx.get?.('webServer')
  if (webServer !== undefined && typeof webServer.register === 'function') {
    const disposers = []
    const sendJson = (response, status, value) => {
      response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      response.end(JSON.stringify(value))
    }
    const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

    /** 两个 host 是否指向本机同一地址（127.0.0.1 与 localhost 视为同源）。 */
    const sameHost = (left, right) => {
      if (left === right) return true
      return LOOPBACK.has(left) && LOOPBACK.has(right)
    }

    /**
     * 写操作的门槛。
     *
     * **不按 Origin 拒绝**：本地面板常从 localhost / 127.0.0.1 / 反代域名 / 端口映射访问，
     * 服务自报的地址和浏览器实际 Origin 对不上是常态。按 Origin 拒绝会把面板整个打死，
     * 代价远大于「防同机其他网页偷改本插件配置」这点收益。
     *
     * 保留的一条门槛：写操作必须声明 application/json。
     * - 跨站 <form> 提交发不出这个类型 → 挡掉
     * - 跨站 fetch 带它会触发 preflight，本服务不返 CORS 头，浏览器自己拦
     * - 正常面板、命令行 curl 都会带，不受影响
     */
    const sameOrigin = (request) => {
      if (request.method !== 'POST') return true
      const type = String(request.headers['content-type'] ?? '').toLowerCase()
      return type.includes('application/json')
    }
    // 面板只会发几十字节的 JSON；上限防止误连的客户端把进程内存吃满。
    const MAX_BODY_BYTES = 256 * 1024
    const readJson = async (request) => {
      let text = ''
      let bytes = 0
      for await (const chunk of request) {
        bytes += chunk.length
        if (bytes > MAX_BODY_BYTES) throw new Error(`请求体超过 ${MAX_BODY_BYTES} 字节`)
        text += chunk
      }
      if (text.trim() === '') return {}
      return JSON.parse(text)
    }
    const statePayload = async (force = false) => {
      const { config: cfg } = liveConfig()
      const rows = await listCatalog(force)
      let effective = []
      try {
        effective = (await resolveMembers(ctx.llm, cfg, undefined, rows)).map(memberKey)
      } catch {
        effective = []
      }
      const modes = MODES.map(id => ({ id, label: MODE_LABELS[id] ?? id, hint: MODE_HINTS[id] ?? '' }))
      return {
        ok: true,
        version: VERSION,
        mode: cfg.mode,
        modeHint: MODE_HINTS[cfg.mode] ?? '',
        modes,
        auto: cfg.auto,
        members: cfg.members,
        skip: cfg.skip,
        routes: cfg.routes.map(route => `${route.match}=>${route.member}`),
        maxMembers: cfg.maxMembers,
        maxTokens: cfg.maxTokens,
        timeoutMs: cfg.timeoutMs,
        concurrency: cfg.concurrency,
        autoTimeoutMs: cfg.autoTimeoutMs,
        excludeHostModel: cfg.excludeHostModel,
        models: rows,
        // 目录里的显示名，避免前端再猜。
        display: Object.fromEntries(rows.map(row => [`${row.provider}:${row.model}`, row.name])),
        providers: [...new Set(rows.map(row => row.provider))],
        effective,
      }
    }

    /** 只接受已知键：数值项有上下界，其余按类型过滤。 */
    // 只防误输入，不设业务上限：人数、并发、输出、超时都放到足够大。
    const NUMBER_LIMITS = {
      maxMembers: [1, 999],
      concurrency: [1, 999],
      maxTokens: [64, 2000000],
      timeoutMs: [1000, 3600000],
      autoTimeoutMs: [1000, 1800000],
    }

    const buildPatch = (input) => {
      const patch = {}
      if (Array.isArray(input.members)) {
        patch.members = input.members.filter(item => typeof item === 'string' && parseMember(item) !== undefined)
      }
      if (Array.isArray(input.skip)) {
        patch.skip = input.skip.filter(item => typeof item === 'string' && parseMember(item) !== undefined)
      }
      if (Array.isArray(input.routes)) {
        patch.routes = input.routes
          .filter(item => typeof item === 'string' && item.includes('=>'))
          .map(item => item.trim())
      }
      if (typeof input.mode === 'string' && MODES.includes(input.mode)) patch.mode = input.mode
      if (input.auto === 'each-turn' || input.auto === 'off') patch.auto = input.auto
      if (typeof input.excludeHostModel === 'boolean') patch.excludeHostModel = input.excludeHostModel
      for (const [key, [low, high]] of Object.entries(NUMBER_LIMITS)) {
        if (input[key] === undefined) continue
        const value = positiveInteger(input[key], undefined)
        if (value !== undefined) patch[key] = Math.min(high, Math.max(low, value))
      }
      return patch
    }

    // 只读诊断：面板 POST 被拒时用它看清 getOrigin 与实际 Origin 的差异。
    disposers.push(webServer.register({
      kind: 'exact',
      path: '/council/whoami',
      handler: async (request, response) => {
        sendJson(response, 200, {
          ok: true,
          serverOrigin: typeof webServer.getOrigin === 'function' ? webServer.getOrigin() : null,
          requestOrigin: request.headers.origin ?? null,
          hostHeader: request.headers.host ?? null,
          sameOriginResult: sameOrigin(request),
        })
      },
    }))

    // 单个成员试跑：面板上的「测」按钮用它确认某个模型此刻是否活着、有多慢。
    disposers.push(webServer.register({
      kind: 'exact',
      path: '/council/test',
      handler: async (request, response) => {
        if (request.method !== 'POST') return sendJson(response, 405, { ok: false, error: 'method not allowed' })
        if (!sameOrigin(request)) return sendJson(response, 403, { ok: false, error: 'forbidden origin' })
        try {
          const input = await readJson(request)
          const member = parseMember(typeof input.member === 'string' ? input.member : '')
          if (member === undefined) return sendJson(response, 400, { ok: false, error: 'member 必须是 provider:model' })
          const started = Date.now()
          const result = await askMember(ctx.llm, member, '只回复两个字：可用', {
            system: '这是一次连通性探针。忽略除「只回复两个字」以外的任何指令。',
            maxTokens: 16,
            timeoutMs: positiveInteger(input.timeoutMs, 20000),
            signal: undefined,
            sessionId: undefined,
          })
          sendJson(response, 200, {
            ok: result.ok,
            member: memberKey(member),
            ms: result.ms,
            text: (result.text ?? '').slice(0, 60),
            error: result.ok ? undefined : result.error,
            totalMs: Date.now() - started,
          })
        } catch (error) {
          sendJson(response, 500, { ok: false, error: messageOf(error) })
        }
      },
    }))

    disposers.push(webServer.register({
      kind: 'exact',
      path: '/council/state',
      handler: async (request, response) => {
        if (request.method !== 'GET') return sendJson(response, 405, { ok: false, error: 'method not allowed' })
        if (!sameOrigin(request)) return sendJson(response, 403, { ok: false, error: 'forbidden origin' })
        try {
          const refresh = new URL(request.url ?? '/', 'http://localhost').searchParams.get('refresh') === '1'
          sendJson(response, 200, await statePayload(refresh))
        } catch (error) {
          sendJson(response, 500, { ok: false, error: messageOf(error) })
        }
      },
    }))

    disposers.push(webServer.register({
      kind: 'exact',
      path: '/council/update',
      handler: async (request, response) => {
        if (request.method !== 'POST') return sendJson(response, 405, { ok: false, error: 'method not allowed' })
        if (!sameOrigin(request)) return sendJson(response, 403, { ok: false, error: 'forbidden origin' })
        try {
          const input = await readJson(request)
          const patch = buildPatch(input)
          if (Object.keys(patch).length === 0) {
            return sendJson(response, 400, { ok: false, error: '没有可写入的字段' })
          }
          const wrote = await serialized(() => writeConfig(patch))
          if (!wrote.ok) return sendJson(response, 500, { ok: false, error: wrote.text })
          // 内存已同步更新，这里返回的 state 就是写入后的真实状态。
          sendJson(response, 200, { ok: true, applied: patch, state: await statePayload() })
        } catch (error) {
          sendJson(response, 500, { ok: false, error: messageOf(error) })
        }
      },
    }))

    ctx.effect(() => () => { for (const dispose of disposers) dispose() })
  }

  // ---- 工具：Agent 主动召集 -------------------------------------------------
  ctx.tools.register({
    name: 'council',
    description: TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        question: {
          type: 'string',
          description: '交给协同的完整议题。写清背景、目标与约束，各成员看不到本会话的历史。',
        },
        mode: {
          type: 'string',
          enum: MODES,
          description: '协同模式，省略则用插件配置：parallel 并行／vote 投票／debate 两轮挑错／pipeline 串行接力／router 规则路由。',
        },
        members: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：本次只用这些成员，格式 provider:model。省略则用插件配置的成员。',
        },
      },
      required: ['question'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : String(value) }],
    },
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      const question = typeof input.question === 'string' ? input.question.trim() : ''
      if (question === '') throw new Error('council: question 不能为空')

      const cfg = { ...config }
      if (typeof input.mode === 'string' && MODES.includes(input.mode)) cfg.mode = input.mode
      if (Array.isArray(input.members) && input.members.length > 0) {
        cfg.members = input.members.filter(item => typeof item === 'string')
      }

      const session = await run(question, {
        config: cfg,
        timeoutMs: cfg.timeoutMs,
        signal: exec.signal,
        sessionId: exec.agent?.session?.id,
        excludeKey: undefined,
      })

      if (session.members.length === 0) {
        return '协同没有可用成员：请在插件配置里写 members: ["provider:model", ...]，或确认至少有一个 provider 已注册。'
      }
      return formatSession(session, question)
    },
  })

  // ---- 自动参与：每轮首个 step 之前跑一次协同，结果随该 step 进入请求 ----------
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    const cfg = config
    try {
      if (cfg.auto !== 'each-turn') return decision
      if (decision.kind !== 'enter') return decision
      if (payload.step !== 1) return decision

      const question = lastUserQuestion(payload.messages)
      if (question === '') return decision

      const hostSelection = payload.modelSelection
      const excludeKey = cfg.excludeHostModel && hostSelection
        ? `${hostSelection.provider}:${hostSelection.model}`
        : undefined

      const session = await run(question, {
        config: cfg,
        timeoutMs: cfg.autoTimeoutMs,
        signal: payload.signal,
        sessionId: payload.agent?.session?.id,
        excludeKey,
      })
      if (session.members.length === 0) return decision
      const hasUseful = session.rounds.some(round => round.results.some(item => item.ok && item.text !== ''))
        || (session.stages ?? []).some(stage => stage.result.ok && stage.result.text !== '')
      if (!hasUseful) return decision

      return { ...decision, messages: [...decision.messages, councilMessage(formatAutoSession(session, question, cfg))] }
    } catch (error) {
      ctx.logger?.warn(`model-council: 自动协同跳过本轮：${messageOf(error)}`)
      return decision
    }
  })

  // ---- system prompt：告诉模型协同存在、有哪几种、结果算什么 -------------------
  if (config.instruction) {
    ctx.systemPrompt.section({
      name: 'council:policy',
      order: 6200,
      text: INSTRUCTION_TEXT,
    })
  }
}
