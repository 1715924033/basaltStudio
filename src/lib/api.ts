import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import type {
  ChatFrame,
  Health,
  LocalModelsOut,
  ProbeOut,
  ServiceEvent,
  ServiceStartOut,
  ServiceStopOut,
  Settings,
  StateFrame,
  StatusPayload,
  Totals,
  ModelInfo,
  UpdateCheckOut,
  UpdateResult,
  InstallOut,
  CatalogOut,
  FolderCheck,
  ConvertStarted,
  ModelAddOut,
} from './types';

/** 事件订阅,返回解绑函数。 */
export async function on<T>(name: string, cb: (data: T) => void): Promise<UnlistenFn> {
  return listen<T>(name, (e) => cb(e.payload));
}

export const cmd = {
  settingsGet: () => invoke<Settings>('settings_get'),
  settingsSet: (s: Settings) => invoke<void>('settings_set', { settings: s }),
  probe: () => invoke<ProbeOut>('basalt_probe'),
  status: () => invoke<StatusPayload>('basalt_status'),
  health: () => invoke<Health>('basalt_health'),
  models: () => invoke<ModelInfo[]>('basalt_models'),
  totals: () => invoke<Totals | null>('totals_get'),
  localModels: () => invoke<LocalModelsOut>('local_models'),
  version: () => invoke<string>('app_version'),
  appQuit: () => invoke<void>('app_quit'),
  // 聊天 (M1③)
  chatSend: (id: string, sessionId: string, body: unknown) =>
    invoke<ChatFrame>('chat_send', { id, sessionId, body }),
  chatStop: (id: string, sessionId: string) => invoke<unknown>('chat_stop', { id, sessionId }),
  modelLoad: (model: string) => invoke<unknown>('model_load', { model }),
  // 服务管理 (M1①)
  serviceStart: () => invoke<ServiceStartOut>('service_start'),
  serviceStop: () => invoke<ServiceStopOut>('service_stop'),
  // 引擎升级
  engineUpdateCheck: () => invoke<UpdateCheckOut>('engine_update_check'),
  engineUpdateApply: () => invoke<UpdateResult>('engine_update_apply'),
  // 首装(机器上没 basalt):在不在 + 一键装
  basaltPresent: () => invoke<boolean>('basalt_present'),
  basaltInstall: (root?: string | null) =>
    invoke<InstallOut>('basalt_install', { root: root ?? null }),
  // 模型来源(请求 16):目录 / 校验 / 转换 / 写配置 / 文件夹选择 / 外链
  modelCatalog: () => invoke<CatalogOut>('model_catalog'),
  modelCheckFolder: (path: string) => invoke<FolderCheck>('model_check_folder', { path }),
  modelConvert: (dir: string, outName?: string, alias?: string) =>
    invoke<ConvertStarted>('model_convert', { dir, outName, alias }),
  modelConvertCancel: () => invoke<boolean>('model_convert_cancel'),
  modelAdd: (
    path: string,
    opts?: { alias?: string; vision?: string; maxContext?: number },
  ) =>
    invoke<ModelAddOut>('model_add', {
      path,
      alias: opts?.alias,
      vision: opts?.vision,
      maxContext: opts?.maxContext,
    }),
  pickFolder: () => invoke<string | null>('plugin:dialog|open', { directory: true }),
  openUrl: (url: string) => invoke<void>('plugin:opener|open_url', { url }),
  // 速率悬浮窗
  overlaySet: (visible: boolean) => invoke<void>('overlay_set', { visible }),
};