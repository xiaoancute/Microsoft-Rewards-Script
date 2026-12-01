#!/usr/bin/env bash
# Microsoft Rewards Script - 一键运行
# 用法:
#   ./run.sh                     自检 + 自动装依赖/编译 + 启动
#   ./run.sh setup               配置向导（账号/区域/兴趣/节奏），不用手改文件
#   ./run.sh login               打开浏览器手动登录（支持通行密钥/扫码/二次验证）
#   可调参数写在本目录 config.sh（搜索间隔/完成度/引擎等），改完保存重跑即可
#   ./run.sh check               只做自检，不启动
#   ./run.sh build               强制重新编译
#   ./run.sh clear list          查看已保存的登录 session
#   ./run.sh clear email <邮箱>  清掉某个账号的 session
#   ./run.sh clear all           清掉全部 session

set -uo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

C_INFO=$'\033[36m'; C_OK=$'\033[32m'; C_WARN=$'\033[33m'; C_ERR=$'\033[31m'; C_OFF=$'\033[0m'
info() { printf '%s[*]%s %s\n' "$C_INFO" "$C_OFF" "$*"; }
ok()   { printf '%s[+]%s %s\n' "$C_OK" "$C_OFF" "$*"; }
warn() { printf '%s[!]%s %s\n' "$C_WARN" "$C_OFF" "$*"; }
die()  { printf '%s[x]%s %s\n' "$C_ERR" "$C_OFF" "$*" >&2; exit 1; }

node_major() { "$1" -v 2>/dev/null | sed -e 's/^v//' -e 's/\..*//'; }

find_node() {
    local c
    for c in "$HOME"/.local/node-v24*/bin/node "$HOME"/.nvm/versions/node/v24*/bin/node; do
        [ -x "$c" ] && { printf '%s' "$c"; return 0; }
    done
    if command -v node >/dev/null 2>&1; then
        local sys m
        sys="$(command -v node)"
        m="$(node_major "$sys")"
        if [ -n "$m" ] && [ "$m" -ge 24 ] 2>/dev/null; then
            printf '%s' "$sys"; return 0
        fi
    fi
    return 1
}

needs_build() {
    [ -f dist/index.js ] || return 0
    [ -n "$(find src package.json tsconfig.json -newer dist/index.js -print -quit 2>/dev/null)" ] && return 0
    return 1
}

do_build() {
    info "编译中…"
    if ! npm run build >/dev/null 2>&1; then
        npm run build
        die "编译失败"
    fi
    ok "编译完成"
}

do_setup() {
    NODE_BIN="$(find_node)" || die "配置向导需要 Node >= 24"
    export PATH="$(dirname "$NODE_BIN"):$PATH"
    [ -f .env ] || cp env.example .env

    info "配置向导（回车使用括号里的默认值）"

    local existing
    existing="$(grep -cE '^ACCOUNT_[0-9]+_EMAIL=.+@' .env 2>/dev/null || true)"
    printf '要配置几个账号（每个账号独立指纹与 profile） [%s]: ' "${existing:-1}"
    local count; read -r count
    count="${count:-${existing:-1}}"
    case "$count" in ''|*[!0-9]*) count=1 ;; esac

    printf '区域  1) 中国（默认）  2) 海外  [1]: '
    local geo_choice; read -r geo_choice
    case "${geo_choice:-1}" in
        2) GEO=US; LANG_CODE=en-US ;;
        *) GEO=CN; LANG_CODE=zh-CN ;;
    esac

    printf '登录方式  1) 浏览器登录（推荐，支持通行密钥/扫码/二次验证）  2) 密码  [1]: '
    local login_mode; read -r login_mode
    LOGIN_MODE="${login_mode:-1}"

    local emails=()
    local i email pass proxy cur
    for ((i=1; i<=count; i++)); do
        echo
        info "账号 $i"
        cur="$(grep -m1 "^ACCOUNT_${i}_EMAIL=" .env 2>/dev/null | cut -d= -f2-)"
        printf '  邮箱 [%s]: ' "${cur:-未设置}"
        read -r email
        email="${email:-$cur}"
        while [ -z "$email" ] || [ "$email" = "email@example.com" ]; do
            printf '  邮箱不能为空: '; read -r email
        done

        pass=""
        if [ "$LOGIN_MODE" = "2" ]; then
            printf '  密码（输入不显示；留空表示保持原值）: '
            read -rs pass; echo
        fi

        printf '  代理 URL（可留空，例如 http://127.0.0.1:7890）: '
        read -r proxy

        printf '%s\n%s\n%s\n%d\n' "$email" "$pass" "$proxy" "$i" | node ./scripts/main/setupEnv.js || die "写入 .env 失败"
        emails+=("$email")
    done

    echo
    printf '兴趣主题（逗号分隔；可选：数码 摄影 生活 出行 游戏 理财 汽车 健身 影视 编程）\n[数码,摄影,生活]: '
    local topics; read -r topics
    topics="${topics:-数码,摄影,生活}"

    printf '搜索节奏  1) 稳妥 6-12 分钟（默认）  2) 快 2-4 分钟  3) 慢 10-20 分钟  [1]: '
    local pace; read -r pace
    case "${pace:-1}" in
        2) DELAY=2-4 ;;
        3) DELAY=10-20 ;;
        *) DELAY=6-12 ;;
    esac

    node ./scripts/main/setupConfig.js --geo "$GEO" --lang "$LANG_CODE" --delay "$DELAY" --topics "$topics" \
        || die "写入 config.json 失败"
    ok "配置完成（${count} 个账号）"

    if needs_build; then do_build; fi

    if [ "$LOGIN_MODE" = "1" ]; then
        echo
        info "接下来逐个打开浏览器登录，每个账号登录完成后回车"
        local e
        for e in "${emails[@]}"; do
            node ./scripts/main/profileLogin.js --email="$e" || warn "$e 的登录窗口没能打开，可稍后执行 ./run.sh login"
        done
    fi
}

MODE="${1:-}"
case "$MODE" in
    -h|--help|help)
        sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
        exit 0
        ;;
    setup)
        do_setup
        exit 0
        ;;
    login)
        NODE_BIN="$(find_node)" || die "需要 Node >= 24"
        export PATH="$(dirname "$NODE_BIN"):$PATH"
        [ -f .env ] || die "还没有 .env，先跑 ./run.sh setup"
        shift || true
        exec node ./scripts/main/profileLogin.js "$@"
        ;;
    build)
        NODE_BIN="$(find_node)" && export PATH="$(dirname "$NODE_BIN"):$PATH"
        do_build
        exit 0
        ;;
    clear)
        NODE_BIN="$(find_node)" && export PATH="$(dirname "$NODE_BIN"):$PATH"
        shift
        exec npm run clear-sessions -- "$@"
        ;;
esac

NODE_BIN="$(find_node)" || die "没找到 Node >= 24。
装一个用户级版本（不需要 sudo）:
    mkdir -p ~/.local && curl -sSL https://nodejs.org/dist/v24.22.2/node-v24.22.2-linux-x64.tar.xz | tar -xJ -C ~/.local"

export PATH="$(dirname "$NODE_BIN"):$PATH"
command -v npm >/dev/null 2>&1 || die "PATH 里没有 npm，Node 安装不完整"
ok "Node $(node -v)  ($NODE_BIN)"

[ -f .env ] || { warn ".env 不存在，已从 env.example 复制，请填账号"; cp env.example .env; }
[ -f config.json ] || { warn "config.json 不存在，已从 config.example.json 复制"; cp config.example.json config.json; }

ACC1_EMAIL="$(grep -m1 '^ACCOUNT_1_EMAIL=' .env 2>/dev/null | cut -d= -f2-)"
ACC1_PASS="$(grep -m1 '^ACCOUNT_1_PASSWORD=' .env 2>/dev/null | cut -d= -f2-)"
if [ -z "$MODE" ] && { [ -z "$ACC1_EMAIL" ] || [ "$ACC1_EMAIL" = "email@example.com" ] \
    || { [ -z "$ACC1_PASS" ] && [ ! -f "sessions/profiles/$ACC1_EMAIL/.logged-in" ]; }; }; then
    warn "还没有可用的登录配置，先走一遍配置向导"
    do_setup
    echo
fi

ACCOUNTS="$(awk '
    /^[[:space:]]*#/ { next }
    /^[[:space:]]*ACCOUNT_[0-9]+_/ {
        line = $0
        sub(/^[[:space:]]*/, "", line)
        eq = index(line, "=")
        if (eq == 0) next
        key = substr(line, 1, eq - 1)
        val = substr(line, eq + 1)
        gsub(/^[ \t]+|[ \t]+$/, "", val)
        gsub(/^["\047]|["\047]$/, "", val)
        n = split(key, p, "_")
        slot = p[2]
        field = p[3]
        for (i = 4; i <= n; i++) field = field "_" p[i]
        if (field == "EMAIL") mail[slot] = val
        if (field == "PASSWORD") pass[slot] = val
        if (field == "PROXY_URL") proxy[slot] = val
        if (field == "TOTP_SECRET") totp[slot] = val
        slots[slot] = 1
    }
    END {
        for (s in slots) {
            if (mail[s] == "" || mail[s] == "email@example.com") continue
            printf "%s|%s|%s|%s|%s\n", s, mail[s],
                (pass[s] == "" || pass[s] == "your_password") ? "0" : "1",
                (totp[s] != "") ? "1" : "0",
                (proxy[s] != "") ? proxy[s] : "-"
        }
    }
' .env | sort -n)"

if [ -z "$ACCOUNTS" ]; then
    die "没有找到可用账号。编辑 .env，把这两行改成真实信息后重跑:
    ACCOUNT_1_EMAIL=你的邮箱
    ACCOUNT_1_PASSWORD=你的密码"
fi

ok "找到以下账号:"
MISSING_PASS=""
while IFS='|' read -r slot mail haspass hastotp proxy; do
    [ -n "$slot" ] || continue
    line="    槽位 $slot: $mail"
    if [ "$haspass" != "1" ] && [ ! -f "sessions/profiles/$mail/.logged-in" ]; then
        line="$line  (缺密码/未登录)"
        MISSING_PASS=1
    fi
    [ "$hastotp" = "1" ] && line="$line  [2FA]"
    [ "$proxy" != "-" ] && line="$line  [代理]"
    printf '%s\n' "$line"
done <<< "$ACCOUNTS"
[ -z "$MISSING_PASS" ] || die "有账号还没有可用登录态：
  浏览器登录: ./run.sh login
  或用密码:   ./run.sh setup 里选 2)"

if [ "$MODE" = "check" ]; then
    ok "自检通过，跑 ./run.sh 就能启动"
    exit 0
fi

# 用户可调配置：改 config.sh 即可，不用碰 JSON
if [ -f config.sh ]; then
    set -a
    . ./config.sh
    set +a
    node ./scripts/main/applyShellConfig.js || warn "应用 config.sh 失败，沿用 config.json 原值"
fi

if [ ! -d node_modules ]; then
    info "首次运行，安装依赖…"
    npm install || die "npm install 失败，看上面的报错"
    ok "依赖装好了"
fi

if [ ! -d "$HOME/.cache/ms-playwright" ]; then
    info "下载浏览器（约 290MB，只下一次）…"
    node ./scripts/main/installBrowser.js || die "浏览器下载失败"
fi

if needs_build; then do_build; else ok "代码没变动，跳过编译"; fi

echo
info "启动脚本（Ctrl+C 停止）"
echo
exec node ./dist/index.js
