/**
 * 迁移/模板文件对话框 IPC（#172）——OpenBot 口径：文件选择发生在主进程，
 * 渲染层不命名路径之外的任何东西。两个通道：
 *  - `transfer:saveFile`：showSaveDialog 选导出目标（.json）。
 *  - `transfer:openFile`：showOpenDialog 选迁移/模板文件（.json）。
 * 取消返回 null（不是错误）。
 */
import { ipcMain, dialog, shell } from 'electron'
import { getMainWindow } from '../windows/mainWindow'

const JSON_FILTER = [{ name: 'SpaceCode Transfer', extensions: ['json'] }]

export function registerTransferDialogHandlers(): void {
  ipcMain.handle(
    'transfer:saveFile',
    async (
      _event,
      options: { defaultFileName?: string },
    ): Promise<{ path: string } | null> => {
      const win = getMainWindow()
      if (!win) return null
      const result = await dialog.showSaveDialog(win, {
        title: 'Export',
        filters: JSON_FILTER,
        ...(options?.defaultFileName ? { defaultPath: options.defaultFileName } : {}),
      })
      if (result.canceled || !result.filePath) return null
      return { path: result.filePath }
    },
  )

  ipcMain.handle(
    'transfer:openFile',
    async (): Promise<{ path: string } | null> => {
      const win = getMainWindow()
      if (!win) return null
      const result = await dialog.showOpenDialog(win, {
        title: 'Import',
        filters: JSON_FILTER,
        properties: ['openFile'],
      })
      if (result.canceled || result.filePaths.length === 0) return null
      return { path: result.filePaths[0] }
    },
  )

  ipcMain.handle(
    'transfer:revealFile',
    (_event, path: string): void => {
      shell.showItemInFolder(path)
    },
  )
}
