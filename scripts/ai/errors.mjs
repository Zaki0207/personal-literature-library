import { randomUUID } from "node:crypto";

const QUOTA_ERROR_CODES = new Set([
  "credit_balance_exhausted",
  "insufficient_quota",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
]);

const PUBLIC_ERRORS = {
  INVALID_CREDENTIAL: {
    message: "API Key 无效、已失效或没有调用权限。",
    action: "请检查并重新输入 API Key。",
    statusCode: 401,
    retryable: false,
  },
  ACCESS_DENIED: {
    message: "当前账号、项目或所在地区无法访问该服务。",
    action: "请检查服务商账户权限和区域限制。",
    statusCode: 403,
    retryable: false,
  },
  MODEL_UNAVAILABLE: {
    message: "模型不存在、不可用，或当前 API Key 无权访问。",
    action: "请检查模型 ID，或在服务商控制台确认模型权限。",
    statusCode: 400,
    retryable: false,
  },
  INVALID_REQUEST: {
    message: "AI 服务拒绝了请求参数。",
    action: "请检查所选模型与服务支持的请求参数。",
    statusCode: 400,
    retryable: false,
  },
  QUOTA_EXCEEDED: {
    message: "账户余额、额度或消费上限不足。",
    action: "请前往服务商控制台检查余额与消费限制。",
    statusCode: 402,
    retryable: false,
  },
  RATE_LIMITED: {
    message: "服务商暂时限制了请求频率。",
    action: "请稍后再试。",
    statusCode: 429,
    retryable: true,
  },
  PROVIDER_UNAVAILABLE: {
    message: "AI 服务暂时不可用。",
    action: "请稍后重试；如果持续失败，请检查服务商状态。",
    statusCode: 503,
    retryable: true,
  },
  NETWORK_ERROR: {
    message: "无法连接 AI 服务。",
    action: "请检查网络、防火墙或代理设置。",
    statusCode: 503,
    retryable: true,
  },
  REQUEST_TIMEOUT: {
    message: "连接 AI 服务超时。",
    action: "请重试；如果使用高思考强度，可降低一级后再试。",
    statusCode: 504,
    retryable: true,
  },
  INVALID_RESPONSE: {
    message: "AI 服务返回了无法识别的结果。",
    action: "请重试，或更换模型 ID。",
    statusCode: 502,
    retryable: true,
  },
  STREAM_INTERRUPTED: {
    message: "Responses 连接提前中断，尚未收到完整结果。",
    action: "请重试；如果持续出现，请检查网关的流式连接支持。",
    statusCode: 502,
    retryable: true,
  },
  RESPONSE_INCOMPLETE: {
    message: "Responses 未能完成这次生成。",
    action: "请重试，或检查所选模型的输出限制。",
    statusCode: 502,
    retryable: false,
  },
  RESPONSES_UNSUPPORTED: {
    message: "当前服务地址未提供可用的 Responses 接口。",
    action: "请检查服务地址是否正确，以及服务是否支持 Responses API。不会自动切换到 Chat Completions。",
    statusCode: 400,
    retryable: false,
  },
  AI_NOT_CONFIGURED: {
    message: "AI 服务尚未完成配置。",
    action: "请先填写 API Key 和模型 ID，并完成验证。",
    statusCode: 400,
    retryable: false,
  },
  WEB_SEARCH_UNSUPPORTED: {
    message: "当前 AI 服务或模型不支持联网检索。",
    action: "添加论文时可提供项目、DOI 或 arXiv 链接，由应用读取后整理；文献雷达和题目搜索请切换到支持 Responses API Web Search 的服务。",
    statusCode: 400,
    retryable: false,
  },
  AI_TOOL_NOT_EXECUTED: {
    message: "AI 服务返回了尚未执行的工具调用，没有提供最终资料。",
    action: "应用不会执行 AI 答复中的任意工具指令。请提供项目、DOI 或 arXiv 链接，或切换到支持实际联网检索的服务。",
    statusCode: 502,
    retryable: false,
  },
  CREDENTIAL_STORAGE_UNAVAILABLE: {
    message: "无法访问本机 AI 密钥文件。",
    action: "请检查文献库数据目录及密钥文件的访问权限。",
    statusCode: 503,
    retryable: true,
  },
};

export class AiServiceError extends Error {
  constructor(code, { provider, diagnostics, message } = {}) {
    const definition = PUBLIC_ERRORS[code] ?? PUBLIC_ERRORS.PROVIDER_UNAVAILABLE;
    super(message ?? definition.message);
    this.name = "AiServiceError";
    this.code = code;
    this.statusCode = definition.statusCode;
    this.details = {
      ...(provider ? { provider } : {}),
      retryable: definition.retryable,
      action: definition.action,
      diagnosticId: `diag_${randomUUID()}`,
    };
    Object.defineProperty(this, "diagnostics", {
      configurable: false,
      enumerable: false,
      writable: false,
      value: diagnostics ?? {},
    });
  }
}

function providerErrorCode(payload) {
  const code = payload?.error?.code;
  return typeof code === "string" ? code : "";
}

function providerErrorParam(payload) {
  const param = payload?.error?.param;
  return typeof param === "string" ? param : "";
}

export function aiErrorFromHttp({ provider, response, payload }) {
  const status = response.status;
  const upstreamCode = providerErrorCode(payload);
  const param = providerErrorParam(payload);
  const diagnostics = {
    provider,
    httpStatus: status,
    upstreamCode,
    requestId: response.headers.get("x-request-id") ?? undefined,
    retryAfter: response.headers.get("retry-after") ?? undefined,
  };

  if (status === 401) {
    return new AiServiceError("INVALID_CREDENTIAL", {
      provider,
      diagnostics,
    });
  }
  if (status === 403) {
    return new AiServiceError("ACCESS_DENIED", { provider, diagnostics });
  }
  if (status === 404 || upstreamCode === "model_not_found") {
    return new AiServiceError("MODEL_UNAVAILABLE", {
      provider,
      diagnostics,
    });
  }
  if (status === 402 || QUOTA_ERROR_CODES.has(upstreamCode)) {
    return new AiServiceError("QUOTA_EXCEEDED", {
      provider,
      diagnostics,
    });
  }
  if (status === 429) {
    return new AiServiceError("RATE_LIMITED", { provider, diagnostics });
  }
  if (status >= 500) {
    return new AiServiceError("PROVIDER_UNAVAILABLE", {
      provider,
      diagnostics,
    });
  }
  if (param === "model" || status === 422) {
    return new AiServiceError("MODEL_UNAVAILABLE", {
      provider,
      diagnostics,
    });
  }
  return new AiServiceError("INVALID_REQUEST", { provider, diagnostics });
}

export function normalizeAiTransportError(error, provider) {
  if (error instanceof AiServiceError) return error;
  if (error?.name === "AbortError" || error?.name === "TimeoutError") {
    return new AiServiceError("REQUEST_TIMEOUT", {
      provider,
      diagnostics: { name: error?.name },
    });
  }
  return new AiServiceError("NETWORK_ERROR", {
    provider,
    diagnostics: { name: error?.name, code: error?.code },
  });
}

export function credentialStorageAiError(error) {
  if (error instanceof AiServiceError) return error;
  return new AiServiceError("CREDENTIAL_STORAGE_UNAVAILABLE", {
    diagnostics: { name: error?.name, code: error?.code },
  });
}
