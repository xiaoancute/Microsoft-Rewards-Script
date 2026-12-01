import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 把 config.sh 里的用户变量映射到 config.json。
 * 用户只改 config.sh，不碰 JSON。
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const configPath = path.join(root, 'config.json')

// 从 process.env 读（run.sh 会 source config.sh 后 export）
const env = process.env
const num = (v, fallback) => {
    const n = Number.parseFloat(v)
    return Number.isFinite(n) ? n : fallback
}
const bool = (v, fallback) => (v === undefined ? fallback : /^(1|true|yes|on)$/i.test(v))

const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))

// 搜索节奏
const delayMin = num(env.SEARCH_DELAY_MIN, NaN)
const delayMax = num(env.SEARCH_DELAY_MAX, NaN)
if (Number.isFinite(delayMin) || Number.isFinite(delayMax)) {
    config.searchSettings = config.searchSettings ?? {}
    config.searchSettings.searchDelay = {
        min: `${Number.isFinite(delayMin) ? delayMin : 6}min`,
        max: `${Number.isFinite(delayMax) ? delayMax : Math.max(delayMin ?? 6, 6)}min`
    }
}

// 完成度
if (env.SEARCH_TARGET_RATIO_MIN !== undefined || env.SEARCH_TARGET_RATIO_MAX !== undefined) {
    const ratioMax = num(env.SEARCH_TARGET_RATIO_MAX, 1)
    const ratioMin = num(env.SEARCH_TARGET_RATIO_MIN, Math.min(0.7, ratioMax))
    config.humanize = config.humanize ?? {}
    config.humanize.searchTargetRatio = {
        min: Math.max(0, Math.min(ratioMin, ratioMax)),
        max: Math.max(0, Math.max(ratioMin, ratioMax))
    }
}

// 读文篇数
if (env.READ_ARTICLES_MIN !== undefined || env.READ_ARTICLES_MAX !== undefined) {
    config.humanize = config.humanize ?? {}
    config.humanize.readToEarnArticles = {
        min: num(env.READ_ARTICLES_MIN, 4),
        max: Math.max(num(env.READ_ARTICLES_MAX, 9), num(env.READ_ARTICLES_MIN, 4))
    }
}

// 启动抖动
if (env.STARTUP_JITTER_MAX !== undefined) {
    const jitterMax = Math.max(0, num(env.STARTUP_JITTER_MAX, 0))
    config.humanize = config.humanize ?? {}
    config.humanize.startupJitter = { min: 0, max: jitterMax }
}

// 当天去重
if (env.SKIP_WHEN_COMPLETED !== undefined) {
    config.humanize = config.humanize ?? {}
    config.humanize.skipWhenCompletedToday = bool(env.SKIP_WHEN_COMPLETED, true)
}

// 无头模式
if (env.HEADLESS !== undefined) config.headless = bool(env.HEADLESS, false)

// 引擎
if (env.BROWSER_ENGINE) config.browserEngine = env.BROWSER_ENGINE

// 搜索来源
if (env.QUERY_ENGINES) {
    const engines = env.QUERY_ENGINES.split(',').map(s => s.trim()).filter(Boolean)
    if (engines.length) config.searchSettings.queryEngines = engines
}

// 并发集群
if (env.CLUSTERS !== undefined) {
    const clusters = Math.max(1, Math.round(num(env.CLUSTERS, 1)))
    config.clusters = clusters
}

fs.writeFileSync(configPath, JSON.stringify(config, null, 4) + '\n')

console.log(
    `[config.sh] 已应用 | 间隔=${config.searchSettings.searchDelay.min}-${config.searchSettings.searchDelay.max} | ` +
    `引擎=${config.browserEngine} | 无头=${config.headless} | 集群=${config.clusters} | ` +
    `完成度=${config.humanize.searchTargetRatio.min}-${config.humanize.searchTargetRatio.max}`
)
