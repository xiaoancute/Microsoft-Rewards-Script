import path from 'node:path'
import readline from 'node:readline/promises'

import { chromium } from 'rebrowser-playwright'

import { loadAccountsFromEnv, loadConfig, getProjectRoot, getDirname } from '../utils.js'
import { fingerprintSeedFor, findFingerprintChromiumBinary, launchFingerprintChromium } from '../../dist/browser/FingerprintChromium.js'

const LOGIN_URL = 'https://rewards.bing.com/'

const projectRoot = getProjectRoot(getDirname(import.meta.url))
const { data: config } = loadConfig(projectRoot)
const accounts = loadAccountsFromEnv(projectRoot)

const emailArg = process.argv.find(arg => arg.startsWith('--email='))?.split('=')[1]
const targets = emailArg ? accounts.filter(a => a.email.toLowerCase() === emailArg.toLowerCase()) : accounts

if (!accounts.length) {
    console.error('[x] .env 里没有账号，先跑 ./run.sh setup')
    process.exit(1)
}
if (!targets.length) {
    console.error(`[x] 没找到账号 ${emailArg}`)
    process.exit(1)
}

const executablePath = config.fingerprintChromium?.executablePath ?? findFingerprintChromiumBinary(projectRoot)
if (!executablePath) {
    console.error('[x] 找不到 fingerprint-chromium，请解压到 .browsers/ 或配置 fingerprintChromium.executablePath')
    process.exit(1)
}

const hasDisplay = Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
if (!hasDisplay) {
    console.error('[x] 当前没有图形界面（DISPLAY 为空），无法手动登录。请在桌面环境里运行')
    process.exit(1)
}

if (!process.stdin.isTTY) {
    console.error('[x] 需要在交互终端里运行（当前不是 TTY）')
    process.exit(1)
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout })

for (const account of targets) {
    const seed = fingerprintSeedFor(account.email, false)
    const handle = await launchFingerprintChromium(
        {
            executablePath,
            profileDir: path.join(config.sessionPath, 'profiles', account.email, 'desktop'),
            seed,
            acceptLanguage: 'zh-CN,zh',
            timezone: config.fingerprint?.timezone,
            headless: false,
            platform: config.fingerprint?.desktopOs && config.fingerprint.desktopOs !== 'auto'
                ? config.fingerprint.desktopOs
                : 'windows',
            brand: config.fingerprint?.browser === 'edge' ? 'Edge' : 'Chrome'
        },
        endpoint => chromium.connectOverCDP(endpoint)
    )

    const pages = handle.context.pages()
    const page = pages[0] ?? (await handle.context.newPage())
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {})

    console.log('')
    console.log(`[*] 已为 ${account.email} 打开登录窗口`)
    console.log('[*] 可以用密码 / 通行密钥 / 扫码 / 二次验证，任意方式登录')
    console.log('[*] 登录成功、能看到 Rewards 面板后，回到终端按回车保存并退出')
    await rl.question('').catch(() => undefined)

    // 把当前 cookies 回写到 playwright 的 storageState，便于没有 profile 的引擎复用
    await handle.context.storageState().catch(() => {})
    await handle.close()
    console.log(`[+] ${account.email} 的登录状态已保存在 profile 中`)
}

await rl.close()
console.log('[+] 全部完成，现在可以 ./run.sh 了')
