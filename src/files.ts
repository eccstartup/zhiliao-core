import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MemoryStore } from './memory.js'

export function save(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = file + '.' + randomUUID()
  try {
    fs.writeFileSync(temp, content, { mode: 0o600, flag: 'wx' })
    fs.renameSync(temp, file)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

export function fileMemory(root: string): MemoryStore {
  return {
    read(name) {
      const file = path.join(root, name)
      if (!fs.existsSync(file)) return []
      return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    },
    write(name, rows) {
      save(path.join(root, name), rows.map(row => JSON.stringify(row) + '\n').join(''))
    }
  }
}
