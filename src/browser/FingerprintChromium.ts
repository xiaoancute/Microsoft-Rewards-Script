import { spawn, type ChildProcess } from 'node:child_process'
import fsSync from 'node:fs'
import pathSync from 'node:path'
import { createHash } from 'node:crypto'
import fs from 'node:fs'

import type { BrowserContext } from 'patchright'

/**
 * 基于 fingerprint-chromium（源码级补丁的 Chromium）的启动器。
 *
 * 与 JS 注入不同，它的 Canvas / Audio / WebGL / 字体 / ClientRects 都在
 * 浏览器进程内按种子伪造，Worker 与主线程一致 —— 这是实现"每个账号像
 * 一台独立设备"的唯一可靠方式。
 */

export interface FingerprintChromiumOptions {
    executablePath: string
    profileDir: string
    seed: number
    acceptLanguage: string
    timezone?: string
    proxyUrl?: string
    headless: boolean
    platform?: 'windows' | 'macos' | 'linux'
    brand?: 'Chrome' | 'Edge'
    hardwareConcurrency?: number
    extraArgs?: string[]
}

export interface FingerprintChromiumHandle {
    context: BrowserContext
    port: number
    seed: number
    close: () => Promise<void>
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** 在 .browsers/ 下查找解压好的 fingerprint-chromium */
export function findFingerprintChromiumBinary(projectRoot = process.cwd()): string | undefined {
    const base = pathSync.join(projectRoot, '.browsers')
    try {
        const entries = fsSync.readdirSync(base).filter(name => name.toLowerCase().includes('chromium'))
        for (const entry of entries.sort().reverse()) {
            const candidate = pathSync.join(base, entry, 'chrome')
            if (fsSync.existsSync(candidate)) return candidate
        }
    } catch {
        // 目录不存在时忽略
    }
    return undefined
}

export function fingerprintSeedFor(email: string, isMobile: boolean): number {
    const hash = createHash('sha256').update(`${email.toLowerCase()}:${isMobile ? 'mobile' : 'desktop'}`).digest()
    // 取 31 位，避免符号位问题
    return hash.readUInt32BE(0) % 0x7fffffff
}

async function waitForCdp(port: number, timeoutMs: number, isAlive: () => boolean): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        if (!isAlive()) throw new Error('指纹浏览器进程提前退出')
        try {
            const res = await fetch(`http://127.0.0.1:${port}/json/version`)
            if (res.ok) return
        } catch {
            // 端口还没起来
        }
        await sleep(300)
    }
    throw new Error(`指纹浏览器在 ${timeoutMs}ms 内没有开放调试端口`)
}

export async function launchFingerprintChromium(
    options: FingerprintChromiumOptions,
    connect: (endpoint: string) => Promise<{ contexts: () => BrowserContext[]; close: () => Promise<void> }>
): Promise<FingerprintChromiumHandle> {
    if (!fs.existsSync(options.executablePath)) {
        throw new Error(`未找到 fingerprint-chromium：${options.executablePath}`)
    }
    fs.mkdirSync(options.profileDir, { recursive: true })
    // 上次异常退出可能留下单例锁，导致新进程直接 abort
    for (const lock of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
        try {
            fs.rmSync(pathSync.join(options.profileDir, lock), { force: true })
        } catch {
            // 忽略
        }
    }

    const port = 20000 + Math.floor(Math.random() * 20000)
    const args = [
        `--fingerprint=${options.seed}`,
        `--fingerprint-platform=${options.platform ?? 'windows'}`,
        `--fingerprint-brand=${options.brand ?? 'Chrome'}`,
        `--fingerprint-hardware-concurrency=${options.hardwareConcurrency ?? 8}`,
        `--accept-lang=${options.acceptLanguage}`,
        `--user-data-dir=${options.profileDir}`,
        `--remote-debugging-port=${port}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-dev-shm-usage',
        '--mute-audio',
        ...(options.timezone ? [`--timezone=${options.timezone}`] : []),
        ...(options.proxyUrl ? [`--proxy-server=${options.proxyUrl}`] : []),
        ...(options.headless ? ['--headless=new'] : []),
        ...(options.extraArgs ?? []),
        'about:blank'
    ]

    let stderr = ''
    const proc: ChildProcess = spawn(options.executablePath, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    proc.stderr?.on('data', chunk => {
        stderr += chunk.toString()
        if (stderr.length > 4000) stderr = stderr.slice(-4000)
    })
    proc.on('exit', (code, signal) => {
        if (!closed) {
            console.error(
                `[fingerprint-chromium] 浏览器进程异常退出 | code=${code} signal=${signal} | stderr尾部: ${stderr.slice(-300)}`
            )
        }
    })
    let closed = false

    const alive = () => proc.exitCode === null
    try {
        await waitForCdp(port, 20000, alive)
    } catch (error) {
        proc.kill('SIGKILL')
        throw new Error(`${error instanceof Error ? error.message : String(error)} | ${stderr.slice(-300)}`)
    }

    // 脚本被杀时一并结束浏览器进程，避免留下孤儿窗口
    const killOnExit = () => {
        try {
            proc.kill('SIGKILL')
        } catch {
            // 进程已退出
        }
    }
    process.once('exit', killOnExit)
    process.once('SIGTERM', killOnExit)
    process.once('SIGINT', killOnExit)

    const browser = await connect(`http://127.0.0.1:${port}`)
    const context = browser.contexts()[0]
    if (!context) throw new Error('指纹浏览器没有返回默认上下文')

    return {
        context,
        port,
        seed: options.seed,
        close: async () => {
            closed = true
            process.removeListener('exit', killOnExit)
            process.removeListener('SIGTERM', killOnExit)
            process.removeListener('SIGINT', killOnExit)
            await browser.close().catch(() => {})
            if (alive()) proc.kill('SIGKILL')
        }
    }
}
