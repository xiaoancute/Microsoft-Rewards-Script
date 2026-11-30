import type { Browser as PatchrightBrowser, BrowserContext } from 'patchright'
import { newInjectedContext } from 'fingerprint-injector'
import { BrowserFingerprintWithHeaders, FingerprintGenerator } from 'fingerprint-generator'

import type { MicrosoftRewardsBot } from '../index'
import { loadSession, saveFingerprint } from '../util/SessionStore'
import { fingerprintMatchesLocale } from '../util/Locale'
import { formatBrowserProxyServer } from '../util/Proxy'
import { UserAgentManager } from './UserAgent'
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
    private readonly userAgentManager: UserAgentManager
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
        this.userAgentManager = new UserAgentManager(bot)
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
        const engineModule = await import(engine === 'playwright' ? 'playwright' : 'patchright')
        const chromium = (engineModule as unknown as typeof import('patchright')).chromium
        const engineExecutablePath = engine === 'playwright' ? findBundledChromium() : undefined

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
                    ...sandboxArgs,
                    ...certArgs,
                    // 浏览器级 WebRTC 策略：禁用非代理 UDP，避免暴露本机局域网 IP
                    ...(blockWebRTC ? ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] : [])
                ]
            })
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error)
            this.bot.logger.error(this.bot.isMobile, 'BROWSER', `浏览器启动失败: ${errorMessage}`)
            throw error
        }

        try {
            const session = loadSession(this.bot.config.sessionPath, account.email, this.bot.isMobile)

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
                fingerprint = this.alignUserAgentVersion(fingerprint, browser.version())

                const screen = fingerprint.fingerprint.screen

                //@ts-expect-error It doesn't like the browser instance from different packages
                const injected = await newInjectedContext(browser, {
                    fingerprint,
                    newContextOptions: {
                        permissions: [],
                        ignoreHTTPSErrors: ignoreCertificateErrors,
                        // 语言走原生 context 参数：patchright 下 addInitScript 不生效，JS 补丁形同虚设
                        locale: this.bot.accountLocale.locale,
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

            return { context, fingerprint }
        } catch (error) {
            await browser.close().catch(() => {})
            throw error
        }
    }

    /**
     * 把指纹里的 Chrome/Edge 版本号对齐到真实内核版本。
     * 生成器给的是"最新版本"，而 patchright 内置的 Chromium 往往更旧，
     * 两者不一致会被指纹检测直接标成"改过 UA"。
     */
    private alignUserAgentVersion(
        fingerprint: BrowserFingerprintWithHeaders,
        version: string
    ): BrowserFingerprintWithHeaders {
        if (!version) return fingerprint

        const nav = fingerprint.fingerprint.navigator as unknown as {
            userAgent: string
            appVersion: string
            appCodeName: string
            userAgentData?: { uaFullVersion?: string; fullVersionList?: { brand: string; version: string }[] }
        }
        const original = nav.userAgent
        const patched = original
            .replace(/Chrome\/[\d.]+/, `Chrome/${version}`)
            .replace(/EdgA?\/[\d.]+/, match => `${match.split('/')[0]}/${version}`)
        if (patched === original) return fingerprint

        nav.userAgent = patched
        nav.appVersion = patched.replace(`${nav.appCodeName}/`, '')

        const major = version.split('.')[0] ?? version
        const headers = fingerprint.headers as unknown as Record<string, string>
        headers['user-agent'] = patched
        if (headers['sec-ch-ua']) {
            headers['sec-ch-ua'] = headers['sec-ch-ua'].replace(/v="\d+"/g, `v="${major}"`)
        }
        if (headers['sec-ch-ua-full-version-list']) {
            headers['sec-ch-ua-full-version-list'] = headers['sec-ch-ua-full-version-list'].replace(
                /v="[\d.]+"/g,
                `v="${version}"`
            )
        }
        if (nav.userAgentData) {
            nav.userAgentData.uaFullVersion = version
            nav.userAgentData.fullVersionList = (nav.userAgentData.fullVersionList ?? []).map(item => ({
                brand: item.brand,
                version
            }))
        }
        this.bot.logger.debug(
            this.bot.isMobile,
            'BROWSER-FINGERPRINT',
            `UA 版本已对齐真实内核 | ${major}`
        )
        return fingerprint
    }

    /**
     * 把浏览器指纹里的 UA / Client Hints 头同步到 HTTP 客户端，
     * 否则 impit 会用自带的 Chrome UA，与浏览器的 Edge 身份不一致。
     */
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

    async generateFingerprint(isMobile: boolean): Promise<BrowserFingerprintWithHeaders> {
        const hostOs: 'windows' | 'macos' | 'linux' =
            nativePlatform === 'darwin' ? 'macos' : nativePlatform === 'win32' ? 'windows' : 'linux'
        // fingerprint.desktopOs=auto 时跟随宿主；指定则强制，用于和账号历史设备保持一致
        const configuredOs = this.bot.config.fingerprint?.desktopOs
        const desktopOs = configuredOs && configuredOs !== 'auto' ? configuredOs : hostOs

        const fingerPrintData = this.fingerprintGenerator.getFingerprint({
            devices: isMobile ? ['mobile'] : ['desktop'],
            operatingSystems: isMobile ? ['android'] : [desktopOs],
            browsers: [{ name: 'edge' }],
            locales: this.bot.accountLocale.acceptedLocales
        })

        return this.userAgentManager.updateFingerprintUserAgent(fingerPrintData, isMobile)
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
