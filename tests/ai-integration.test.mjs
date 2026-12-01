import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  FileCredentialStore,
  MemoryCredentialStore,
} from "../scripts/ai/credential-store.mjs";
import { createAiService } from "../scripts/ai/ai-service.mjs";
import { OpenAiProvider } from "../scripts/ai/providers.mjs";
import { createLibraryApi } from "../scripts/library-api.mjs";

const phaseTestRequest = {
  apiKey: "mock-phase-test-key",
  model: "mock-research-model",
  input: "https://jna-358.github.io/gaussians_on_fire/",
  baseUrl: "https://mock-gateway.example/v1",
  webSearch: true,
};

function phaseMessage(id, phase, ...parts) {
  return {
    id, type: "message", role: "assistant", status: "completed",
    ...(phase !== undefined ? { phase } : {}),
    content: parts.map((text) => ({ type: "output_text", text })),
  };
}

function completedPhaseResponse(output) {
  return { status: "completed", model: phaseTestRequest.model, output };
}

function mockResponsesTransport(payload, streamed) {
  return streamed
    ? new Response("data: " + JSON.stringify({ type: "response.completed", response: payload }) + "\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    })
    : new Response(JSON.stringify(payload), { headers: { "Content-Type": "application/json" } });
}

test("Responses 优先最后一个明确最终答复，不拼接检索说明和先前占位结果", async () => {
  const finalText = JSON.stringify({ status: "ready", paper: { title: "Mock project paper" }, sources: [] });
  const output = [
    phaseMessage("old-final", "final_answer", '{"status":"ready"}'),
    phaseMessage("commentary", "commentary", "检索计划：{项目主页，论文链接"),
    phaseMessage("final", "final_answer", finalText.slice(0, 20), finalText.slice(20)),
    phaseMessage("trailing-commentary", "commentary", "补查完成。"),
  ];
  for (const streamed of [false, true]) {
    let calls = 0;
    const provider = new OpenAiProvider({ fetchImpl: async () => {
      calls += 1;
      return mockResponsesTransport(completedPhaseResponse(output), streamed);
    } });
    assert.equal((await provider.generateText(phaseTestRequest)).text, finalText);
    assert.equal(calls, 1);
  }
});

test("旧 Responses 网关无 phase 时保留消息边界，并排除明确 commentary", async () => {
  const output = [
    phaseMessage("commentary", "commentary", "前导检索说明：{未闭合"),
    phaseMessage("first", undefined, "第一条", "消息"),
    { type: "reasoning", content: [{ type: "output_text", text: "不能当最终正文" }] },
    phaseMessage("second", undefined, "第二条消息"),
  ];
  for (const streamed of [false, true]) {
    const provider = new OpenAiProvider({ fetchImpl: async () => mockResponsesTransport(completedPhaseResponse(output), streamed) });
    assert.equal((await provider.generateText(phaseTestRequest)).text, "第一条消息\n第二条消息");
  }
});

test("只有 commentary 或空 final_answer 时不回退为检索说明或旧消息", async () => {
  const commentary = phaseMessage("commentary", "commentary", '{"status":"ready","paper":{"title":"不能保存的检索说明"}}');
  for (const output of [
    [commentary],
    [commentary, phaseMessage("empty-final", "final_answer", "")],
    [phaseMessage("legacy", undefined, "旧正文"), commentary, phaseMessage("empty-final", "final_answer")],
    [phaseMessage("prior-final", "final_answer", "旧最终正文"), phaseMessage("empty-final", "final_answer", "")],
  ]) {
    for (const streamed of [false, true]) {
      const provider = new OpenAiProvider({ fetchImpl: async () => mockResponsesTransport(completedPhaseResponse(output), streamed) });
      assert.equal((await provider.generateText(phaseTestRequest)).text, "");
    }
  }
});

test("SSE 完成事件省略 output 时，从已完成条目恢复最终答复并遵守 phase", async () => {
  const finalText = '{"status":"ready","paper":{"title":"Mock completed item paper"}}';
  const items = [
    phaseMessage("commentary", "commentary", "检索过程：{未闭合"),
    phaseMessage("final", "final_answer", finalText),
  ];
  for (const output of [undefined, []]) {
    const terminalResponse = { status: "completed", model: phaseTestRequest.model, ...(output ? { output } : {}) };
    const events = [
      ...items.map((item) => ({ type: "response.output_item.done", item })),
      { type: "response.completed", response: terminalResponse },
    ];
    const provider = new OpenAiProvider({ fetchImpl: async () => new Response(
      events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""),
      { headers: { "Content-Type": "text/event-stream" } },
    ) });
    assert.equal((await provider.generateText(phaseTestRequest)).text, finalText);
  }
});

async function makeAiFixture(t, name, { aiFetch, credentialStore } = {}) {
  const directory = await mkdtemp(join(tmpdir(), `library-ai-${name}-`));
  const dbPath = join(directory, "database", "library.sqlite3");
  const backupDir = join(directory, "backups");
  const seedPath = join(directory, "seed.json");
  await writeFile(
    seedPath,
    JSON.stringify({ categoryRecords: [], papers: [] }),
    "utf8",
  );
  const resolvedCredentialStore =
    credentialStore ?? new MemoryCredentialStore();
  const api = await createLibraryApi({
    port: 0,
    dbPath,
    backupDir,
    seedPath,
    credentialStore: resolvedCredentialStore,
    ...(aiFetch ? { aiFetch } : {}),
  });
  const address = await api.listen();
  t.after(async () => {
    await api.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    api,
    baseUrl: address.url,
    credentialStore: resolvedCredentialStore,
    dbPath,
  };
}

async function jsonRequest(baseUrl, pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  return { response, body: await response.json() };
}

function responsesSuccess(model) {
  return new Response(
    JSON.stringify({
      status: "completed",
      model,
      output: [
        {
          type: "message",
          content: [{ type: "output_text", text: "OK" }],
        },
      ],
      usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function chatSuccess(model) {
  return new Response(
    JSON.stringify({
      model,
      choices: [{ message: { role: "assistant", content: "OK" } }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

test("研究能力沿用当前与指定模型解析，官方 DeepSeek 支持预读与题目搜索", async (t) => {
  const calls = [];
  const fixture = await makeAiFixture(t, "research-capabilities", {
    aiFetch: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url: String(url), body });
      return responsesSuccess(body.model);
    },
  });
  await assert.rejects(fixture.api.aiService.getResearchCapabilities(), { code: "AI_NOT_CONFIGURED" });
  const official = await fixture.api.aiService.verifyAndSave(null, {
    baseUrl: "https://api.deepseek.com", model: "deepseek-v4-flash", apiKey: "mock-official-key",
  });
  const officialModelId = official.verification.modelId;
  const gateway = await fixture.api.aiService.verifyAndSave(null, {
    baseUrl: "https://deepseek-compatible.example/v1", model: "deepseek-v4-flash", apiKey: "mock-gateway-key",
    makeActive: true,
  });
  const gatewayModelId = gateway.verification.modelId;
  const callCount = calls.length;
  assert.deepEqual(await fixture.api.aiService.getResearchCapabilities(), { mode: "hosted_search", modelId: gatewayModelId });
  assert.deepEqual(await fixture.api.aiService.getResearchCapabilities({ modelId: officialModelId }), { mode: "linked_pages", modelId: officialModelId, titleSearch: true });
  await fixture.api.aiService.setActiveModel(officialModelId);
  assert.deepEqual(await fixture.api.aiService.getResearchCapabilities(), { mode: "linked_pages", modelId: officialModelId, titleSearch: true });
  assert.deepEqual(await fixture.api.aiService.getResearchCapabilities({ modelId: gatewayModelId }), { mode: "hosted_search", modelId: gatewayModelId });
  await assert.rejects(fixture.api.aiService.getResearchCapabilities({ modelId: "missing-model" }), { code: "AI_NOT_CONFIGURED" });
  await assert.rejects(fixture.api.aiService.getResearchCapabilities({ modelId: "invalid id" }), { code: "VALIDATION_ERROR" });
  assert.equal(calls.length, callCount, "能力判断不产生验证或生成 HTTP 请求");
  await assert.rejects(fixture.api.aiService.generateText({ input: "搜索论文", webSearch: true }), { code: "WEB_SEARCH_UNSUPPORTED" });
  assert.equal(calls.length, callCount);

  const instructions = "Use only supplied sources and return complete JSON.";
  const responseFormat = { type: "json_schema", name: "paper_intake", strict: true, schema: { type: "object" } };
  await fixture.api.aiService.generateText({ input: "Project page source text", modelId: officialModelId, instructions, responseFormat });
  assert.equal(calls.at(-1).url, "https://api.deepseek.com/responses");
  assert.equal(calls.at(-1).body.instructions, instructions);
  assert.deepEqual(calls.at(-1).body.text, { format: responseFormat });
  assert.equal("tools" in calls.at(-1).body, false);
  await fixture.api.aiService.generateText({ input: "Search through the gateway", modelId: gatewayModelId, webSearch: true });
  assert.equal(calls.at(-1).url, "https://deepseek-compatible.example/v1/responses");
  assert.deepEqual(calls.at(-1).body.tools, [{ type: "web_search" }]);
  assert.equal((await fixture.api.aiService.getSettings()).activeModelId, officialModelId, "指定模型请求不改变活动模型");
});

test("服务连接共享 API Key，并可添加和切换多个模型", async (t) => {
  const calls = [];
  const aiFetch = async (url, init) => {
    const requestUrl = String(url);
    const body = JSON.parse(init.body);
    calls.push({ url: requestUrl, init, body });
    return requestUrl.endsWith("/chat/completions")
      ? chatSuccess(body.model)
      : responsesSuccess(`${body.model}-resolved`);
  };
  const fixture = await makeAiFixture(t, "connections-and-models", {
    aiFetch,
  });

  const initial = await jsonRequest(fixture.baseUrl, "/api/ai/settings");
  assert.equal(initial.response.status, 200);
  assert.deepEqual(initial.body, { connections: [], activeModelId: null });

  const relaySecret = "sk-test-relay-never-store";
  const relayBaseUrl = "https://gateway.example/v1";
  const relay = await jsonRequest(fixture.baseUrl, "/api/ai/connections", {
    method: "POST",
    body: JSON.stringify({
      name: "研究网关",
      baseUrl: relayBaseUrl,
      model: "gpt-custom",
      apiKey: relaySecret,
    }),
  });
  assert.equal(relay.response.status, 200);
  assert.equal(relay.body.settings.connections.length, 1);
  const relayConnection = relay.body.settings.connections[0];
  const firstRelayModel = relayConnection.models[0];
  assert.equal(relayConnection.name, "研究网关");
  assert.equal(relayConnection.baseUrl, relayBaseUrl);
  assert.equal(relayConnection.configured, true);
  assert.equal(relay.body.settings.activeModelId, firstRelayModel.id);
  assert.equal(JSON.stringify(relay.body).includes(relaySecret), false);
  assert.equal(
    await fixture.credentialStore.get(relayConnection.id),
    relaySecret,
  );
  assert.equal(calls[0].url, `${relayBaseUrl}/responses`);
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${relaySecret}`);

  const secondModel = await jsonRequest(
    fixture.baseUrl,
    `/api/ai/connections/${relayConnection.id}/models/verify`,
    {
      method: "POST",
      body: JSON.stringify({
        name: "研究网关",
        baseUrl: relayBaseUrl,
        model: "gpt-second",
      }),
    },
  );
  assert.equal(secondModel.response.status, 200);
  assert.equal(secondModel.body.settings.connections[0].models.length, 2);
  assert.equal(secondModel.body.settings.activeModelId, firstRelayModel.id);
  assert.equal(fixture.credentialStore.values.size, 1);
  const secondRelayModel = secondModel.body.settings.connections[0].models.find(
    (model) => model.model === "gpt-second",
  );
  assert.ok(secondRelayModel);

  const callsBeforeDuplicate = calls.length;
  const duplicateModel = await jsonRequest(
    fixture.baseUrl,
    `/api/ai/connections/${relayConnection.id}/models/verify`,
    {
      method: "POST",
      body: JSON.stringify({
        name: "研究网关",
        baseUrl: relayBaseUrl,
        model: "gpt-second",
      }),
    },
  );
  assert.equal(duplicateModel.response.status, 409);
  assert.equal(duplicateModel.body.error.code, "CONFLICT");
  assert.equal(duplicateModel.body.error.details.field, "model");
  assert.equal(calls.length, callsBeforeDuplicate);

  const reverifiedModel = await jsonRequest(
    fixture.baseUrl,
    `/api/ai/connections/${relayConnection.id}/models/verify`,
    {
      method: "POST",
      body: JSON.stringify({
        name: "研究网关",
        baseUrl: relayBaseUrl,
        model: "gpt-second",
        reverify: true,
      }),
    },
  );
  assert.equal(reverifiedModel.response.status, 200);
  assert.equal(reverifiedModel.body.settings.connections[0].models.length, 2);
  assert.equal(calls.length, callsBeforeDuplicate + 1);

  const deepSeekSecret = "ds-test-never-store";
  const deepSeek = await jsonRequest(fixture.baseUrl, "/api/ai/connections", {
    method: "POST",
    body: JSON.stringify({
      name: "DeepSeek",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-custom",
      apiKey: deepSeekSecret,
    }),
  });
  assert.equal(deepSeek.response.status, 200);
  const deepSeekConnection = deepSeek.body.settings.connections.find(
    (connection) => connection.name === "DeepSeek",
  );
  assert.ok(deepSeekConnection);
  const deepSeekModel = deepSeekConnection.models[0];
  assert.equal(
    calls.some(
      (call) =>
        call.url === "https://api.deepseek.com/responses" &&
        call.body.model === "deepseek-custom" &&
        call.body.reasoning_effort === "max" &&
        call.body.thinking?.type === "enabled",
    ),
    true,
  );

  const activated = await jsonRequest(
    fixture.baseUrl,
    `/api/ai/models/${deepSeekModel.id}/active`,
    { method: "PUT" },
  );
  assert.equal(activated.response.status, 200);
  assert.equal(activated.body.settings.activeModelId, deepSeekModel.id);

  const database = new DatabaseSync(fixture.dbPath, { readOnly: true });
  try {
    const services = database.prepare("SELECT * FROM ai_services").all();
    const models = database.prepare("SELECT * FROM ai_models").all();
    assert.equal(services.length, 2);
    assert.equal(models.length, 3);
    assert.equal(JSON.stringify(services).includes(relaySecret), false);
    assert.equal(JSON.stringify(models).includes(relaySecret), false);
    assert.equal(
      services.find((service) => service.id === relayConnection.id).base_url,
      relayBaseUrl,
    );
  } finally {
    database.close();
  }
  const databaseBytes = await readFile(fixture.dbPath);
  assert.equal(databaseBytes.includes(Buffer.from(relaySecret)), false);
  assert.equal(databaseBytes.includes(Buffer.from(deepSeekSecret)), false);

  const removedModel = await jsonRequest(
    fixture.baseUrl,
    `/api/ai/models/${secondRelayModel.id}`,
    { method: "DELETE" },
  );
  assert.equal(removedModel.response.status, 200);
  assert.equal(
    removedModel.body.settings.connections.find(
      (connection) => connection.id === relayConnection.id,
    ).models.length,
    1,
  );

  const removed = await jsonRequest(
    fixture.baseUrl,
    `/api/ai/connections/${relayConnection.id}`,
    { method: "DELETE" },
  );
  assert.equal(removed.response.status, 200);
  assert.equal(await fixture.credentialStore.has(relayConnection.id), false);
  assert.equal(
    removed.body.settings.connections.some(
      (connection) => connection.id === relayConnection.id,
    ),
    false,
  );
});

test("OpenAI 模型可选择并持久化思考强度", async (t) => {
  const calls = [];
  const fixture = await makeAiFixture(t, "openai-reasoning-effort", {
    aiFetch: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url: String(url), body });
      return responsesSuccess(body.model);
    },
  });

  const configured = await jsonRequest(
    fixture.baseUrl,
    "/api/ai/connections",
    {
      method: "POST",
      body: JSON.stringify({
        name: "OpenAI",
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-5.6-sol",
        apiKey: "sk-reasoning-test",
      }),
    },
  );
  assert.equal(configured.response.status, 200);
  const model = configured.body.settings.connections[0].models[0];
  assert.equal(model.reasoningEffort, "medium");
  assert.deepEqual(model.reasoningEffortOptions, [
    "none",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  assert.deepEqual(calls[0].body.reasoning, { effort: "medium" });

  const updated = await jsonRequest(
    fixture.baseUrl,
    `/api/ai/models/${model.id}`,
    {
      method: "PATCH",
      body: JSON.stringify({ reasoningEffort: "max" }),
    },
  );
  assert.equal(updated.response.status, 200);
  assert.equal(
    updated.body.settings.connections[0].models[0].reasoningEffort,
    "max",
  );

  await fixture.api.aiService.generateText({ input: "think carefully" });
  assert.deepEqual(calls.at(-1).body.reasoning, { effort: "max" });

  const database = new DatabaseSync(fixture.dbPath, { readOnly: true });
  try {
    assert.equal(
      database
        .prepare("SELECT reasoning_effort AS effort FROM ai_models WHERE id = ?")
        .get(model.id).effort,
      "max",
    );
  } finally {
    database.close();
  }

  const unsupported = await jsonRequest(
    fixture.baseUrl,
    `/api/ai/models/${model.id}`,
    {
      method: "PATCH",
      body: JSON.stringify({ reasoningEffort: "minimal" }),
    },
  );
  assert.equal(unsupported.response.status, 400);
  assert.equal(unsupported.body.error.details.field, "reasoningEffort");
});

test("OpenAI 兼容地址的 Responses 失败不会回退到 Chat Completions 或保存配置", async (t) => {
  const calls = [];
  const fixture = await makeAiFixture(t, "responses-only", {
    aiFetch: async (url) => {
      calls.push(String(url));
      return new Response("not found", { status: 404 });
    },
  });
  const response = await jsonRequest(fixture.baseUrl, "/api/ai/connections", {
    method: "POST",
    body: JSON.stringify({ name: "兼容网关", model: "relay-model", baseUrl: "https://relay.example/v1", apiKey: "sk-relay-test" }),
  });
  assert.equal(response.response.status, 400);
  assert.equal(response.body.error.code, "RESPONSES_UNSUPPORTED");
  assert.equal(response.body.error.details.protocol, "Responses");
  assert.deepEqual(calls, ["https://relay.example/v1/responses"]);
  assert.equal(fixture.credentialStore.values.size, 0);
  assert.equal(fixture.api.repository.getAiServices().length, 0);
});

test("DeepSeek 连接也遵守 Responses 设置，不因参数错误回退协议", async (t) => {
  const calls = [];
  const fixture = await makeAiFixture(t, "deepseek-invalid-responses", {
    aiFetch: async (url, init) => {
      const requestUrl = String(url);
      calls.push(requestUrl);
      if (requestUrl.endsWith("/responses")) {
        return new Response(
          JSON.stringify({
            error: {
              code: "invalid_request_error",
              message: "Unsupported endpoint",
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      return chatSuccess(JSON.parse(init.body).model);
    },
  });

  const result = await jsonRequest(fixture.baseUrl, "/api/ai/connections", {
    method: "POST",
    body: JSON.stringify({
      name: "DeepSeek",
      model: "deepseek-v4-pro",
      baseUrl: "https://api.deepseek.com",
      apiKey: "ds-v4-test",
    }),
  });

  assert.equal(result.response.status, 400);
  assert.equal(result.body.error.details.protocol, "Responses");
  assert.deepEqual(calls, [
    "https://api.deepseek.com/responses",
  ]);
  assert.equal(fixture.credentialStore.values.size, 0);
});

test("Base URL 仅允许安全地址，修改发送目标必须重新输入密钥", async (t) => {
  const calls = [];
  const fixture = await makeAiFixture(t, "base-url-security", {
    aiFetch: async (url) => {
      calls.push(String(url));
      return responsesSuccess("gpt-safe");
    },
  });

  for (const baseUrl of [
    "http://gateway.example/v1",
    "https://user:password@gateway.example/v1",
    "https://gateway.example/v1?token=unsafe",
  ]) {
    const invalid = await jsonRequest(fixture.baseUrl, "/api/ai/connections", {
      method: "POST",
      body: JSON.stringify({
        model: "gpt-safe",
        baseUrl,
        apiKey: "sk-never-send-invalid-target",
      }),
    });
    assert.equal(invalid.response.status, 400);
    assert.equal(invalid.body.error.code, "VALIDATION_ERROR");
    assert.equal(invalid.body.error.details.field, "baseUrl");
  }
  assert.equal(calls.length, 0);

  const configured = await jsonRequest(
    fixture.baseUrl,
    "/api/ai/connections",
    {
      method: "POST",
      body: JSON.stringify({
        model: "gpt-safe",
        baseUrl: "https://first.example/v1/",
        apiKey: "sk-safe-target",
      }),
    },
  );
  assert.equal(configured.response.status, 200);
  const connectionId = configured.body.verification.connectionId;
  assert.equal(calls[0], "https://first.example/v1/responses");

  const retargetedWithoutKey = await jsonRequest(
    fixture.baseUrl,
    `/api/ai/connections/${connectionId}/models/verify`,
    {
      method: "POST",
      body: JSON.stringify({
        model: "gpt-safe",
        baseUrl: "https://second.example/v1",
      }),
    },
  );
  assert.equal(retargetedWithoutKey.response.status, 400);
  assert.match(retargetedWithoutKey.body.error.message, /重新输入 API Key/);
  assert.equal(calls.length, 1);

  const retargeted = await jsonRequest(
    fixture.baseUrl,
    `/api/ai/connections/${connectionId}/models/verify`,
    {
      method: "POST",
      body: JSON.stringify({
        model: "gpt-new-target",
        baseUrl: "https://second.example/v1",
        apiKey: "sk-second-target",
      }),
    },
  );
  assert.equal(retargeted.response.status, 200);
  const updatedConnection = retargeted.body.settings.connections[0];
  assert.equal(updatedConnection.id, connectionId);
  assert.equal(updatedConnection.baseUrl, "https://second.example/v1");
  assert.deepEqual(
    updatedConnection.models.map((model) => model.model),
    ["gpt-new-target"],
  );
  assert.equal(calls[1], "https://second.example/v1/responses");
});

test("Base URL 结尾斜杠不同不会被误判为发送目标变更", async (t) => {
  const calls = [];
  const fixture = await makeAiFixture(t, "equivalent-base-url", {
    aiFetch: async (url, init) => {
      calls.push(String(url));
      return responsesSuccess(JSON.parse(init.body).model);
    },
  });

  const configured = await jsonRequest(
    fixture.baseUrl,
    "/api/ai/connections",
    {
      method: "POST",
      body: JSON.stringify({
        model: "root-model",
        baseUrl: "https://gateway.example/",
        apiKey: "sk-root-target",
      }),
    },
  );
  assert.equal(configured.response.status, 200);
  const connectionId = configured.body.verification.connectionId;

  const addedModel = await jsonRequest(
    fixture.baseUrl,
    `/api/ai/connections/${connectionId}/models/verify`,
    {
      method: "POST",
      body: JSON.stringify({
        model: "root-model-2",
        baseUrl: "https://gateway.example",
      }),
    },
  );

  assert.equal(addedModel.response.status, 200);
  assert.equal(addedModel.body.settings.connections[0].models.length, 2);
  assert.deepEqual(calls, [
    "https://gateway.example/responses",
    "https://gateway.example/responses",
  ]);
});

test("既有服务和模型在重新输入一次 API Key 后从本机文件恢复使用", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "library-ai-migrate-services-"));
  const dbPath = join(directory, "database", "library.sqlite3");
  const seedPath = join(directory, "seed.json");
  await mkdir(join(directory, "database"), { recursive: true });
  await writeFile(
    seedPath,
    JSON.stringify({ categoryRecords: [], papers: [] }),
    "utf8",
  );
  const database = new DatabaseSync(dbPath);
  database.exec(`
    CREATE TABLE ai_connections (
      provider TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      resolved_model TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 0,
      verified_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    INSERT INTO ai_connections (
      provider, model, resolved_model, active,
      verified_at, created_at, updated_at
    ) VALUES (
      'openai', 'gpt-existing', 'gpt-existing', 1,
      '2026-08-01T00:00:00.000Z',
      '2026-08-01T00:00:00.000Z',
      '2026-08-01T00:00:00.000Z'
    );
  `);
  database.close();

  const secret = "fixture-local-api-key";
  const backupDir = join(directory, "backups");
  const options = {
    port: 0,
    dbPath,
    backupDir,
    seedPath,
    aiFetch: async (url, request) => {
      assert.equal(url, "https://api.openai.com/v1/responses");
      assert.equal(request.headers.Authorization, `Bearer ${secret}`);
      return responsesSuccess("gpt-existing");
    },
  };
  const api = await createLibraryApi(options);
  const address = await api.listen();
  let reopened;
  t.after(async () => {
    await api.close();
    await reopened?.close();
    await rm(directory, { recursive: true, force: true });
  });

  const migrated = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const service = migrated
      .prepare("SELECT * FROM ai_services WHERE id = 'openai'")
      .get();
    const model = migrated
      .prepare("SELECT * FROM ai_models WHERE service_id = 'openai'")
      .get();
    assert.equal(service.name, "OpenAI");
    assert.equal(service.base_url, "https://api.openai.com/v1");
    assert.equal(service.credential_key, "openai");
    assert.equal(model.model, "gpt-existing");
    assert.equal(model.active, 1);
  } finally {
    migrated.close();
  }

  const settings = await jsonRequest(address.url, "/api/ai/settings");
  assert.equal(settings.body.connections[0].configured, false);
  assert.equal(settings.body.connections[0].models[0].model, "gpt-existing");
  assert.equal(settings.body.activeModelId, null);
  const { id: modelId } = settings.body.connections[0].models[0];
  const verified = await jsonRequest(address.url, "/api/ai/connections/openai/models/verify", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-existing", apiKey: secret, reverify: true }),
  });
  assert.equal(verified.response.status, 200);
  assert.equal(verified.body.verification.modelId, modelId);
  assert.equal(JSON.stringify(verified.body).includes(secret), false);
  await api.close();

  reopened = await createLibraryApi(options);
  const restored = await reopened.aiService.getSettings();
  assert.equal(restored.activeModelId, modelId);
  assert.equal(restored.connections[0].configured, true);
  assert.equal(JSON.stringify(restored).includes(secret), false);
  assert.equal((await reopened.aiService.generateText({ input: "fixture prompt" })).text, "OK");
  assert.equal((await readFile(dbPath)).includes(secret), false);
  assert.equal((await readFile(join(backupDir, "library-latest.sqlite3"))).includes(secret), false);
  await reopened.aiService.deleteConnection("openai");
  assert.equal(await new FileCredentialStore(dbPath).get("openai"), null);
});

test("服务商原始错误会被归一化且失败配置不会写入", async (t) => {
  const rawMessage = "raw upstream secret diagnostic";
  const fixture = await makeAiFixture(t, "errors", {
    aiFetch: async () =>
      new Response(
        JSON.stringify({
          error: { code: "insufficient_balance", message: rawMessage },
        }),
        { status: 402, headers: { "Content-Type": "application/json" } },
      ),
  });

  const result = await jsonRequest(fixture.baseUrl, "/api/ai/connections", {
    method: "POST",
    body: JSON.stringify({
      name: "失败服务",
      baseUrl: "https://failed.example/v1",
      model: "failed-model",
      apiKey: "sk-invalid-balance",
    }),
  });
  assert.equal(result.response.status, 402);
  assert.equal(result.body.error.code, "QUOTA_EXCEEDED");
  assert.equal(JSON.stringify(result.body).includes(rawMessage), false);
  assert.equal(fixture.credentialStore.values.size, 0);
  assert.equal(fixture.api.repository.getAiServices().length, 0);
});

test("当前模型不可用时自动回退到最近验证的可用模型", async (t) => {
  const calls = [];
  const fixture = await makeAiFixture(t, "active-model-fallback", {
    aiFetch: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url: String(url), model: body.model });
      return responsesSuccess(body.model);
    },
  });

  const first = await jsonRequest(fixture.baseUrl, "/api/ai/connections", {
    method: "POST",
    body: JSON.stringify({
      name: "可用服务",
      baseUrl: "https://available.example/v1",
      model: "available-active",
      apiKey: "key-available",
    }),
  });
  const availableConnectionId = first.body.verification.connectionId;
  const activeModelId = first.body.verification.modelId;
  const second = await jsonRequest(
    fixture.baseUrl,
    `/api/ai/connections/${availableConnectionId}/models/verify`,
    {
      method: "POST",
      body: JSON.stringify({
        name: "可用服务",
        baseUrl: "https://available.example/v1",
        model: "available-fallback",
      }),
    },
  );
  const fallbackModel = second.body.settings.connections[0].models.find(
    (model) => model.model === "available-fallback",
  );

  const missing = await jsonRequest(fixture.baseUrl, "/api/ai/connections", {
    method: "POST",
    body: JSON.stringify({
      name: "密钥缺失服务",
      baseUrl: "https://missing.example/v1",
      model: "missing-newest",
      apiKey: "key-will-be-removed",
    }),
  });
  await fixture.credentialStore.delete(missing.body.verification.connectionId);
  const database = new DatabaseSync(fixture.dbPath);
  try {
    database
      .prepare("UPDATE ai_models SET verified_at = ? WHERE model = ?")
      .run("2099-01-01T00:00:00.000Z", "missing-newest");
  } finally {
    database.close();
  }

  const deleted = await jsonRequest(
    fixture.baseUrl,
    `/api/ai/models/${activeModelId}`,
    { method: "DELETE" },
  );
  assert.equal(deleted.response.status, 200);
  assert.equal(deleted.body.settings.activeModelId, fallbackModel.id);
  assert.equal(
    deleted.body.settings.connections
      .flatMap((connection) => connection.models)
      .find((model) => model.id === fallbackModel.id).active,
    true,
  );
  const persisted = new DatabaseSync(fixture.dbPath, { readOnly: true });
  try {
    assert.equal(
      persisted.prepare("SELECT id FROM ai_models WHERE active = 1").get().id,
      fallbackModel.id,
    );
  } finally {
    persisted.close();
  }

  await fixture.api.aiService.generateText({ input: "fallback-check" });
  assert.equal(calls.at(-1).model, "available-fallback");
});

test("连接名称可独立保存，地址和密钥仍必须通过模型验证", async (t) => {
  const calls = [];
  const fixture = await makeAiFixture(t, "connection-metadata", {
    aiFetch: async (url, init) => {
      calls.push(String(url));
      return responsesSuccess(JSON.parse(init.body).model);
    },
  });
  const configured = await jsonRequest(
    fixture.baseUrl,
    "/api/ai/connections",
    {
      method: "POST",
      body: JSON.stringify({
        name: "原名称",
        baseUrl: "https://metadata.example/v1",
        model: "metadata-model",
        apiKey: "key-metadata",
      }),
    },
  );
  const connectionId = configured.body.verification.connectionId;
  const callCount = calls.length;

  const renamed = await jsonRequest(
    fixture.baseUrl,
    `/api/ai/connections/${connectionId}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        name: "新名称",
        baseUrl: "https://metadata.example/v1/",
      }),
    },
  );
  assert.equal(renamed.response.status, 200);
  assert.equal(renamed.body.settings.connections[0].name, "新名称");
  assert.equal(calls.length, callCount);

  const unsafeRetarget = await jsonRequest(
    fixture.baseUrl,
    `/api/ai/connections/${connectionId}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        name: "不应保存",
        baseUrl: "https://other.example/v1",
      }),
    },
  );
  assert.equal(unsafeRetarget.response.status, 400);
  assert.equal(unsafeRetarget.body.error.details.field, "baseUrl");
  assert.equal(
    fixture.api.repository.getAiService(connectionId).name,
    "新名称",
  );
});

test("AI 配置接口允许本机动态端口并拒绝外部网站来源", async (t) => {
  const fixture = await makeAiFixture(t, "origin-restriction");

  const allowed = await jsonRequest(fixture.baseUrl, "/api/ai/settings", {
    headers: { Origin: "http://localhost:3000" },
  });
  assert.equal(allowed.response.status, 200);
  assert.equal(
    allowed.response.headers.get("access-control-allow-origin"),
    "http://localhost:3000",
  );

  const alternatePort = await jsonRequest(fixture.baseUrl, "/api/ai/settings", {
    headers: { Origin: "http://localhost:3001" },
  });
  assert.equal(alternatePort.response.status, 200);
  assert.equal(
    alternatePort.response.headers.get("access-control-allow-origin"),
    "http://localhost:3001",
  );

  const rejected = await jsonRequest(fixture.baseUrl, "/api/ai/settings", {
    headers: { Origin: "https://malicious.example" },
  });
  assert.equal(rejected.response.status, 403);
  assert.equal(rejected.body.error.code, "ORIGIN_NOT_ALLOWED");
  assert.equal(
    rejected.response.headers.get("access-control-allow-origin"),
    null,
  );
});

test("数据库写入失败时恢复原密钥状态", async () => {
  const provider = {
    async verify({ model }) {
      return {
        requestedModel: model,
        resolvedModel: model,
        latencyMs: 1,
      };
    },
  };
  const providers = new Map([["openai", provider]]);
  const newCredentials = new MemoryCredentialStore();
  const createFailureRepository = {
    getAiServices: () => [],
    getAiService: () => null,
    async saveAiServiceModel() {
      throw new Error("database-create-failed");
    },
  };
  const createFailureService = createAiService({
    repository: createFailureRepository,
    credentialStore: newCredentials,
    providers,
  });
  await assert.rejects(
    createFailureService.verifyAndSave(null, {
      name: "失败服务",
      baseUrl: "https://rollback.example/v1",
      model: "rollback-model",
      apiKey: "new-key",
    }),
    /database-create-failed/,
  );
  assert.equal(newCredentials.values.size, 0);

  const existingService = {
    id: "existing-service",
    name: "既有服务",
    baseUrl: "https://existing.example/v1",
    credentialKey: "existing-service",
    models: [],
  };
  const existingCredentials = new MemoryCredentialStore({
    "existing-service": "old-key",
  });
  const updateFailureRepository = {
    getAiServices: () => [existingService],
    getAiService: () => existingService,
    async saveAiServiceModel() {
      throw new Error("database-update-failed");
    },
    async deleteAiService() {
      throw new Error("database-delete-failed");
    },
  };
  const updateFailureService = createAiService({
    repository: updateFailureRepository,
    credentialStore: existingCredentials,
    providers,
  });
  await assert.rejects(
    updateFailureService.verifyAndSave("existing-service", {
      name: "既有服务",
      baseUrl: "https://existing.example/v1",
      model: "replacement-model",
      apiKey: "replacement-key",
    }),
    /database-update-failed/,
  );
  assert.equal(
    await existingCredentials.get("existing-service"),
    "old-key",
  );

  await assert.rejects(
    updateFailureService.deleteConnection("existing-service"),
    /database-delete-failed/,
  );
  assert.equal(
    await existingCredentials.get("existing-service"),
    "old-key",
  );
});

test("密钥文件按文献库隔离，写入权限受限并拒绝非私有文件和符号链接", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "library-file-credentials-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, "library.sqlite3");
  const store = new FileCredentialStore(database);
  const other = new FileCredentialStore(join(directory, "other.sqlite3"));
  const privateDirectory = `${database}.credentials`;
  const path = join(privateDirectory, "openai");
  assert.equal(await store.has("openai"), false);
  await store.set("openai", "fixture-original-key");
  assert.equal((await stat(privateDirectory)).mode & 0o777, 0o700);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(await other.get("openai"), null);
  await store.set("openai", "fixture-replacement-key");
  assert.equal(await new FileCredentialStore(database).get("openai"), "fixture-replacement-key");
  await chmod(path, 0o644);
  await assert.rejects(store.get("openai"), /访问权限无效/u);
  await store.delete("openai");
  const outsidePath = join(directory, "outside.txt");
  await writeFile(outsidePath, "fixture-unrelated-file", { mode: 0o600 });
  await symlink(outsidePath, path);
  await assert.rejects(store.get("openai"));
  await assert.rejects(store.set("../outside.txt", "fixture-key"), /标识无效/u);
  await store.set("openai", "fixture-new-key");
  assert.equal(await readFile(outsidePath, "utf8"), "fixture-unrelated-file");
  assert.equal(await store.get("openai"), "fixture-new-key");
});
