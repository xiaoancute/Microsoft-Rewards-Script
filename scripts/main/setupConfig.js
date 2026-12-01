import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 交互式安装的"非交互"部分：把 run.sh 收集到的选择写进 config.json /
 * queries/personal.json，避免让用户手工编辑 JSON。
 *
 * 用法：
 *   node scripts/main/setupConfig.js --geo CN --delay 6-12 --topics 数码,摄影,生活
 */

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..', '..')

const PRESETS = {
    数码: ['降噪耳机', '机械键盘', '移动固态硬盘', '显示器', '路由器', '平板电脑', '充电头'],
    摄影: ['微单相机', '定焦镜头', '夜景拍摄', '手机摄影', '后期调色', '三脚架'],
    生活: ['空气炸锅', '咖啡机', '收纳', '装修', '租房', '除湿机'],
    出行: ['自驾路线', '高铁', '登山装备', '旅行摄影', '签证', '民宿'],
    游戏: ['独立游戏', '显卡', '手柄', '游戏本', '联机游戏', '模拟经营'],
    理财: ['定期存款', '指数基金', '记账', '信用卡', '公积金', '保险'],
    汽车: ['新能源车', '保养', '轮胎', '行车记录仪', '充电桩', '二手车'],
    健身: ['跑步', '力量训练', '蛋白粉', '居家健身', '拉伸', '运动手表'],
    影视: ['纪录片', '科幻电影', '剧集推荐', '影评', '动画', '配乐'],
    编程: ['TypeScript', 'Rust', 'Git', 'Linux', '数据库', '算法']
}

function parseArgs(argv) {
    const out = {}
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i]
        if (!key.startsWith('--')) continue
        out[key.slice(2)] = argv[i + 1]
        i++
    }
    return out
}

const args = parseArgs(process.argv.slice(2))
const geo = (args.geo ?? 'CN').toUpperCase()
const langCode = args.lang ?? (geo === 'CN' ? 'zh-CN' : 'en-US')
const timezone = args.timezone ?? (geo === 'CN' ? 'Asia/Shanghai' : '')
const [delayMin = '6min', delayMax = '12min'] = (args.delay ?? '6-12').split('-').map(v => `${v.trim()}min`)
const topics = (args.topics ?? '数码,摄影,生活').split(',').map(t => t.trim()).filter(Boolean)
const engine = args.engine ?? 'fingerprint-chromium'

const configPath = path.join(root, 'config.json')
const examplePath = path.join(root, 'config.example.json')

let config
if (fs.existsSync(configPath)) {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
} else if (fs.existsSync(examplePath)) {
    config = JSON.parse(fs.readFileSync(examplePath, 'utf8'))
} else {
    config = {}
}

config.browserEngine = engine
config.headless = false
config.fingerprint = {
    ...(config.fingerprint ?? {}),
    timezone,
    desktopOs: 'windows',
    blockWebRTC: true,
    browser: 'chrome'
}
config.searchSettings = {
    ...(config.searchSettings ?? {}),
    queryEngines: ['china', 'personal'],
    searchDelay: { min: delayMin, max: delayMax },
    readDelay: { min: '1min', max: '2min' },
    parallelSearching: false
}
config.humanize = {
    enabled: true,
    skipWhenCompletedToday: true,
    quietHours: [],
    searchTargetRatio: { min: 0.7, max: 1.0 },
    readToEarnArticles: { min: 4, max: 9 },
    // 默认不延迟启动：想打散开机时刻再手动改大
    startupJitter: { min: 0, max: 0 }
}
config.debugLogs = config.debugLogs ?? false

fs.writeFileSync(configPath, JSON.stringify(config, null, 4) + '\n')

const selected = topics.filter(t => PRESETS[t])
const useTopics = selected.length ? selected : Object.keys(PRESETS).slice(0, 3)
const personal = {
    count: 40,
    patterns: ['{term} 怎么选', '{term} 推荐', '{term} 使用体验', '{term} 和 {term2} 对比', '{term} 值得买吗'],
    topics: useTopics.map(name => ({ name, weight: 2, terms: PRESETS[name] }))
}
const queriesDir = path.join(root, 'queries')
fs.mkdirSync(queriesDir, { recursive: true })
fs.writeFileSync(path.join(queriesDir, 'personal.json'), JSON.stringify(personal, null, 2) + '\n')

// 让 .env 的区域设置与之一致
const envPath = path.join(root, '.env')
if (fs.existsSync(envPath)) {
    let env = fs.readFileSync(envPath, 'utf8')
    const setKey = (key, value) => {
        const re = new RegExp(`^#?\\s*${key}=.*$`, 'm')
        env = re.test(env) ? env.replace(re, `${key}=${value}`) : env + `\\n${key}=${value}`
    }
    setKey('ACCOUNT_1_GEO_LOCALE', geo)
    setKey('ACCOUNT_1_LANG_CODE', langCode)
    fs.writeFileSync(envPath, env)
}

console.log(`已写入 config.json（引擎=${engine}，区域=${geo}，间隔=${delayMin}-${delayMax}）`)
console.log(`已生成 queries/personal.json（主题：${useTopics.join('、')}）`)
