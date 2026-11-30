import type { BrowserFingerprintWithHeaders } from 'fingerprint-generator'

interface UserAgentData {
    uaFullVersion?: string
    brands?: { brand: string; version: string }[]
    fullVersionList?: { brand: string; version: string }[]
    platform?: string
    platformVersion?: string
}

/**
 * Windows 的 UA-CH platformVersion 只到 15.0.0（Win11 24H2），
 * 生成器有时会吐出 19.0.0 这种不存在的版本，被指纹站直接当成造假。
 */
const WINDOWS_PLATFORM_VERSIONS = ['10.0.0', '13.0.0', '14.0.0', '15.0.0']

function normalizePlatformVersion(nav: FingerprintNavigator): string | undefined {
    const data = nav.userAgentData
    if (!data || String(data.platform ?? '') !== 'Windows') return undefined

    const current = String(data.platformVersion ?? '')
    if (WINDOWS_PLATFORM_VERSIONS.includes(current)) return current

    const major = Number.parseInt(current, 10)
    if (Number.isFinite(major) && major >= 13 && major <= 15) return current
    // 不合法时回落到最常见的 Windows 10
    data.platformVersion = '10.0.0'
    return data.platformVersion
}

interface FingerprintNavigator {
    userAgent: string
    appVersion: string
    appCodeName: string
    userAgentData?: UserAgentData
}

/**
 * 把指纹里的 Chrome / Edge 版本号对齐到真实内核版本。
 *
 * 生成器给的是"最新版本"，而 patchright 内置的 Chromium 往往更旧；
 * 两者不一致会被指纹检测直接标成"改过 User-Agent"。
 * UA、appVersion、sec-ch-ua* 头、userAgentData 的 brands / fullVersionList
 * 必须一起改，否则客户端提示（CH）与 UA 互相矛盾。
 */
export function alignUserAgentVersion(
    fingerprint: BrowserFingerprintWithHeaders,
    version: string
): BrowserFingerprintWithHeaders {
    if (!version) return fingerprint

    const nav = fingerprint.fingerprint.navigator as unknown as FingerprintNavigator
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
    const platformVersion = normalizePlatformVersion(nav)
    if (platformVersion) {
        headers['sec-ch-ua-platform-version'] = `"${platformVersion}"`
    }

    if (nav.userAgentData) {
        nav.userAgentData.uaFullVersion = version
        nav.userAgentData.brands = (nav.userAgentData.brands ?? []).map(item => ({
            brand: item.brand,
            version: major
        }))
        nav.userAgentData.fullVersionList = (nav.userAgentData.fullVersionList ?? []).map(item => ({
            brand: item.brand,
            version
        }))
    }
    return fingerprint
}
