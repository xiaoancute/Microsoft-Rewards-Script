import path from 'node:path'

import type { Browser as PatchrightBrowser, BrowserContext, Page } from 'patchright'
import { newInjectedContext } from 'fingerprint-injector'
import { BrowserFingerprintWithHeaders, FingerprintGenerator } from 'fingerprint-generator'

import type { MicrosoftRewardsBot } from '../index'
import { loadSession, saveFingerprint, saveStorageState } from '../util/SessionStore'
import { alignUserAgentVersion } from '../util/Fingerprint'
import { fingerprintMatchesLocale } from '../util/Locale'
import { formatBrowserProxyServer } from '../util/Proxy'
import { getProjectRoot } from '../util/ConfigSync'
import {
    findFingerprintChromiumBinary,
    fingerprintSeedFor,
    launchFingerprintChromium
} from './FingerprintChromium'
import { buildFingerprintHardeningScript } from './InjectNoise'
import { URLs } from '../constants/urls'
import {
    findBundledChromium,
    getEffectiveHeadless,
    isTermuxRuntime,
    nativePlatform,
    preparePatchrightPlatform,
    requireTermuxBrowserExecutable
} from '../util/RuntimePlatform'

import type { Account } from '../interface/Account'

/* Test Stuff
https://abrahamjuliot.github.io/creepjs/
https://botcheck.luminati.io/
https://fv.pro/
https://pixelscan.net/
https://www.browserscan.net/
*/

interface BrowserCreationResult {
    context: BrowserContext
    fingerprint: BrowserFingerprintWithHeaders
}

class Browser {
    private readonly bot: MicrosoftRewardsBot
    private readonly fingerprintGenerator = new FingerprintGenerator()
    private readonly httpHeadersByPlatform: { mobile?: Record<string, string>; desktop?: Record<string, string> } = {}
    private static readonly BROWSER_ARGS = [
        '--mute-audio',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-web-authentication-ui',
        '--disable-external-intent-requests',
        '--disable-blink-features=AutomationControlled',
        '--disable-features=WebAuthentication,PasswordManagerOnboarding,PasswordManager,EnablePasswordsAccountStorage,Passkeys,WebAuthenticationProxy,U2F',
        '--disable-save-password-bubble',
        '--disable-dev-shm-usage',
        '--disable-background-networking',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding'
    ] as const

    constructor(bot: MicrosoftRewardsBot) {
        this.bot = bot
    }

    async createBrowser(account: Account): Promise<BrowserCreationResult> {
        preparePatchrightPlatform()
        const headless = getEffectiveHeadless(this.bot.config.headless)
        const channel = this.bot.config.browserChannel ?? 'chromium'
        const executablePath = requireTermuxBrowserExecutable(headless)
        // 真实 Edge 依赖系统安装；linux（docker）/Termux 环境通常没有，回退内置补丁版 Chromium
        const useRealEdge = channel === 'msedge' && !executablePath && process.platform !== 'linux'
        // patchright 的 InitScript 走 Route 注入，实测不生效；要伪装 navigator.platform
        // 等 JS 层指纹必须换 playwright 驱动
        const engine = this.bot.config.browserEngine ?? 'patchright'
        // fingerprint-chromium 不是 npm 包，用 rebrowser-playwright 通过 CDP 连接它
        const enginePackage =
            engine === 'fingerprint-chromium' ? 'rebrowser-playwright' : engine === 'rebrowser' ? 'rebrowser-playwright' : engine
        const engineModule = await import(enginePackage)
        const chromium = (engineModule as unknown as typeof import('patchright')).chromium

        // 源码级补丁浏览器：Canvas / Audio / 字体都在进程内按种子伪造，
        // 不同账号 = 不同"设备"，这是 JS 注入做不到的
        // 只在桌面端使用：fingerprint-chromium 不支持 --fingerprint-platform=android，
        // 移动端需要真实 Android UA 才会计移动积分，因此继续走注入方案
        if (engine === 'fingerprint-chromium' && !this.bot.isMobile) {
            return this.createFingerprintChromiumBrowser(account, chromium, headless)
        }
        // 只有 patchright 自带浏览器；playwright / rebrowser 复用同一份 Chromium
        const engineExecutablePath = engine === 'patchright' ? undefined : findBundledChromium()

        const hasProxy = Boolean(account.proxy.url)
        const ignoreCertificateErrors = hasProxy && this.bot.config.proxy.ignoreCertificateErrors
        // 以下两项可在 config.json 的 fingerprint 段覆盖：时区默认跟随系统，WebRTC 默认屏蔽
        const configuredTimezone = this.bot.config.fingerprint?.timezone?.trim() ?? ''
        const blockWebRTC = this.bot.config.fingerprint?.blockWebRTC ?? true

        let browser: PatchrightBrowser
        try {
            const proxyConfig = account.proxy.url
                ? {
                      server: formatBrowserProxyServer(account.proxy.url, account.proxy.port),
                      ...(account.proxy.username &&
                          account.proxy.password && {
                              username: account.proxy.username,
                              password: account.proxy.password
                          })
                  }
                : undefined

            const runningAsRoot = typeof process.getuid === 'function' && process.getuid() === 0
            const sandboxDisabled = isTermuxRuntime || (process.platform === 'linux' && runningAsRoot)
            const sandboxArgs = sandboxDisabled ? ['--no-sandbox', '--disable-setuid-sandbox'] : []

            const certArgs = ignoreCertificateErrors
                ? ['--ignore-certificate-errors', '--ignore-certificate-errors-spki-list', '--ignore-ssl-errors']
                : []

            if (ignoreCertificateErrors) {
                this.bot.logger.warn(
                    this.bot.isMobile,
                    'BROWSER-SECURITY',
                    'TLS 证书验证已被 proxy.ignoreCertificateErrors 禁用'
                )
            }

            if (channel === 'msedge' && !useRealEdge) {
                this.bot.logger.warn(
                    this.bot.isMobile,
                    'BROWSER',
                    'browserChannel=msedge 在当前平台不可用（未安装系统 Edge），已回退内置补丁版 Chromium'
                )
            } else if (useRealEdge) {
                // Edge 152 + playwright/patchright 1.6x 访问微软账户页面（rewards/登录）会触发浏览器进程崩溃，
                // 上游 issue microsoft/playwright#41438 至 1.63.0 仍未修复；稳定前保持实验性
                this.bot.logger.warn(
                    this.bot.isMobile,
                    'BROWSER',
                    'browserChannel=msedge 为实验性选项：当前 Edge/playwright 版本组合在访问 rewards.bing.com 时可能崩溃（上游 #41438），如遇失败请改回 chromium'
                )
            }

            if (headless !== this.bot.config.headless) {
                this.bot.logger.warn(
                    this.bot.isMobile,
                    'BROWSER',
                    'Termux has no display server; forcing headless browser mode'
                )
            }

            this.bot.logger.info(
                this.bot.isMobile,
                'BROWSER',
                useRealEdge
                    ? `正在启动真实 Edge (channel=msedge) | headless=${headless} | platform=${nativePlatform} | proxy=${hasProxy ? 'yes' : 'no'} | tls=${ignoreCertificateErrors ? 'verification-disabled' : 'verified'}`
                    : `正在启动${executablePath ? `系统 Chromium (${executablePath})` : '内置的补丁版 Chromium'} (Edge UA) | headless=${headless} | platform=${nativePlatform} | proxy=${hasProxy ? 'yes' : 'no'} | tls=${ignoreCertificateErrors ? 'verification-disabled' : 'verified'} | sandbox=${sandboxDisabled ? 'disabled' : 'enabled'}`
            )

            browser = await chromium.launch({
                headless,
                ...(useRealEdge && { channel: 'msedge' as const }),
                ...(executablePath && { executablePath }),
                ...(engineExecutablePath && !executablePath && { executablePath: engineExecutablePath }),
                ...(proxyConfig && { proxy: proxyConfig }),
                args: [
                    ...Browser.BROWSER_ARGS,
                    // Worker 的 navigator.language 取自 --accept-lang（不是 --lang），
                    // 不设的话 Worker 里永远是 en-US，与页面 zh-CN 矛盾
                    `--accept-lang=${this.bot.accountLocale.acceptedLocales.join(',')}`,
                    ...sandboxArgs,
                    ...certArgs,
                    // 浏览器级 WebRTC 策略：两个参数必须同时给，实测只给 force 版本仍会产生候选
                    ...(blockWebRTC
                        ? [
                              '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
                              '--webrtc-ip-handling-policy=disable_non_proxied_udp'
                          ]
                        : [])
                ]
            })
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error)
            this.bot.logger.error(this.bot.isMobile, 'BROWSER', `浏览器启动失败: ${errorMessage}`)
            throw error
        }

        try {
            let session = loadSession(this.bot.config.sessionPath, account.email, this.bot.isMobile)
            // 移动端没有自己的会话时，复用桌面端的登录态（同一账号的 cookie 通用），
            // 否则会重新走 OTP/无密码登录并失败
            if (this.bot.isMobile && !session?.storageState) {
                const desktopSession = loadSession(this.bot.config.sessionPath, account.email, false)
                if (desktopSession?.storageState) {
                    session = { ...(session ?? desktopSession), storageState: desktopSession.storageState }
                    this.bot.logger.info(
                        this.bot.isMobile,
                        'BROWSER',
                        '移动端复用桌面登录态，跳过登录流程'
                    )
                }
            }

            if (session?.storageState) {
                const ageMinutes = Math.max(0, Math.floor((Date.now() - session.updatedAt) / 60000))
                this.bot.logger.info(
                    this.bot.isMobile,
                    'SESSION',
                    `正在恢复已保存的浏览器会话 | Cookie数=${session.storageState.cookies.length} | origins=${session.storageState.origins.length} | 已保存分钟数=${ageMinutes}` +
                        (session.expiredCookiesRemoved ? ` | 已清除过期Cookie=${session.expiredCookiesRemoved}` : '')
                )
            } else {
                this.bot.logger.info(this.bot.isMobile, 'SESSION', '未找到已保存的浏览器会话；可能需要登录')
            }

            const shouldUseFingerprint = this.bot.isMobile
                ? account.saveFingerprint.mobile
                : account.saveFingerprint.desktop

            // 真实 Edge 桌面端：保留浏览器原生指纹一致性（真 UA/WebGL/字体/编解码器），
            // 不做合成指纹注入，仅从真实环境读取 UA 供 HTTP 层使用
            const useNativeFingerprint = useRealEdge && !this.bot.isMobile

            let fingerprint: BrowserFingerprintWithHeaders
            let context: BrowserContext
            let reuseFingerprint: boolean | null | undefined = false

            if (useNativeFingerprint) {
                context = await browser.newContext({
                    permissions: [],
                    ignoreHTTPSErrors: ignoreCertificateErrors,
                    locale: this.bot.accountLocale.locale,
                    viewport: { width: 1920, height: 1080 },
                    // Restore cookies
                    ...(session?.storageState ? { storageState: session.storageState } : {}),
                    // headless 下真 Edge 的 UA 带 HeadlessChrome 标记，用修正后的真实 UA 覆盖
                    ...(headless && { userAgent: await this.resolveNativeUserAgent(browser) })
                })
                fingerprint = await this.captureNativeFingerprint(context)
            } else {
                const savedFingerprint = shouldUseFingerprint ? session?.fingerprint : null
                reuseFingerprint =
                    savedFingerprint && fingerprintMatchesLocale(savedFingerprint, this.bot.accountLocale)

                if (savedFingerprint && !reuseFingerprint) {
                    this.bot.logger.info(
                        this.bot.isMobile,
                        'BROWSER-FINGERPRINT',
                        `已保存的指纹区域与 ${this.bot.accountLocale.locale} 不匹配；正在生成替代指纹`
                    )
                }

                fingerprint =
                    (reuseFingerprint && savedFingerprint) || (await this.generateFingerprint(this.bot.isMobile))
                // UA 里的版本号必须与实际内核一致，否则指纹站会判定"浏览器版本不同"
                fingerprint = alignUserAgentVersion(fingerprint, browser.version())

                const screen = fingerprint.fingerprint.screen

                //@ts-expect-error It doesn't like the browser instance from different packages
                const injected = await newInjectedContext(browser, {
                    fingerprint,
                    newContextOptions: {
                        permissions: [],
                        ignoreHTTPSErrors: ignoreCertificateErrors,
                        // 语言与 UA 都走原生 context 参数：JS 补丁只作用于主框架，
                        // iframe / Worker 会读回真实的 HeadlessChrome / Linux UA
                        locale: this.bot.accountLocale.locale,
                        userAgent: fingerprint.fingerprint.navigator.userAgent,
                        ...(configuredTimezone ? { timezoneId: configuredTimezone } : {}),
                        // Restore cookies
                        ...(session?.storageState ? { storageState: session.storageState } : {}),
                        ...(this.bot.isMobile
                            ? {
                                  isMobile: true,
                                  hasTouch: true,
                                  deviceScaleFactor: screen.devicePixelRatio,
                                  viewport: { width: screen.width, height: screen.height },
                                  screen: { width: screen.width, height: screen.height }
                              }
                            : {})
                    }
                })
                context = injected as unknown as BrowserContext
            }

            // 注入库不写 userAgentData.platformVersion，补上避免 CH 头与 JS 对象不一致
            const uaPlatformVersion = (
                fingerprint.fingerprint.navigator as unknown as { userAgentData?: { platformVersion?: string } }
            ).userAgentData?.platformVersion
            if (uaPlatformVersion) {
                await context.addInitScript(version => {
                    const nav = navigator as unknown as { userAgentData?: object }
                    const data = nav.userAgentData
                    // NavigatorUAData 是原型 getter，每次访问都新建实例，必须改原型
                    const uaDataProto = data ? Object.getPrototypeOf(data) : undefined
                    if (!uaDataProto) return
                    try {
                        Object.defineProperty(uaDataProto, 'platformVersion', {
                            get: () => version,
                            configurable: true,
                            enumerable: true
                        })
                    } catch {
                        // 不可配置时忽略
                    }
                }, uaPlatformVersion)
            }

            // 让后续 API 请求的 UA / Client Hints 与当前浏览器一致
            this.rememberHttpHeaders(this.bot.isMobile, fingerprint)
            this.syncHttpHeaders(this.bot.isMobile)

            // 默认无条件屏蔽 WebRTC：否则即使在代理下，ICE 仍可能暴露本机局域网 IP
            if (blockWebRTC || hasProxy) {
                await context.addInitScript(() => {
                    // @ts-expect-error Chromium-specific runtime globals
                    delete window.RTCPeerConnection
                    // @ts-expect-error Legacy Chromium runtime global
                    delete window.webkitRTCPeerConnection
                    // @ts-expect-error Chromium-specific runtime global
                    delete window.RTCDataChannel
                })
            }

            this.attachDialogAutoDismiss(context)

            context.on('page', p => {
                p.on('crash', () => this.bot.logger.error(this.bot.isMobile, 'BROWSER', `渲染器崩溃 | ${p.url()}`))
            })
            context.on('close', () => this.bot.logger.warn(this.bot.isMobile, 'BROWSER', '浏览器上下文已关闭'))

            context.setDefaultTimeout(this.bot.utils.stringToNumber(this.bot.config?.globalTimeout ?? 30000))

            if (shouldUseFingerprint && !reuseFingerprint && !useNativeFingerprint) {
                saveFingerprint(this.bot.config.sessionPath, account.email, this.bot.isMobile, fingerprint)
            }

            this.bot.logger.info(
                this.bot.isMobile,
                'BROWSER',
                `已创建上下文 | locale=${this.bot.accountLocale.locale} | Accept-Language="${this.bot.accountLocale.acceptLanguage}" | tz=${configuredTimezone || 'system'} | webrtc=${blockWebRTC ? 'blocked' : 'allowed'} | User-Agent: "${fingerprint.fingerprint.navigator.userAgent}"`
            )
            this.bot.logger.debug(this.bot.isMobile, 'BROWSER-FINGERPRINT', JSON.stringify(fingerprint))

            // 指纹一致性加固：Canvas/Audio 噪声（按账号种子）、Worker 平台、字体白名单
            if (!useNativeFingerprint) {
                const nav = fingerprint.fingerprint.navigator as {
                    platform?: string
                    languages?: string[]
                    hardwareConcurrency?: number
                    deviceMemory?: number
                }
                await context.addInitScript({
                    content: buildFingerprintHardeningScript({
                        seed: this.fingerprintSeedFor(account.email, this.bot.isMobile),
                        platform: nav.platform ?? 'Win32',
                        languages: this.bot.accountLocale.acceptedLocales,
                        hardwareConcurrency: nav.hardwareConcurrency ?? 8,
                        deviceMemory: nav.deviceMemory
                    })
                })
                this.bot.logger.info(this.bot.isMobile, 'BROWSER', '已注入指纹一致性加固（Canvas/Audio 噪声、Worker 平台、字体白名单）')
            }

            return { context, fingerprint }
        } catch (error) {
            await browser.close().catch(() => {})
            throw error
        }
    }

    /**
     * 把浏览器指纹里的 UA / Client Hints 头同步到 HTTP 客户端，
     * 否则 impit 会用自带的 Chrome UA，与浏览器的 Edge 身份不一致。
     */
    /**
     * 源码级补丁浏览器：Canvas / Audio / 字体 / ClientRects 在浏览器进程内按种子伪造，
     * 不同账号就是不同"设备"，且 Worker 与主线程一致。
     */
    private async createFingerprintChromiumBrowser(
        account: Account,
        chromium: typeof import('patchright').chromium,
        headless: boolean
    ): Promise<BrowserCreationResult> {
        const executablePath =
            this.bot.config.fingerprintChromium?.executablePath ??
            findFingerprintChromiumBinary(getProjectRoot())
        if (!executablePath) {
            throw new Error(
                '未找到 fingerprint-chromium：请解压到 .browsers/ 下，或配置 fingerprintChromium.executablePath'
            )
        }

        const platform = this.bot.config.fingerprint?.desktopOs
        const brand = this.bot.config.fingerprint?.browser === 'edge' ? 'Edge' : 'Chrome'
        const proxyUrl = account.proxy.url
            ? formatBrowserProxyServer(account.proxy.url, account.proxy.port)
            : undefined
        const seed = fingerprintSeedFor(account.email, this.bot.isMobile)
        const desktopPlatform = platform && platform !== 'auto' ? platform : 'windows'

        const handle = await launchFingerprintChromium(
            {
                executablePath,
                profileDir: path.join(
                    this.bot.config.sessionPath,
                    'profiles',
                    account.email,
                    this.bot.isMobile ? 'mobile' : 'desktop'
                ),
                seed,
                acceptLanguage: this.bot.accountLocale.acceptedLocales.join(','),
                timezone: this.bot.config.fingerprint?.timezone,
                proxyUrl,
                headless,
                platform: desktopPlatform,
                brand,
                hardwareConcurrency: 4 + (seed % 9)
            },
            endpoint => chromium.connectOverCDP(endpoint)
        )

        const context = handle.context

        this.attachDialogAutoDismiss(context)

        const probe = await context.newPage()
        const live = await probe.evaluate(async () => {
            const nav = navigator as unknown as {
                userAgent: string
                platform: string
                languages: string[]
                userAgentData?: {
                    brands?: { brand: string; version: string }[]
                    platform?: string
                    getHighEntropyValues?: (hints: string[]) => Promise<Record<string, unknown>>
                }
            }
            const data = nav.userAgentData
            let high: Record<string, unknown> = {}
            try {
                high = (await data?.getHighEntropyValues?.(['architecture', 'bitness', 'platformVersion', 'model'])) ?? {}
            } catch {
                // 部分版本不支持高熵值
            }
            return {
                userAgent: nav.userAgent,
                platform: nav.platform,
                languages: nav.languages,
                brands: data?.brands?.map(item => `"${item.brand}";v="${item.version}"`).join(', ') ?? '',
                platformName: data?.platform ?? '',
                platformVersion: String(high.platformVersion ?? ''),
                architecture: String(high.architecture ?? ''),
                bitness: String(high.bitness ?? ''),
                model: String(high.model ?? ''),
                screen: {
                    width: screen.width,
                    height: screen.height,
                    colorDepth: screen.colorDepth,
                    devicePixelRatio: devicePixelRatio
                }
            }
        })
        await probe.close()

        const fingerprint = {
            fingerprint: {
                screen: live.screen,
                navigator: {
                    userAgent: live.userAgent,
                    platform: live.platform,
                    languages: live.languages
                }
            },
            headers: {
                'user-agent': live.userAgent,
                'sec-ch-ua': live.brands,
                'sec-ch-ua-mobile': '?0',
                'sec-ch-ua-platform': `"${live.platformName || (desktopPlatform === 'macos' ? 'macOS' : 'Windows')}"`,
                ...(live.platformVersion && { 'sec-ch-ua-platform-version': `"${live.platformVersion}"` }),
                ...(live.architecture && { 'sec-ch-ua-arch': `"${live.architecture}"` }),
                ...(live.bitness && { 'sec-ch-ua-bitness': `"${live.bitness}"` }),
                ...(live.model && { 'sec-ch-ua-model': `"${live.model}"` })
            }
        } as unknown as BrowserFingerprintWithHeaders

        // 桌面端登录态写进 sessions.db，移动端（注入方案）会据此复用 cookie，
        // 不会再去走一遍 OTP 登录
        const state = await context.storageState().catch(() => null)
        if (state) {
            saveStorageState(this.bot.config.sessionPath, account.email, false, state)
        }

        // 关键：把 profile 里的 cookie 同步给 bot 的 HTTP 层。
        // 否则面板主接口的 Cookie 头是空/过期的，微软返回"无 dashboard 数据"，
        // 页面上就是那个 "Something went wrong when opening your profile" 横幅
        this.bot.cookies.desktop = await context.cookies()
        this.bot.logger.info(
            this.bot.isMobile,
            'BROWSER',
            `已同步 profile cookie 到 HTTP 层 | ${this.bot.cookies.desktop.length} 个`
        )

        this.rememberHttpHeaders(this.bot.isMobile, fingerprint)
        this.syncHttpHeaders(this.bot.isMobile)
        this.bot.logger.info(
            this.bot.isMobile,
            'BROWSER',
            `指纹浏览器已启动 | seed=${seed} | platform=${desktopPlatform} | brand=${brand} | tz=${
                this.bot.config.fingerprint?.timezone ?? 'system'
            } | UA=${live.userAgent.slice(-40)}`
        )
        context.on('close', () => {
            void handle.close()
        })

        return { context, fingerprint }
    }

    /**
     * rewards 页面偶尔会弹出 "Profile error occurred" 之类的 JS alert，
     * 没人点掉就会一层层堆在窗口上并阻塞页面操作。这里统一自动确认。
     */
    private attachDialogAutoDismiss(context: BrowserContext): void {
        const bind = (page: Page) => {
            page.on('dialog', dialog => {
                this.bot.logger.debug(
                    this.bot.isMobile,
                    'BROWSER',
                    `自动关闭页面弹窗 | type=${dialog.type()} | message=${dialog.message().slice(0, 80)}`
                )
                void dialog.accept().catch(() => {})
            })
        }
        context.pages().forEach(bind)
        context.on('page', bind)
    }

    private rememberHttpHeaders(isMobile: boolean, fingerprint: BrowserFingerprintWithHeaders): void {
        const headers = fingerprint.headers as unknown as Record<string, string>
        const picked: Record<string, string> = {}
        for (const name of [
            'user-agent',
            'sec-ch-ua',
            'sec-ch-ua-full-version-list',
            'sec-ch-ua-mobile',
            'sec-ch-ua-platform',
            'sec-ch-ua-platform-version',
            'sec-ch-ua-arch',
            'sec-ch-ua-bitness',
            'sec-ch-ua-model'
        ]) {
            const value = headers[name]
            if (value) picked[name] = value
        }
        if (isMobile) this.httpHeadersByPlatform.mobile = picked
        else this.httpHeadersByPlatform.desktop = picked
    }

    public syncHttpHeaders(isMobile: boolean = this.bot.isMobile): void {
        const picked = isMobile ? this.httpHeadersByPlatform.mobile : this.httpHeadersByPlatform.desktop
        if (!picked) return
        this.bot.http?.setDefaultHeaders(picked)
    }

    /** 账号+平台维度的稳定种子：同账号同平台固定，不同账号不同 */
    private fingerprintSeedFor(email: string, isMobile: boolean): number {
        let h = 2166136261
        const s = `${email}:${isMobile ? 'mobile' : 'desktop'}`
        for (let i = 0; i < s.length; i++) {
            h ^= s.charCodeAt(i)
            h = Math.imul(h, 16777619)
        }
        return h >>> 0
    }

    async generateFingerprint(isMobile: boolean): Promise<BrowserFingerprintWithHeaders> {
        const hostOs: 'windows' | 'macos' | 'linux' =
            nativePlatform === 'darwin' ? 'macos' : nativePlatform === 'win32' ? 'windows' : 'linux'
        // fingerprint.desktopOs=auto 时跟随宿主；指定则强制，用于和账号历史设备保持一致
        const configuredOs = this.bot.config.fingerprint?.desktopOs
        const desktopOs = configuredOs && configuredOs !== 'auto' ? configuredOs : hostOs

        const fingerPrintData = this.fingerprintGenerator.getFingerprint({
            devices: isMobile ? ['mobile'] : ['desktop'],
            operatingSystems: isMobile ? ['android'] : [desktopOs],
            browsers: [{ name: this.bot.config.fingerprint?.browser ?? 'edge' }],
            locales: this.bot.accountLocale.acceptedLocales
        })

        // 不再用 UserAgentManager 覆盖 UA：它会按宿主系统+Edge 重新拼 UA，
        // 把 fingerprint.desktopOs/browser 的配置冲掉（Linux 主机上会变成 Linux UA）
        return fingerPrintData
    }

    /**
     * headless 下真实 Edge 的 navigator.userAgent 会被标记为 HeadlessChrome。
     * 读取原始值并替换为真实形态（Chrome/{major}.0.0.0 ... Edg/{major}.0.0.0），
     * 供 newContext 显式覆盖 navigator 与 HTTP 头。
     */
    private async resolveNativeUserAgent(browser: PatchrightBrowser): Promise<string> {
        const tempContext = await browser.newContext()
        const page = await tempContext.newPage()
        try {
            const ua = await page.evaluate(() => navigator.userAgent)
            const fixed = ua.replace('HeadlessChrome/', 'Chrome/')
            if (fixed !== ua) {
                this.bot.logger.info(
                    this.bot.isMobile,
                    'BROWSER',
                    '已修正 headless UA 的 HeadlessChrome 标记；WebGL/Client Hints 为真实值无需修正'
                )
            }
            return fixed
        } finally {
            await tempContext.close()
        }
    }

    /**
     * 从真实浏览器环境读取 UA 与 Client Hints，构造 HTTP 层使用的"真指纹"。
     * 仅在真实 Edge 桌面端（不注入合成指纹）时使用。
     */
    private async captureNativeFingerprint(context: BrowserContext): Promise<BrowserFingerprintWithHeaders> {
        const page = await context.newPage()
        try {
            // userAgentData 仅在安全上下文可用，about:blank 读不到，需在真实页面上读取
            await page.goto(URLs.bing.origin, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
            const native = await page.evaluate(async () => {
                interface UABrandVersion {
                    brand: string
                    version: string
                }
                interface UAData {
                    brands: Iterable<UABrandVersion>
                    mobile: boolean
                    platform: string
                    getHighEntropyValues(hints: string[]): Promise<{
                        fullVersionList?: UABrandVersion[]
                        platformVersion?: string
                        architecture?: string
                        bitness?: string
                        model?: string
                    }>
                }
                const data = (navigator as Navigator & { userAgentData?: UAData }).userAgentData
                const high = data?.getHighEntropyValues
                    ? await data.getHighEntropyValues([
                          'fullVersionList',
                          'platformVersion',
                          'architecture',
                          'bitness',
                          'model'
                      ])
                    : null
                return {
                    userAgent: navigator.userAgent,
                    language: navigator.language,
                    brands: data ? Array.from(data.brands) : null,
                    mobile: data ? data.mobile : false,
                    platform: data ? data.platform : null,
                    high
                }
            })

            const brandsHeader = native.brands?.map(b => `"${b.brand}";v="${b.version}"`).join(', ')
            const fullVersionList = native.high?.fullVersionList
            const fullHeader = fullVersionList?.map(b => `"${b.brand}";v="${b.version}"`).join(', ')

            return {
                fingerprint: {
                    navigator: {
                        userAgent: native.userAgent,
                        language: native.language
                    },
                    screen: { width: 1920, height: 1080, devicePixelRatio: 1 }
                },
                headers: {
                    'user-agent': native.userAgent,
                    'accept-language': this.bot.accountLocale.acceptLanguage,
                    ...(brandsHeader && { 'sec-ch-ua': brandsHeader }),
                    ...(fullHeader && { 'sec-ch-ua-full-version-list': fullHeader }),
                    'sec-ch-ua-mobile': native.mobile ? '?1' : '?0',
                    ...(native.platform && { 'sec-ch-ua-platform': `"${native.platform}"` })
                }
            } as unknown as BrowserFingerprintWithHeaders
        } finally {
            await page.close()
        }
    }
}

export default Browser
