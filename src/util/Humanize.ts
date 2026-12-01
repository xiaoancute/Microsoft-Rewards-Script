import fs from 'node:fs'
import path from 'node:path'

import type { MicrosoftRewardsBot } from '../index'
import type { HumanizeConfig, QuietHoursRule } from '../interface/Config'
import { getProjectRoot } from './ConfigSync'

const DAY_KEYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const

const STATE_FILE = path.join(getProjectRoot(), 'logs', 'last-success.txt')

let bot: MicrosoftRewardsBot | null = null

export function configureHumanize(botInstance: MicrosoftRewardsBot): void {
    bot = botInstance
}

function humanizeConfig(): HumanizeConfig | undefined {
    return bot?.config?.humanize
}

function enabled(): boolean {
    return Boolean(humanizeConfig()?.enabled)
}

// ---------- 当天去重（skipWhenCompletedToday） ----------

function todayKey(): string {
    const now = new Date()
    const month = String(now.getMonth() + 1).padStart(2, '0')
    const day = String(now.getDate()).padStart(2, '0')
    return `${now.getFullYear()}-${month}-${day}`
}

export function shouldSkipRunToday(): boolean {
    if (!enabled() || !humanizeConfig()?.skipWhenCompletedToday) return false

    try {
        return fs.readFileSync(STATE_FILE, 'utf8').trim() === todayKey()
    } catch {
        return false
    }
}

export function markRunSucceeded(): void {
    try {
        fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true })
        fs.writeFileSync(STATE_FILE, todayKey())
    } catch {
        // 状态文件写入失败不影响主流程
    }
}

// ---------- 静默时段（quietHours） ----------

function parseHHMM(value: string): number | null {
    const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
    if (!match) return null
    const hours = Number(match[1])
    const minutes = Number(match[2])
    if (hours > 23 || minutes > 59) return null
    return hours * 60 + minutes
}

function ruleAppliesToday(rule: QuietHoursRule, dayKey: string): boolean {
    return (rule.days ?? []).some(day => {
        const normalized = String(day).trim().toLowerCase()
        return normalized !== '' && dayKey.startsWith(normalized)
    })
}

function quietWaitMs(): number {
    const rules = enabled() ? humanizeConfig()?.quietHours : undefined
    if (!rules?.length) return 0

    const now = new Date()
    const dayKey = DAY_KEYS[now.getDay()] ?? ''
    const nowMinutes = now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60

    let best = Number.POSITIVE_INFINITY

    for (const rule of rules) {
        if (!ruleAppliesToday(rule, dayKey)) continue
        const start = parseHHMM(rule.start)
        const end = parseHHMM(rule.end)
        if (start === null || end === null || start === end) continue

        let wait = -1
        if (start < end) {
            if (nowMinutes >= start && nowMinutes < end) wait = end - nowMinutes
        } else if (nowMinutes >= start || nowMinutes < end) {
            wait = nowMinutes >= start ? 1440 - nowMinutes + end : end - nowMinutes
        }

        if (wait > 0) best = Math.min(best, wait)
    }

    return Number.isFinite(best) ? Math.max(Math.round(best * 60_000), 1000) : 0
}

function formatClock(date: Date): string {
    const hours = String(date.getHours()).padStart(2, '0')
    const minutes = String(date.getMinutes()).padStart(2, '0')
    return `${hours}:${minutes}`
}

/**
 * 启动抖动：开机/启动后先随机等待一段时间再开始，
 * 避免每天的任务都集中在同一个时刻。
 */
export async function applyStartupJitter(): Promise<void> {
    if (!enabled()) return
    const range = humanizeConfig()?.startupJitter
    if (!range) return

    const min = Math.max(0, Math.min(range.min, range.max))
    const max = Math.max(range.min, range.max)
    if (max <= 0) return

    const minutes = min + Math.random() * (max - min)
    const ms = Math.round(minutes * 60_000)
    const eta = new Date(Date.now() + ms).toLocaleTimeString('zh-CN', { hour12: false })
    bot?.logger.info(
        'main',
        'HUMANIZE',
        `启动抖动 | 随机等待 ${(ms / 60_000).toFixed(1)} 分钟，预计 ${eta} 开始（想立即开始就把 humanize.startupJitter 设为 0）`
    )
    await new Promise<void>(resolve => setTimeout(resolve, ms))
}

export async function waitForQuietHours(): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
        const waitMs = quietWaitMs()
        if (waitMs <= 0) return

        const resumeAt = new Date(Date.now() + waitMs)
        bot?.logger.info('main', 'HUMANIZE', `当前处于静默时段，挂起到 ${formatClock(resumeAt)}（humanize.quietHours）`)
        await new Promise(resolve => setTimeout(resolve, waitMs))
    }
}

// ---------- 拟人化随机参数 ----------

/**
 * 拟人化延迟：真实人的行为不是均匀分布，而是"多数较短 + 偶发长停顿"。
 * 用对数正态分布生成，并给约 8% 的样本叠加一次长停顿，
 * 避免"整齐的随机"——从固定区间均匀取值在统计上反而更像机器。
 */
export function humanizedDelay(minMs: number, maxMs: number): number {
    const min = Math.max(1, Math.min(minMs, maxMs))
    const max = Math.max(minMs, maxMs)
    if (max <= min) return min

    // 分档模拟真实节奏：多数偏短、少数偏长、约一成是明显停顿
    const range = max - min
    const roll = Math.random()
    let factor: number
    if (roll < 0.55) {
        factor = Math.random() * 0.5
    } else if (roll < 0.9) {
        factor = 0.5 + Math.random() * 0.5
    } else {
        factor = 1 + Math.random() * 1.2
    }
    const delay = min + factor * range
    return Math.round(delay)
}

export function getSearchTargetRatio(): number {
    const range = enabled() ? humanizeConfig()?.searchTargetRatio : undefined
    if (!range) return 1

    const min = Math.min(Math.max(Number(range.min) || 0, 0), 1)
    const max = Math.min(Math.max(Number(range.max) || 0, min), 1)
    return min + Math.random() * (max - min)
}

export function getReadToEarnArticleLimit(defaultLimit: number): number {
    const range = enabled() ? humanizeConfig()?.readToEarnArticles : undefined
    if (!range) return defaultLimit

    const min = Math.max(1, Math.floor(Number(range.min) || defaultLimit))
    const max = Math.max(min, Math.floor(Number(range.max) || defaultLimit))
    return min + Math.floor(Math.random() * (max - min + 1))
}
