import { dialog } from 'electron'
import { constants } from 'node:fs'
import { access, lstat, realpath } from 'node:fs/promises'
import { isAbsolute, parse } from 'node:path'

export class StartupCancelled extends Error {}

export async function writableDirectory(directory: string): Promise<string> {
  if (!isAbsolute(directory)) throw new Error('请选择绝对路径')
  const path = await realpath(directory)
  if (path === parse(path).root || !(await lstat(path)).isDirectory()) throw new Error('请选择工作台文件夹')
  await access(path, constants.R_OK | constants.W_OK)
  return path
}

// 主窗口和 IPC 此时尚未创建，使用原生对话框，取消选择后可重新连接磁盘再重试。
export async function recoverDirectory(label: string, original: string, hint: string,
  validate: (path: string) => Promise<string>, save: (path: string) => Promise<void>): Promise<void> {
  let message = label + '无法访问或缺少必要文件'
  while (true) {
    const { response } = await dialog.showMessageBox({
      type: 'warning', title: '羊驼AI影视', message,
      detail: ['原位置：' + original, hint, '如果使用移动硬盘，请接入后重试。'].join('\n\n'),
      buttons: ['重新选择' + label, '重试原位置', '退出应用'], defaultId: 0, cancelId: 2
    })
    if (response === 2) throw new StartupCancelled()
    let candidate = original
    if (response === 0) {
      const selected = await dialog.showOpenDialog({ title: '选择已有的' + label, properties: ['openDirectory'] })
      if (selected.canceled || !selected.filePaths[0]) continue
      candidate = selected.filePaths[0]
    }
    try {
      const path = await validate(candidate)
      if (response === 0) {
        const confirm = await dialog.showMessageBox({ type: 'question', title: '羊驼AI影视',
          message: '使用此' + label + '继续启动？', detail: path + '\n\n仅更新目录指向，保留原文件。已有的待迁移计划将取消。',
          buttons: ['使用此目录', '返回'], cancelId: 1 })
        if (confirm.response !== 0) continue
        await save(path)
      }
      return
    } catch {
      message = '无法使用所选' + label + '，请检查目录内容和读写权限'
    }
  }
}
