#!/usr/bin/env node
// 仅生成配置，安装与加载由机器所有者决定。凭据保存在独立权限受限的环境文件中。
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const home = path.resolve(process.env.ZHILIAO_HOME || path.join(os.homedir(), '.zhiliao-core'))
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
function xml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}
const args = [process.execPath, '--env-file=' + path.join(home, 'service.env'), cli, 'supervise', '--login']
console.log(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.zhiliao.core</string>
  <key>ProgramArguments</key><array>
    ${args.map(s => '<string>' + xml(s) + '</string>').join('\n    ')}
  </array>
  <key>EnvironmentVariables</key><dict><key>ZHILIAO_HOME</key><string>${xml(home)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
</dict></plist>`)
