import type { AppPreferences } from '../../shared/contracts/settings'
import { startAssetMcpSchema, type AssetMcpPreferences, type StartAssetMcp } from '../../shared/contracts/mcp'

export async function startRememberedMcp(preferences: AppPreferences, remembered: AssetMcpPreferences,
  projectExists: (id: string) => Promise<boolean>, start: (input: StartAssetMcp, directory: string) => Promise<unknown>): Promise<boolean> {
  // 新向导显式授权的只读连接不需要导入目录；写权限和历史配置仍要求已配置目录。
  const initializedReadOnly = (preferences.initializationVersion ?? 0) >= 1 || preferences.initializationIntegrationsDone === true
  if (preferences.mcpAutoStart === false || !remembered.importDirectory && (remembered.writeEnabled || !initializedReadOnly)) return false
  const parsed = startAssetMcpSchema.safeParse(remembered)
  if (!parsed.success) throw new Error('已保存的 MCP 授权范围无效')
  if (parsed.data.projectId && !await projectExists(parsed.data.projectId)) throw new Error('MCP 授权项目已不存在')
  await start(parsed.data, remembered.importDirectory)
  return true
}
