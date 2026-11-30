import type { BrowserFingerprintWithHeaders } from 'fingerprint-generator'

interface UserAgentData {
    uaFullVersion?: string
    brands?: { brand: string; version: string }[]
    fullVersionList?: { brand: string; version: string }[]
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
