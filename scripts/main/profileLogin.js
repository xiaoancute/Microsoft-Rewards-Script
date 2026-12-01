import fs from 'node:fs'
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

    // 判断是否真的登录：live.com 有会话还不够，必须有 rewards 自己的 RPSSecAuth。
    // 没有时主动触发一次 SSO 跳转（登录完 live 后访问 rewards 会自动签发）。
    const hasRewardsAuth = cookies => cookies.some(c => c.name === 'RPSSecAuth' || c.name === '_C_Auth')

    let cookies = await handle.context.cookies('https://rewards.bing.com').catch(() => [])
    if (!hasRewardsAuth(cookies)) {
        console.log('[*] 还没有 rewards 登录 Cookie，触发一次 SSO 跳转…')
        const sso = await handle.context.newPage()
        await sso.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {})
        await new Promise(r => setTimeout(r, 8000))
        await sso.close()
        cookies = await handle.context.cookies('https://rewards.bing.com').catch(() => [])
    }
    const authCookie = cookies.find(cookie => /RPSSecAuth|_C_Auth/i.test(cookie.name))

    const checkPage = await handle.context.newPage()
    await checkPage.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {})
    const pageState = await checkPage
        .evaluate(() => {
            const text = (document.body?.innerText ?? '').slice(0, 800)
            return {
                url: location.href,
                hasSignInCta: /登录|Sign in/i.test(text)
            }
        })
        .catch(() => ({ url: '', hasSignInCta: true }))

    const loggedIn = Boolean(authCookie) || (!pageState.hasSignInCta && !/\/about/.test(pageState.url))
    const marker = path.join(projectRoot, config.sessionPath, 'profiles', account.email, '.logged-in')

    console.log(
        `[*] 检测结果：cookie=${cookies.length} 个${authCookie ? `（命中 ${authCookie.name}）` : '（无登录 Cookie）'} | 页面=${pageState.url || '未知'} | 登录按钮=${pageState.hasSignInCta ? '有' : '无'}`
    )

    let confirmed = loggedIn
    if (!loggedIn) {
        const answer = await rl.question(`[?] 没检测到登录态，仍然把 ${account.email} 标记为已登录吗？(y/N) `).catch(() => 'n')
        confirmed = /^y/i.test(answer.trim())
    }

    if (confirmed) {
        fs.mkdirSync(path.dirname(marker), { recursive: true })
        fs.writeFileSync(marker, new Date().toISOString() + '\n')
        // 导出 cookie，供移动端 profile 复用（移动端不再单独登录）
        const state = await handle.context.storageState().catch(() => null)
        if (state) {
            const statePath = path.join(
                projectRoot,
                config.sessionPath,
                'profiles',
                account.email,
                'storage-state.json'
            )
            fs.mkdirSync(path.dirname(statePath), { recursive: true })
            fs.writeFileSync(statePath, JSON.stringify(state, null, 2))
            console.log(`[+] 已导出 ${state.cookies.length} 个 cookie，移动端会话会复用这份登录态`)
        }
        console.log(`[+] ${account.email} 已标记为登录，状态保存在 profile 中`)
    } else {
        fs.rmSync(marker, { force: true })
        console.log(`[!] ${account.email} 未登录，稍后可用 ./run.sh login 重试`)
    }

    await handle.close()
}

await rl.close()
console.log('[+] 全部完成，现在可以 ./run.sh 了')
