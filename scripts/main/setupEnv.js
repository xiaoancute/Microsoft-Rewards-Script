import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 从标准输入读取三行（邮箱、密码、代理），写入 .env 的 ACCOUNT_N_* 槽位。
 * 用 stdin 传值避免密码出现在命令行参数里。
 */

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..', '..')
const envPath = path.join(root, '.env')

const input = fs.readFileSync(0, 'utf8').split('\n')
const [email = '', password = '', proxy = '', slotArg = '1'] = input
const slot = String(Number.parseInt(slotArg, 10) || 1)

if (!email.trim()) {
    console.error('邮箱为空，未修改 .env')
    process.exit(1)
}

let env = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : ''
const setKey = (key, value) => {
    const re = new RegExp(`^#?[ \\t]*${key}=.*$`, 'm')
    const line = `${key}=${value}`
    env = re.test(env) ? env.replace(re, line) : env + (env.endsWith('\n') || !env ? '' : '\n') + line + '\n'
}

setKey(`ACCOUNT_${slot}_EMAIL`, email.trim())
if (password) setKey(`ACCOUNT_${slot}_PASSWORD`, password)
if (proxy.trim()) setKey(`ACCOUNT_${slot}_PROXY_URL`, proxy.trim())
if (!/^ACCOUNT_\d+_GEO_LOCALE=/m.test(env)) setKey(`ACCOUNT_${slot}_GEO_LOCALE`, 'CN')
if (!/^ACCOUNT_\d+_LANG_CODE=/m.test(env)) setKey(`ACCOUNT_${slot}_LANG_CODE`, 'zh-CN')

// 覆盖前先备份，避免误写导致账号丢失
if (fs.existsSync(envPath)) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12)
    fs.copyFileSync(envPath, `${envPath}.bak-${stamp}`)
}

fs.writeFileSync(envPath, env)
fs.chmodSync(envPath, 0o600)
console.log(`已写入 ACCOUNT_${slot}: ${email.trim()}`)
