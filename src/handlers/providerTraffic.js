import { createBadRequestResponse, createSuccessResponse } from '../utils/errors.js';
import { ProviderError } from '../services/providerTraffic/http.js';
import {
  clearProviderCredentials,
  collectProviderTraffic,
  getProviderTrafficStatus,
  saveProviderCredentials
} from '../services/providerTraffic/index.js';

// 以下操作都由 handleAdminAPI 先校验管理员登录。响应里永远不包含已保存的凭据。
const respond = async (env, operation) => {
  try {
    await operation?.();
  } catch (e) {
    if (e instanceof ProviderError) return createBadRequestResponse(`providerErr_${e.code}`);
    // 原始错误可能带有请求内容，只记录类型。
    console.error('[厂商流量] 操作失败:', e?.name || 'Error');
    return createBadRequestResponse('providerErr_internal');
  }
  return createSuccessResponse({ success: true, status: await getProviderTrafficStatus(env) });
};

export const PROVIDER_TRAFFIC_ADMIN_ACTIONS = {
  provider_traffic_status: ({ env }) => respond(env),
  provider_traffic_save: ({ env, data }) => respond(env, () => saveProviderCredentials(env, data)),
  provider_traffic_clear: ({ env, data }) => respond(env, () => clearProviderCredentials(env, data.provider)),
  // 登录可能要好几秒，放到后台执行，前端轮询状态。
  provider_traffic_test: ({ env, ctx }) => respond(env, async () => {
    const run = collectProviderTraffic(env, { manual: true }).catch(e => {
      console.error('[厂商流量] 手动读取失败:', e?.name || 'Error');
    });
    if (ctx?.waitUntil) ctx.waitUntil(run);
    else await run;
  })
};
