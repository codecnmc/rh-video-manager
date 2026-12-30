import { safeStorage } from 'electron'
import { createHash, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

const expected = Buffer.from('28731d2a99ca26eb88e39e11a7de9a8b5c1f876d62513a642880c9a42db56671', 'hex')
// 改密后旧验证标记自动失效，数据库只保留系统加密后的标记。
const marker = createHash('sha256').update('director-access-v1').update(expected).digest('hex')

export class DirectorAccess {
  constructor(private readonly database: DatabaseSync) {
    database.exec('CREATE TABLE IF NOT EXISTS director_access (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), cipher BLOB NOT NULL)')
  }

  unlocked(): boolean {
    const row = this.database.prepare('SELECT cipher FROM director_access WHERE singleton = 1').get()
    if (!(row?.cipher instanceof Uint8Array) || !safeStorage.isEncryptionAvailable()) return false
    try { return safeStorage.decryptString(Buffer.from(row.cipher)) === marker }
    catch { return false }
  }

  unlock(password: string): boolean {
    if (!timingSafeEqual(createHash('sha256').update(password).digest(), expected)) return false
    if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密不可用，无法保存验证状态')
    this.database.prepare('INSERT INTO director_access (singleton, cipher) VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET cipher = excluded.cipher')
      .run(safeStorage.encryptString(marker))
    return true
  }
}
