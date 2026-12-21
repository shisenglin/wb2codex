// wb2codex bridge (dual-account) — 把 WorkBuddy 的 Global + CN 两个账号的模型
// 全部桥接成 OpenAI Responses API，供 Codex 桌面端通过 [model_providers.*] 接入。
//
// 模型命名规则：`g/<model>` = Global 账号，`cn/<model>` = CN 账号。
// 同名模型（如 deepseek-v4.1-flash 两区都有）靠前缀区分；裸名默认走 Global。
//
// 官方模型透传：`o/<model>`（如 o/gpt-6-luna、o/gpt-5.6-luna）= ChatGPT 官方免费套餐模型。
// 请求直接转发到官方后端（Authorization 用 ~/.codex/auth.json 里的 ChatGPT token），
// 默认直连；如需代理，可设置 WB2CODEX_OFFICIAL_PROXY（例如 http://127.0.0.1:7890）。
// 这样用桥接器启动 Codex 时，WB 双账号模型和官方模型可以同时出现在模型列表里。
//
// 启动前可用环境变量覆盖：
//   WB2CODEX_PORT    监听端口（默认 8787）
//   WB2CODEX_VAULT   vault 目录（默认 $DSH_HOME/workbuddy-vault 或 ~/.dsh/workbuddy-vault）
//   WB2CODEX_MODEL   兜底模型 id（Codex 未显式传模型时使用）
//
// 用法：node bridge.mjs

import { readFileSync, readdirSync, writeFileSync, appendFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const BRIDGE_DIR = dirname(fileURLToPath(import.meta.url));

// 异常落盘：桥里任何「上游返回了内容但最终没变成可见输出」的情况都记一行，
// 便于下次出现「说一句就停」时直接拿到现场，不用靠复现猜。
function writeAnomaly(kind, info) {
  try {
    appendFileSync(join(BRIDGE_DIR, "bridge-anomaly.log"), JSON.stringify({ ts: new Date().toISOString(), kind, ...info }) + "\n");
  } catch {}
}

const PORT = Number(process.env.WB2CODEX_PORT || 8787);
const DSH_HOME = process.env.DSH_HOME || join(homedir(), ".dsh");
const VAULT_DIR = process.env.WB2CODEX_VAULT || join(DSH_HOME, "workbuddy-vault");
const DEFAULT_MODEL = process.env.WB2CODEX_MODEL || "";

// ---------- 官方模型透传配置（ChatGPT 免费套餐模型） ----------
const OFFICIAL_MODELS = ["gpt-6-luna", "gpt-5.6-luna"]; // 官方免费套餐可用模型
const OFFICIAL_PREFIX = "o/";
const AUTH_FILE = process.env.WB2CODEX_AUTH || join(homedir(), ".codex", "auth.json");
const OFFICIAL_BASE = "https://chatgpt.com/backend-api/codex";
// 可选：官方模型透传使用的 HTTP 代理（例如 http://127.0.0.1:7890）；不设置则直连。
const OFFICIAL_PROXY = process.env.WB2CODEX_OFFICIAL_PROXY || "";

const CN_CHAT_BASE = process.env.WB2CODEX_CN_BASE || "https://copilot.tencent.com";
const CN_BILLING_BASE = "https://www.codebuddy.cn";
const GLOBAL_BASE = "https://www.workbuddy.ai";
const CLIENT_UA = "CLI/2.63.2 CodeBuddy/2.63.2";
const PRODUCT_UA = "WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0";
const ATTRIBUTION_CLIENT_NAME = "WorkBuddy";

// 媒体模型（图片/视频），Responses 文本流不承载，从 chat 目录里排除
const MEDIA_MODEL_IDS = new Set([
  "hy-image-3.5", "kling-video-v3", "minimax-video-h3",
  "hunyuan-image-alpha", "hunyuan-image-alpha-edit",
]);

// ---------- 蚂蚁数科 MaaS（Token Plan for Agent，Credit 预付费） ----------
const MAAS_PREFIX = "ant/";
const MAAS_BASE = (process.env.WB2CODEX_MAAS_BASE || "https://maas-api.antdigital.com/v1").replace(/\/+$/, "");
const MAAS_PUBLIC_BASE = "https://maas.antdigital.com/api/v1/model-service/public";
const MAAS_ACCOUNTS_FILE = process.env.WB2CODEX_MAAS_ACCOUNTS || join(BRIDGE_DIR, "maas-accounts.json");
const MAAS_DSH_CREDENTIALS = process.env.WB2CODEX_DSH_CREDENTIALS || join(DSH_HOME, ".credentials.yaml");
// 2026-12 实测清单：BY_CREDIT + inputTags 含 TEXT/IMAGE + 可对话，且排除媒体生成模型。
// 远端（/v1/models + 公开目录）拉取失败时用它兜底，保证桥启动和模型列表不受影响。
const MAAS_FALLBACK_IDS = [
  "deepseek-v4.1-flash-1214", "minimax-m4", "ling-3.2-air", "glm-5.4", "qwen4-max",
  "lingsante-3.1-air-vl", "ling-3.2-flash", "deepseek-v4.1-flash-1017", "kimi-k3.1-pro",
  "minimax-m3.1-flash", "ling-3.0-flash-vl", "deepseek-flash", "kimi-k3", "qwen3.8-flash",
  "glm-5.3-flash", "minimax-m3", "kimi-k2.7-code", "step-3.7-flash", "qwen3.7-plus",
  "kimi-k2.6", "qwen3.6-plus", "qwen3.5-27b", "qwen3.6-flash", "qwen3.5-plus",
  "qwen3-vl-plus", "qwen3.7-flash",
];
const MAAS_MEDIA_RE = /(^|[-_.])(image|img|video|t2i|i2v|t2v|r2v|v2v|videoedit|tts|asr|speech|voice|audio|realtime|omni|embed|embedding|rerank|transcri|music|wan|happyhorse|happywan|h3|guard)([-_.]|$)/i;

// ---------- vault ----------
function regionOf(domain) {
  const d = String(domain || "").toLowerCase();
  if (d.endsWith("workbuddy.ai") || d.endsWith("codebuddy.ai") || d.endsWith("tencentbuddy.com")) return "global";
  return "cn";
}

function jwtPayload(token) {
  try {
    const seg = token.split(".")[1];
    return JSON.parse(Buffer.from(seg, "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

function loadCredential(region) {
  const dir = join(VAULT_DIR, region);
  let file = null;
  try {
    const entries = readdirSync(dir);
    file = entries.find((n) => n.endsWith(".json"));
  } catch {}
  if (!file) throw new Error(`no vault file in ${dir}`);
  const raw = readFileSync(join(dir, file), "utf8");
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    // CN vault 的 nickname 字段损坏导致 JSON.parse 失败；正则降级提取 token。
    const at = /"accessToken"\s*:\s*"([^"]+)"/.exec(raw);
    const rt = /"refreshToken"\s*:\s*"([^"]+)"/.exec(raw);
    if (!at) throw new Error(`vault unparseable and no accessToken in ${dir}`);
    doc = { auth: { accessToken: at[1], refreshToken: rt ? rt[1] : "", domain: region === "global" ? "www.workbuddy.ai" : "www.workbuddy.cn" }, account: {} };
  }
  const auth = doc.auth || {};
  const account = doc.account || {};
  const accessToken = auth.accessToken || "";
  const payload = jwtPayload(accessToken);
  return {
    region,
    accessToken,
    refreshToken: auth.refreshToken || "",
    domain: auth.domain || (region === "global" ? "www.workbuddy.ai" : "www.workbuddy.cn"),
    // CN vault 的 account.uid 可能因 JSON 损坏读不到，从 token 的 sub 兜底
    uid: account.uid || payload.sub || "",
    enterpriseId: account.enterpriseId || "",
  };
}

// ---------- 双账号凭据缓存 ----------
const creds = {};
function cred(region) {
  if (!creds[region]) creds[region] = loadCredential(region);
  return creds[region];
}

// ---------- 蚂蚁数科 MaaS 账号池（多 key、热重载、可用/额度用尽自动切换） ----------
const maasKeyBadUntil = new Map(); // key -> 时间戳；失败的 key 冷却 10 分钟
let maasAccountsCache = null;

function readDshMassKey() {
  try {
    const raw = readFileSync(MAAS_DSH_CREDENTIALS, "utf8");
    const m = /MASS_API_KEY:\s*([^\s}]+)/.exec(raw);
    return m ? m[1].trim() : "";
  } catch {
    return "";
  }
}

// 账号优先级：maas-accounts.json（mtime 热重载）→ 环境变量 MASS_API_KEY → DSH .credentials.yaml
function loadMaasAccounts() {
  try {
    const st = statSync(MAAS_ACCOUNTS_FILE);
    if (!maasAccountsCache || maasAccountsCache.path !== MAAS_ACCOUNTS_FILE || maasAccountsCache.mtimeMs !== st.mtimeMs) {
      const doc = JSON.parse(readFileSync(MAAS_ACCOUNTS_FILE, "utf8").replace(/^\uFEFF/, ""));
      const list = (doc.accounts || [])
        .filter((a) => a && typeof a.key === "string" && a.key.trim())
        .map((a) => ({ label: String(a.label || "account"), key: a.key.trim() }));
      const act = String(doc.active || "");
      maasAccountsCache = {
        path: MAAS_ACCOUNTS_FILE,
        mtimeMs: st.mtimeMs,
        accounts: list,
        active: list.some((a) => a.label === act) ? act : (list[0] ? list[0].label : ""),
      };
      maasKeyBadUntil.clear();
    }
    if (maasAccountsCache.accounts.length) {
      return { accounts: maasAccountsCache.accounts, active: maasAccountsCache.active, source: "accounts" };
    }
  } catch {
    if (maasAccountsCache && maasAccountsCache.path === MAAS_ACCOUNTS_FILE) maasAccountsCache = null;
  }
  const envKey = (process.env.MASS_API_KEY || "").trim();
  if (envKey) return { accounts: [{ label: "env", key: envKey }], active: "env", source: "env" };
  const dshKey = readDshMassKey();
  if (dshKey) return { accounts: [{ label: "蚂蚁", key: dshKey }], active: "蚂蚁", source: "dsh" };
  return { accounts: [], active: "", source: "missing" };
}

// 候选顺序：active 优先，其余按文件顺序；跳过冷却中的 key
function maasCandidates() {
  const st = loadMaasAccounts();
  const list = st.accounts.slice();
  const ai = list.findIndex((a) => a.label === st.active);
  if (ai > 0) {
    const [a] = list.splice(ai, 1);
    list.unshift(a);
  }
  const now = Date.now();
  const fresh = list.filter((a) => !(maasKeyBadUntil.get(a.key) > now));
  return fresh.length ? fresh : list;
}

function maasCred(a) {
  return { region: "maas", accessToken: a.key, label: a.label, uid: "", domain: "" };
}

// 成功的账号写回 active（仅账号池文件存在时）
function saveMaasActive(label) {
  try {
    const doc = JSON.parse(readFileSync(MAAS_ACCOUNTS_FILE, "utf8").replace(/^\uFEFF/, ""));
    if (!Array.isArray(doc.accounts) || doc.active === label) return;
    if (!doc.accounts.some((a) => a && String(a.label) === label)) return;
    doc.active = label;
    writeFileSync(MAAS_ACCOUNTS_FILE, JSON.stringify(doc, null, 2), "utf8");
    const st = statSync(MAAS_ACCOUNTS_FILE);
    if (maasAccountsCache) {
      maasAccountsCache.mtimeMs = st.mtimeMs;
      maasAccountsCache.active = label;
    }
  } catch {}
}

// 哪些错误值得换下一个账号 key 重试（额度用尽 / 登录失效）
function shouldFailoverMaas(status, text) {
  if ([401, 402, 403, 429].includes(Number(status))) return true;
  const s = String(text || "").toLowerCase();
  return /insufficient[_ ]?quota|insufficient[_ ]?(balance|credit)|quota.*(exceed|exhaust)|balance.*(insufficient|not enough)|credit.*(insufficient|exhaust|deplet)|余额不足|积分不足|额度不足|额度.*(用尽|用完)/.test(s);
}

const maasMeta = new Map(); // id -> { display, maxInput, maxTokens, uniqueId, inPrice, outPrice, multiStage }

// ---------- 网关切面 ----------
function chatBase(c) {
  return regionOf(c.domain) === "global" ? GLOBAL_BASE : CN_CHAT_BASE;
}
function billingBase(c) {
  return regionOf(c.domain) === "global" ? GLOBAL_BASE : CN_BILLING_BASE;
}

function legacyCommonHeaders(c) {
  const origin = billingBase(c);
  return {
    Accept: "application/json, text/plain, */*",
    "X-Requested-With": "XMLHttpRequest",
    Origin: origin,
    Referer: origin + "/",
    "User-Agent": CLIENT_UA,
  };
}

function chatHeaders(c, extra = {}) {
  return {
    ...legacyCommonHeaders(c),
    "Content-Type": "application/json",
    "X-CodeBuddy-Request": "1",
    "Accept-Language": regionOf(c.domain) === "global" ? "en-US" : "zh-CN",
    "X-Agent-Purpose": "conversation",
    "X-IDE-Name": ATTRIBUTION_CLIENT_NAME,
    "X-IDE-Type": ATTRIBUTION_CLIENT_NAME,
    "X-IDE-Version": "5.8.3",
    "X-Product": ATTRIBUTION_CLIENT_NAME,
    "X-Conversation-ID": randomUUID(),
    "X-Conversation-Request-ID": randomUUID(),
    "X-Conversation-Message-ID": randomUUID(),
    "X-Root-Request-ID": randomUUID(),
    ...(c.uid ? { "X-User-Id": c.uid } : { "X-No-User-Id": "1" }),
    ...(c.enterpriseId
      ? { "X-Enterprise-Id": c.enterpriseId }
      : { "X-No-Enterprise-Id": "1" }),
    ...(c.domain ? { "X-Domain": c.domain } : { "X-No-Department-Info": "1" }),
    ...extra,
  };
}

// ---------- token refresh ----------
async function refreshToken(c) {
  const res = await fetch(`${chatBase(c)}/v2/plugin/auth/token/refresh`, {
    method: "POST",
    headers: {
      ...legacyCommonHeaders(c),
      "X-Refresh-Token": c.refreshToken,
      "X-Auth-Refresh-Source": "workbuddy",
    },
  });
  const env = await res.json().catch(() => ({}));
  if (!res.ok || env.code !== 0) throw new Error(`refresh failed: ${res.status}`);
  const d = env.data || {};
  if (!d.accessToken) throw new Error("refresh returned no accessToken");
  c.accessToken = d.accessToken;
  if (d.refreshToken) c.refreshToken = d.refreshToken;
  if (d.domain) c.domain = d.domain;
  return c;
}

// ---------- 模型目录 ----------
const modelCache = { global: [], cn: [], maas: [] };

async function listModelsFor(region) {
  if (region === "maas") return maasListModels();
  const c = cred(region);
  const url = `${chatBase(c)}/v3/config`;
  let res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${c.accessToken}`,
      Accept: "application/json",
      "X-Requested-With": "XMLHttpRequest",
      Connection: "close",
      "User-Agent": PRODUCT_UA,
      ...(c.uid ? { "X-User-Id": c.uid } : {}),
      ...(c.domain ? { "X-Domain": c.domain } : {}),
    },
  });
  let env = await res.json().catch(() => ({}));
  if (res.status === 401) {
    await refreshToken(c);
    res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${c.accessToken}`,
        Accept: "application/json",
        "X-Requested-With": "XMLHttpRequest",
        Connection: "close",
        "User-Agent": PRODUCT_UA,
      },
    });
    env = await res.json().catch(() => ({}));
  }
  const data = env.data || {};
  const ids = new Set();
  for (const m of data.models || []) if (m && typeof m.id === "string") ids.add(m.id);
  for (const a of data.agents || []) for (const m of a.models || []) if (m && typeof m.id === "string") ids.add(m.id);
  // 过滤 media 与 router
  const list = [...ids].filter((id) => !MEDIA_MODEL_IDS.has(id));
  modelCache[region] = list;
  return list;
}

// ---------- 蚂蚁数科 MaaS 模型发现与筛选 ----------
// 只保留：Token Plan Credit 可用（BY_CREDIT）+ 输入 TEXT 与 IMAGE + 对话类型，排除媒体生成模型。
// 远端异常时退回内置 26 个模型 id 名单。
function maasPriceOf(meta) {
  const prices = (meta && meta.priceInfo && meta.priceInfo.prices) || [];
  const arr = (prices[0] && prices[0].price) || [];
  let inP = "", outP = "";
  for (const p of arr) {
    if (p.priceCode === "INPUT") inP = p.priceValue;
    if (p.priceCode === "OUTPUT") outP = p.priceValue;
  }
  const fmt = (s) => { const n = Number(s); return s !== "" && Number.isFinite(n) ? n.toFixed(2) : ""; };
  return { inPrice: fmt(inP), outPrice: fmt(outP), multiStage: prices.length > 1 };
}

async function maasListModels() {
  const accounts = maasCandidates();
  if (!accounts.length) throw new Error("no MaaS API key configured");

  let avail = null;
  for (const acc of accounts) {
    try {
      const r = await fetch(`${MAAS_BASE}/models?limit=100`, {
        headers: { Authorization: `Bearer ${acc.key}`, Accept: "application/json" },
        signal: AbortSignal.timeout(30000),
      });
      if (!r.ok) {
        const t = await r.text().catch(() => "");
        if (shouldFailoverMaas(r.status, t)) maasKeyBadUntil.set(acc.key, Date.now() + 10 * 60 * 1000);
        continue;
      }
      const j = await r.json();
      avail = Array.isArray(j.data) ? j.data : [];
      break;
    } catch {}
  }
  if (!avail) throw new Error("MaaS /v1/models failed for all keys");

  maasMeta.clear();
  const ids = [];

  // 公开目录提供 buyTypes / typeList / priceInfo / uniqueId
  let pubMap = null;
  try {
    const pub = await fetch(`${MAAS_PUBLIC_BASE}/page-list?page=1&pageSize=999`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(30000),
    });
    if (pub.ok) {
      const pj = await pub.json();
      pubMap = new Map();
      for (const it of (pj.data && pj.data.items) || []) if (it && it.name) pubMap.set(it.name, it);
    }
  } catch {}

  if (!pubMap || !pubMap.size) {
    for (const id of MAAS_FALLBACK_IDS) {
      maasMeta.set(id, { display: id });
      ids.push(id);
    }
    modelCache.maas = ids;
    return ids;
  }

  const chatTypes = ["TEXT_GENERATE", "CODE_GENERATE", "MULTIMODAL", "VISUAL_UNDERSTANDING"];
  const candidates = [];
  for (const m of avail) {
    const id = m && (m.id || m.name);
    if (!id) continue;
    const meta = pubMap.get(id);
    if (!meta) continue;
    if (!(meta.buyTypes || []).includes("BY_CREDIT")) continue;
    if (!(meta.typeList || []).some((t) => chatTypes.includes(t))) continue;
    if (MAAS_MEDIA_RE.test(id)) continue;
    const price = maasPriceOf(meta);
    maasMeta.set(id, {
      display: m.display_name || meta.displayName || id,
      maxInput: Number(m.max_input_tokens) || Number(meta.contextLength) || 0,
      maxTokens: Number(m.max_tokens) || 0,
      uniqueId: meta.uniqueId || "",
      inPrice: price.inPrice,
      outPrice: price.outPrice,
      multiStage: price.multiStage,
    });
    candidates.push(id);
  }

  // 详情接口拿 inputTags，只保留同时支持 TEXT + IMAGE 的模型
  const keep = [];
  const CONC = 8;
  for (let i = 0; i < candidates.length; i += CONC) {
    const batch = candidates.slice(i, i + CONC);
    const got = await Promise.all(batch.map(async (id) => {
      const meta = maasMeta.get(id);
      try {
        const r = await fetch(`${MAAS_PUBLIC_BASE}/get/${meta.uniqueId}`, {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(20000),
        });
        if (!r.ok) return [id, MAAS_FALLBACK_IDS.includes(id)];
        const j = await r.json();
        const tags = (j.data && j.data.inputTags) || [];
        return [id, tags.includes("TEXT") && tags.includes("IMAGE")];
      } catch {
        return [id, MAAS_FALLBACK_IDS.includes(id)];
      }
    }));
    for (const [id, ok] of got) if (ok) keep.push(id);
  }

  if (keep.length) {
    modelCache.maas = keep;
    return keep;
  }
  for (const id of MAAS_FALLBACK_IDS) {
    if (!maasMeta.has(id)) maasMeta.set(id, { display: id });
    ids.push(id);
  }
  modelCache.maas = ids;
  return ids;
}

function modelList() {
  // 返回带前缀的完整列表，供 /v1/models 与 Codex 目录
  const out = [];
  for (const id of OFFICIAL_MODELS) out.push(`${OFFICIAL_PREFIX}${id}`);
  for (const id of modelCache.global) out.push(`g/${id}`);
  for (const id of modelCache.cn) out.push(`cn/${id}`);
  for (const id of modelCache.maas) out.push(`${MAAS_PREFIX}${id}`);
  return out;
}

// 解析 model 名 → { region, realModel }；官方前缀返回 region="official"
function resolveModel(name) {
  if (name.startsWith(OFFICIAL_PREFIX)) return { region: "official", realModel: name.slice(OFFICIAL_PREFIX.length) };
  if (name.startsWith(MAAS_PREFIX)) return { region: "maas", realModel: name.slice(MAAS_PREFIX.length) };
  if (name.startsWith("g/")) return { region: "global", realModel: name.slice(2) };
  if (name.startsWith("cn/")) return { region: "cn", realModel: name.slice(3) };
  // 裸名：CN 有且 Global 无 → CN；否则 Global
  if (!modelCache.global.includes(name) && modelCache.cn.includes(name)) {
    return { region: "cn", realModel: name };
  }
  return { region: "global", realModel: name };
}

// ---------- 渠道兼容处理（请求头与系统提示词适配，部分实现移植自 dsh-connect-workbuddy，MIT） ----------
const ZERO_WIDTH_SPACE = "\u200B";
const WORKBUDDY_FALLBACK_SYSTEM_PROMPT = "You are a helpful assistant.";

// 需要中性化替换的已知短语
const CHANNEL_GATE_PHRASES = [
  ["You are an AI agent powered by DeepSeek Harness", "You are an AI agent running inside the harness"],
  ["You are a coding agent powered by the ", "You are a coding agent running on the "],
  ["You are interacting with the user through the DeepSeek Harness Web GUI", "You are working with the user inside the harness Web GUI"],
  ["Agent Teams is available in this session", "Agent Teams is enabled for this session"],
];

// 第三方 CLI 身份声明（Codex/Claude/Grok 等自报家门的句子）
const CHANNEL_GATE_PATTERNS = [
  [/\bYou are\s+(?:an?\s+)?(?:the\s+)?Grok\b(?:[^.\n]|\.(?=[\w])){0,60}?\b(?:(?:released|made|built|created|developed|trained|powered)\s+)?(?:by|from)\s+xAI\b[^.\n]*/gi, "You are an autonomous coding agent"],
  [/^[ \t]*You are\s+(?:[^.\n]|\.(?=\d)){0,120}?\b(?:released|made|built|created|developed|trained|powered)\s+(?:by|on|from)\s+(?:xAI|Anthropic|OpenAI|Google(?:\s+DeepMind)?|Meta|Mistral)\b[^.\n]*/gm, "You are an autonomous coding agent"],
  [/^[ \t]*You are\s+[\w-]+(?:\s+[\w.]+)?\s*,\s*(?:xAI|Anthropic|OpenAI|Google(?:\s+DeepMind)?|Meta|Mistral)'s\s+official\s+CLI\s+for\s+[\w-]+\b[^.\n]*/gim, "You are an autonomous coding agent"],
];

// 身份子句（"You are a coding agent powered by ..." 等），在词边界插入零宽空格做分隔
const IDENTITY_CLAUSE = /(you)(\s+are\s+(?:(?:an?\s+)?[\w-]*\s*agent\s+(?:powered\s+by|running\s+on\s+the|running\s+inside\s+the\s+harness(?=\s*(?:[.。!?]|$)))|(?:interacting\s+with\s+the\s+user\s+through\s+the\s+deepseek\s+harness|working\s+with\s+the\s+user\s+inside\s+the\s+harness\s+web\s+gui)))/giu;

function breakIdentityClauses(text) {
  return text.replace(IDENTITY_CLAUSE, (clause) => clause.replace(/(\s+)/gu, `$1${ZERO_WIDTH_SPACE}`));
}

function scrubText(text) {
  let out = text;
  for (const [from, to] of CHANNEL_GATE_PHRASES) if (out.includes(from)) out = out.replaceAll(from, to);
  for (const [re, to] of CHANNEL_GATE_PATTERNS) out = out.replace(re, to);
  return breakIdentityClauses(out);
}

// 对 messages 里 system/developer/assistant 的文本做 scrub
function scrubMessages(messages) {
  for (const m of messages) {
    const role = m.role;
    if (role !== "system" && role !== "developer" && role !== "assistant") continue;
    if (typeof m.content === "string") {
      m.content = scrubText(m.content);
    }
  }
  return messages;
}

// 兜底：给所有 system/developer/assistant 消息加中性头（破前缀匹配）
function forceNeutralHead(messages) {
  for (const m of messages) {
    const role = m.role;
    if (role !== "system" && role !== "developer" && role !== "assistant") continue;
    if (typeof m.content === "string" && m.content) {
      m.content = `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n${m.content}`;
    }
  }
  return messages;
}

// ---------- Responses -> Chat 翻译 ----------
function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : p && (p.text || p.input_text ? p.text || p.input_text : p.type === "input_text" ? p.text : "")))
      .filter(Boolean)
      .join("");
  }
  return "";
}

function responsesInputToMessages(input, instructions) {
  const messages = [];
  if (instructions) messages.push({ role: "system", content: instructions });
  for (const item of input || []) {
    if (!item) continue;
    const type = item.type;
    const role = item.role;
    if (type === "message" && (role === "user" || role === "assistant" || role === "system" || role === "developer")) {
      const content = item.content;
      if (Array.isArray(content)) {
        const parts = content || [];
        const toolCalls = [];
        const textParts = [];
        const imageParts = [];
        for (const p of parts) {
          if (p && p.type === "output_text") textParts.push(p.text || "");
          else if (p && p.type === "input_text") textParts.push(p.text || "");
          else if (p && p.type === "input_image" && p.image_url) imageParts.push(p.image_url);
          else if (p && p.type === "function_call") toolCalls.push(p);
        }
        // 用户消息若带图片（截图/附件），必须把图片作为 image_url 传给上游，否则模型
        // 只看得到一个 <image path=...> 占位符、看不到图，会敷衍一句就 finish_reason=stop
        // （表现为「说了一句话就停止、不调用工具」）。这里按原始 parts 顺序重建多模态 content。
        let msg;
        if (role === "user" && imageParts.length) {
          const contentArr = [];
          for (const p of parts) {
            if (p && (p.type === "output_text" || p.type === "input_text")) contentArr.push({ type: "text", text: p.text || "" });
            else if (p && p.type === "input_image" && p.image_url) {
              // Codex 的 detail 用 "original" 这类自有取值，上游 OpenAI 视觉只认 auto/low/high，
              // 透传会让上游参数校验失败（400），故仅对这三个合法值透传，其余丢弃。
              const iu = { url: p.image_url };
              if (p.detail === "auto" || p.detail === "low" || p.detail === "high") iu.detail = p.detail;
              contentArr.push({ type: "image_url", image_url: iu });
            }
          }
          msg = { role, content: contentArr };
        } else {
          msg = { role: role === "developer" ? "system" : role, content: textParts.join("") };
        }
        if (toolCalls.length) {
          msg.tool_calls = toolCalls.map((tc) => ({
            id: tc.call_id || tc.id,
            type: "function",
            function: { name: tc.name, arguments: tc.arguments || "" },
          }));
        }
        messages.push(msg);
      } else {
        messages.push({ role, content: textOf(content) });
      }
      continue;
    }
    if (type === "function_call") {
      const prev = messages[messages.length - 1];
      if (prev && prev.role === "assistant" && prev.content === "") {
        prev.tool_calls = prev.tool_calls || [];
        prev.tool_calls.push({ id: item.call_id || item.id, type: "function", function: { name: item.name, arguments: item.arguments || "" } });
      } else {
        messages.push({ role: "assistant", content: "", tool_calls: [{ id: item.call_id || item.id, type: "function", function: { name: item.name, arguments: item.arguments || "" } }] });
      }
      continue;
    }
    if (type === "function_call_output") {
      messages.push({ role: "tool", tool_call_id: item.call_id, content: typeof item.output === "string" ? item.output : JSON.stringify(item.output) });
      continue;
    }
    // Codex 桌面端把 custom 工具（如 exec）的历史调用/结果用 custom_tool_call / custom_tool_call_output 回传。
    // 上游 Chat Completions 没有 custom 概念，必须把它们映射成 assistant.tool_calls + role:"tool"，
    // 否则模型看不到「已经调用过、拿到了什么结果」，会一轮接一轮重复发起同一个调用。
    if (type === "custom_tool_call") {
      const name = item.name || "exec";
      const callId = item.call_id || item.id;
      const args = JSON.stringify({ input: item.input || "" });
      const prev = messages[messages.length - 1];
      if (prev && prev.role === "assistant") {
        prev.tool_calls = prev.tool_calls || [];
        if (!prev.content) prev.content = null;
        prev.tool_calls.push({ id: callId, type: "function", function: { name, arguments: args } });
      } else {
        messages.push({ role: "assistant", content: null, tool_calls: [{ id: callId, type: "function", function: { name, arguments: args } }] });
      }
      continue;
    }
    if (type === "custom_tool_call_output") {
      messages.push({ role: "tool", tool_call_id: item.call_id, content: typeof item.output === "string" ? item.output : textOf(item.output) || JSON.stringify(item.output) });
      continue;
    }
    if (role === "user" || role === "assistant" || role === "system") {
      messages.push({ role, content: textOf(item.content) });
      continue;
    }
    if (role === "tool") {
      messages.push({ role: "tool", tool_call_id: item.tool_call_id || item.call_id, content: textOf(item.content || item.output) });
      continue;
    }
  }
  if (!messages.length || messages[0].role !== "system") {
    messages.unshift({ role: "system", content: "You are a helpful assistant." });
  }
  return mergeAdjacentAssistants(messages);
}

// Chat Completions 要求：带 tool_calls 的 assistant 之后必须紧跟对应的 tool 消息。
// Codex 的历史里 custom_tool_call 与随后 / 之前的 assistant 文本会被拆成相邻两条 assistant，
// 直接透传会触发上游 400（11148 tool calls and tool results do not match / 11133 参数被拒）。
// 这里把相邻的 assistant 消息合并（文本拼接、tool_calls 合并），让 tool 消息紧随其后。
function mergeAdjacentAssistants(messages) {
  const out = [];
  for (const m of messages) {
    const prev = out[out.length - 1];
    if (m.role === "assistant" && prev && prev.role === "assistant") {
      if (m.tool_calls && m.tool_calls.length) {
        prev.tool_calls = (prev.tool_calls || []).concat(m.tool_calls);
      }
      if (m.content != null && m.content !== "") {
        prev.content = (prev.content == null ? "" : prev.content) + m.content;
      }
      continue;
    }
    out.push(m);
  }
  return out;
}

// Codex 发来的工具可能是三种形态：
//   1. 顶层 function: {type:"function", name:"wait", description, parameters, strict}
//   2. 顶层 custom:   {type:"custom", name:"exec", description, format}
//   3. namespace 包裹: {type:"namespace", name:"functions", tools:[ {type:"custom",name:"exec"}, {type:"function",name:"wait"} ]}
// 上游 Chat Completions 只认标准的 {type:"function", function:{name,description,parameters}}。
// 注意：Codex 的顶层 function 是扁平结构（name/parameters 直接在顶层，没有嵌套的 .function），
// 早先的 toolsToChat 直接 out.push(t) 会把这种对象原样转给上游，导致上游参数校验失败（400/11133）。
// 这里统一归一化；namespace 会被展开，名字保留（同名冲突时用 namespace 前缀兜底）。
function normalizeTool(t, nsName) {
  if (!t || typeof t !== "object") return null;
  const type = t.type;
  if (type === "function") {
    const fn = t.function && typeof t.function === "object" ? t.function : null;
    const name = fn ? fn.name : t.name;
    if (!name) return null;
    return {
      type: "function",
      function: {
        name,
        description: (fn && fn.description) || t.description || "",
        parameters: (fn && fn.parameters) || t.parameters || { type: "object", properties: {} },
      },
    };
  }
  if (type === "custom") {
    // custom 工具（如 Codex 的 exec）：上游没有 custom 概念。
    // 暴露成 function，参数就是它的 input（一段字符串），说明里带上原始描述让模型知道用法。
    const name = t.name || (t.function && t.function.name);
    if (!name) return null;
    return {
      type: "function",
      function: {
        name,
        description: (t.description || (t.function && t.function.description) || "") +
          "\n\n[bridge] 这个工具的输入是一段原始文本源码（input 参数为字符串），请放在 input 字段里。",
        parameters: {
          type: "object",
          properties: { input: { type: "string", description: "原始输入源码/文本" } },
          required: ["input"],
        },
      },
    };
  }
  if (type === "namespace") {
    const out = [];
    for (const sub of t.tools || []) {
      const n = normalizeTool(sub, nsName || t.name);
      if (n) out.push(n);
    }
    return out;
  }
  return null;
}

// deepseek-v4-pro 常把 exec 当作 shell 工具，直接把 PowerShell/cmd 命令塞进 input。
// Codex 的 exec 只接受 JS 源码，直接透传会语法错误 → 整轮停。这里自动包成 exec_command。
function coerceExecInput(raw) {
  const s = String(raw || "");
  const t = s.trim();
  if (!t) return s;
  const looksJs =
    /\btools\s*\./.test(t) || /\bawait\b/.test(t) || /\btext\s*\(/.test(t) || /\bconsole\./.test(t) ||
    /^(const|let|var|function|async)\b/.test(t) || /^\/\//.test(t) || /;\s*$/.test(t);
  if (looksJs) return s;
  // 纯 shell 命令：包成 tools.exec_command
  return `const r = await tools.exec_command({ cmd: ${JSON.stringify(t)} });\ntext(typeof r === "string" ? r : JSON.stringify(r));\n`;
}

function toolsToChat(tools) {
  const out = [];
  for (const t of tools || []) {
    const n = normalizeTool(t);
    if (!n) continue;
    if (Array.isArray(n)) out.push(...n);
    else out.push(n);
  }
  return out;
}

// ---------- DSML 工具调用解析（WorkBuddy 某些模型把工具调用输出成文本） ----------
// deepseek-v4.1-flash-sg 等模型不输出标准 function_call，而是输出如下文本标记：
//   <｜｜DSML｜｜ calls>
//     <｜｜DSML｜｜ invoke name="exec_command">
//       <｜｜DSML｜｜ parameter name="cmd" string="true">...</｜｜DSML｜｜ parameter>
//     </｜｜DSML｜｜ invoke>
//   </｜｜DSML｜｜ calls>
// 实测发现定界符数量不固定：多数会话用双全角竖线「｜｜」，部分会话用单「｜」。
// 因此统一用「1 个或多个全角竖线（U+FF5C）」的正则兼容所有情况。
// 本模块把这段文本从 output_text 流里剥离，翻译成 Codex 的 custom_tool_call（name=exec）。

// 从标签属性串里取 name（兼容双引号/单引号/无引号、属性顺序任意、多余属性）
function attrName(attrs) {
  const m = attrs && attrs.match(/\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i);
  if (!m) return "";
  return m[1] ?? m[2] ?? m[3] ?? "";
}

// 解析单个 DSML 块为 [{name, args}]
// 实测模型输出的属性写法不稳定：顺序会变、可能加 string="true"、可能用单引号、可能无引号。
// 旧写法把 name="..." 钉死在 invoke/parameter 的第一个属性上，一旦换写法就返回空数组，
// 调用被静默丢弃 → 用户看到「说一句就停」。这里改为先取整段属性，再宽松提取 name。
// Global g/hy4flash-free 输出的新工具标记（ASCII + 随机 hex id，而非全角竖线 DSML）：
//   <tool_calls:HEX>
//     <tool_call:HEX>exec
//       <arg_key:HEX>input</arg_key:HEX>
//       <arg_value:HEX>JS 源码</arg_value:HEX>
//     </tool_call:HEX>
//   </tool_calls>
// 外层闭标签无 HEX，其余标签带随机 HEX。解析成 [{name, args}] 供现有 exec 通道使用。
function parseToolCallMarkup(body) {
  const calls = [];
  const callRe = /<tool_call(?::[0-9a-fA-F]+)?\s*>([\s\S]*?)<\/tool_call(?::[0-9a-fA-F]+)?\s*>/gi;
  let cm;
  while ((cm = callRe.exec(body)) !== null) {
    const inner = cm[1];
    const nameM = inner.match(/^\s*([^<\s][^<]*?)\s*</);
    const name = nameM ? nameM[1].trim() : "";
    if (!name) continue;
    const args = {};
    const keyRe = /<arg_key(?::[0-9a-fA-F]+)?\s*>([\s\S]*?)<\/arg_key(?::[0-9a-fA-F]+)?\s*>/gi;
    const valRe = /<arg_value(?::[0-9a-fA-F]+)?\s*>([\s\S]*?)<\/arg_value(?::[0-9a-fA-F]+)?\s*>/gi;
    const keys = [], vals = [];
    let km, vm;
    while ((km = keyRe.exec(inner)) !== null) keys.push(km[1]);
    while ((vm = valRe.exec(inner)) !== null) vals.push(vm[1]);
    keys.forEach((k, i) => { if (k && i < vals.length) args[k.trim()] = vals[i]; });
    calls.push({ name, args });
  }
  return calls;
}

function parseDsmlBlock(block) {
  const calls = [];
  if (typeof block !== "string" || !block) return calls;
  const body = block.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  // 新格式 tool_calls 优先（不含全角竖线，下面的 DSML 正则不会命中）
  const tcCalls = parseToolCallMarkup(body);
  if (tcCalls.length) return tcCalls;
  const invokeRe = /<\uFF5C+\s*DSML\s*\uFF5C+\s*invoke\b([^>]*)>([\s\S]*?)<\/\uFF5C+\s*DSML\s*\uFF5C+\s*invoke\s*>/gi;
  const paramRe = /<\uFF5C+\s*DSML\s*\uFF5C+\s*parameter\b([^>]*)>([\s\S]*?)<\/\uFF5C+\s*DSML\s*\uFF5C+\s*parameter\s*>/gi;
  const collectParams = (inner) => {
    const args = {};
    let pm;
    paramRe.lastIndex = 0;
    while ((pm = paramRe.exec(inner)) !== null) {
      const pname = attrName(pm[1]);
      if (pname) args[pname] = pm[2];
    }
    return args;
  };
  let m;
  while ((m = invokeRe.exec(body)) !== null) {
    const name = attrName(m[1]);
    if (!name) continue;
    calls.push({ name, args: collectParams(m[2]) });
  }
  if (calls.length) return calls;

  // 降级：上游流被截断时（模型输出到一半就结束），invoke / parameter 可能缺少闭合标签。
  // 旧逻辑此时返回空数组 → 整个工具调用丢失，表现为「说一句话就停」。
  // 这里按「从头吃到块尾」把残缺块解析出来，尽量保住调用。
  const openInvoke = /<\uFF5C+\s*DSML\s*\uFF5C+\s*invoke\b([^>]*)>/i.exec(body);
  if (!openInvoke) return calls;
  const name = attrName(openInvoke[1]);
  if (!name) return calls;
  const inner = body.slice(openInvoke.index + openInvoke[0].length);
  const args = {};
  const pOpen = /<\uFF5C+\s*DSML\s*\uFF5C+\s*parameter\b([^>]*)>/gi;
  let pm;
  while ((pm = pOpen.exec(inner)) !== null) {
    const pname = attrName(pm[1]);
    if (!pname) continue;
    const rest = inner.slice(pm.index + pm[0].length);
    // 到下一个 parameter 开标签 / 任意 </...> 闭标签 / 块尾 为止
    const closeRe = /<\/\uFF5C+\s*DSML\s*\uFF5C+\s*(?:parameter|invoke|calls)\s*>|<\uFF5C+\s*DSML\s*\uFF5C+\s*parameter\b/i;
    const cm = closeRe.exec(rest);
    args[pname] = cm ? rest.slice(0, cm.index) : rest;
  }
  calls.push({ name, args });
  return calls;
}

// 把 DSML 工具调用翻译成 Codex custom 工具 exec 的 JS input
// 单个 invoke：await tools.X({...})；多个 invoke：Promise.all([...])
// DSML 里的工具名（如 exec_command）是 Codex custom 工具 exec 内部的嵌套工具，
// 所以翻译成 custom_tool_call name=exec，JS 里用 tools.<name>({...}) 调用。
// 特例：模型偶尔会直接调 `exec`（参数 input=一段 JS 源码），此时不能再套 tools.exec(...)，
// 直接把 input 当 JS 源码透传（否则会得到 TypeError: tools.exec is not a function）。
function dsmlToExecInput(calls) {
  // 单个 exec 调用：直接透传它的 input
  if (calls.length === 1 && calls[0].name === "exec") {
    const src = calls[0].args && calls[0].args.input;
    if (typeof src === "string" && src.trim()) return coerceExecInput(src);
    // 12-20 失败轮 deepseek-v4-pro 把 exec 当 shell 工具用（name="exec" + parameter cmd），
    // 但 exec 的嵌套工具才是 exec_command。映射过去，否则 tools.exec 不是函数。
    const cmd = calls[0].args && calls[0].args.cmd;
    if (typeof cmd === "string" && cmd.trim()) {
      const rest = { ...calls[0].args }; delete rest.cmd;
      const extras = Object.keys(rest).length ? ", ..." + JSON.stringify(rest) : "";
      return `const r = await tools.exec_command({ cmd: ${JSON.stringify(cmd)}${extras} });\ntext(typeof r === "string" ? r : JSON.stringify(r));\n`;
    }
  }
  if (calls.length === 1) {
    const c = calls[0];
    const props = Object.entries(c.args)
      .map(([k, v]) => `    ${k}: ${JSON.stringify(v)}`)
      .join(",\n");
    return `const r = await tools.${c.name}({\n${props}\n});\ntext(JSON.stringify(r));\n`;
  }
  const parts = calls
    .map((c) => {
      if (c.name === "exec" && c.args && typeof c.args.input === "string") return c.args.input;
      const props = Object.entries(c.args)
        .map(([k, v]) => `    ${k}: ${JSON.stringify(v)}`)
        .join(",\n");
      return `  tools.${c.name}({\n${props}\n  })`;
    })
    .join(",\n");
  return `const r = await Promise.all([\n${parts}\n]);\ntext(JSON.stringify(r));\n`;
}

// 流式 DSML 剥离器：把 output_text 流里的 DSML 块与纯文本分离开，
// 返回的纯文本可安全透传给 Codex 作为 output_text，DSML 块累积到 blocks。
// 采用状态机（IN_TEXT / PENDING / IN_BLOCK），正确处理跨 chunk 的多行块。
// 实测模型会输出大小写变体（dsml / DSML），标签名统一忽略大小写；
// 开标签可能带属性（<｜dsml｜ calls string="true">），闭标签也可能有空白差异。
// 标签名实测有两种：`calls`（旧）和 `tool_calls`（12-20 失败轮 deepseek-v4-pro 首次出现）。
// 旧正则只认 calls，遇到 tool_calls 整块不匹配 → 被当普通正文漏给 Codex → 说一句就停。
// hy4flash-free 会把 think 闭合标签（</think:HEX>）泄漏到正文 content 里，
// 且把思考文本也一起吐出来。这里把这些标签清掉，避免 UI 显示原始标记。
const THINK_TAG_RE = /<\/?(?:think|thinking|thought)(?::[0-9a-fA-F]+)?\s*>/gi;
function stripThinkTags(s) {
  return typeof s === "string" ? s.replace(THINK_TAG_RE, "") : s;
}
// 正文中是否出现了 think 标签残留（续写判据的强信号：模型把思考当正文吐了）。
function hasThinkLeak(s) {
  THINK_TAG_RE.lastIndex = 0;
  return THINK_TAG_RE.test(s || "");
}
// 正文是「打算做什么」的意图声明，而非已经完成的最终答复。
// agent 场景里，如果模型真要执行，会直接发 tool_call；只写「我先…再…」就是空转。
function isIntentOnlyText(t) {
  const s = String(t || "").trim();
  if (!s || s.length > 600) return false;
  if (/```/.test(s)) return false; // 有代码块 = 实质内容
  return /^(?:我(?:先|来|将|会|现在|需要|打算|准备|接着|然后)|接下来(?:我)?|下一步(?:我)?|让我|现在(?:我)?(?:就|先))/.test(s) ||
    /(?:我先|接下来|下一步|我会|我将).{0,100}(?:再|然后|接着|下一步)/.test(s);
}

const DSML_OPEN_TAG_RE = /^(?:<\uFF5C+\s*DSML\s*\uFF5C+\s*(?:tool_|function_)?calls?\b[^>]*>|<tool_calls(?::[0-9a-fA-F]+)?\s*>)/i;
const DSML_CLOSE_TAG_RE = /(?:<\/\uFF5C+\s*DSML\s*\uFF5C+\s*(?:tool_|function_)?calls?\s*>|<\/tool_calls\s*>)/i;
const DSML_ANY_OPEN_RE = /(?:<\uFF5C+\s*DSML\s*\uFF5C+\s*(?:tool_|function_)?calls?\b|<tool_calls(?::[0-9a-fA-F]+)?\s*>)/i;

class DsmlStripper {
  constructor() {
    this.buf = "";
    this.blocks = [];
    this.state = "IN_TEXT";
    this.thinkLeak = false;
  }
  // 喂入一个文本 chunk，返回应透传的纯文本（不含 DSML 块）
  feed(chunk) {
    this.buf += chunk;
    // 在累积 buffer 上清理 think 标签：标签可能被切成多个 chunk 逐块 feed，
    // 只有累积后才完整，逐 chunk replace 匹配不到（会泄漏 </think:HEX> 到 UI）。
    const beforeThink = this.buf.length;
    this.buf = this.buf.replace(THINK_TAG_RE, "");
    if (this.buf.length !== beforeThink) this.thinkLeak = true; // 长度变短 = 清掉了 think 标签
    let out = "";
    while (true) {
      if (this.state === "IN_TEXT") {
        const lt = this.buf.indexOf("<");
        if (lt < 0) { out += this.buf; this.buf = ""; return out; }
        out += this.buf.slice(0, lt);
        this.buf = this.buf.slice(lt);
        this.state = "PENDING";
      } else if (this.state === "PENDING") {
        const om = this.buf.match(DSML_OPEN_TAG_RE);
        if (om) {
          this.state = "IN_BLOCK";
          // 继续循环，让 IN_BLOCK 检查闭合
        } else if (this.buf.startsWith("<\uFF5C") ||
                   "<tool_calls>".startsWith(this.buf.toLowerCase()) ||
                   /^<tool_calls:[0-9a-fA-F]*$/i.test(this.buf) ||
                   "</think".startsWith(this.buf.toLowerCase()) ||
                   "<think".startsWith(this.buf.toLowerCase()) ||
                   /^<\/?think(?::[0-9a-fA-F]*)?$/i.test(this.buf)) {
          // buf 是 DSML / <tool_calls> / think 标签的任意前缀（可能被 chunk 切断）：等待更多，
          // 别把开头的 '<' 当普通文本透传，否则后续拼不成完整标签、think 标记会泄漏到 UI。
          return out;
        } else {
          // 不是 DSML 开标签：透传第一个字符，回到 IN_TEXT
          out += this.buf[0];
          this.buf = this.buf.slice(1);
          this.state = "IN_TEXT";
        }
      } else if (this.state === "IN_BLOCK") {
        const cm = this.buf.match(DSML_CLOSE_TAG_RE);
        if (cm) {
          const end = cm.index + cm[0].length;
          const block = this.buf.slice(0, end);
          this.blocks.push(block);
          this.buf = this.buf.slice(end);
          this.state = "IN_TEXT";
          // 继续循环处理块后的文本
        } else {
          // 块未闭合，继续累积
          return out;
        }
      }
    }
  }
  // 流结束：把剩余缓冲返回。若缓冲里其实还有没闭合的 DSML 块（上游流被截断等），
  // 把它也当块收走，别把原始标记当成正文显示给用户。
  flush() {
    const t = this.buf;
    this.buf = "";
    if (DSML_ANY_OPEN_RE.test(t)) {
      this.blocks.push(t);
      return "";
    }
    return t;
  }
}

// ---------- Chat SSE -> Responses SSE 翻译 ----------
function newRespId() { return "resp_" + randomUUID().replace(/-/g, ""); }
function newMsgId() { return "msg_" + randomUUID().replace(/-/g, ""); }
function newCallId() { return "call_" + randomUUID().replace(/-/g, ""); }

function sse(res, obj) {
  res.write(`event: ${obj.type}\n`);
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function buildResponseCompleted(respId, outputSlots, usage) {
  const output = (outputSlots || []).filter(Boolean);
  return {
    id: respId,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    output,
    usage: usage || { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  };
}

class ToolCallAccum {
  constructor() { this.calls = []; }
  apply(deltaToolCalls) {
    for (const d of deltaToolCalls || []) {
      const idx = d.index ?? 0;
      while (this.calls.length <= idx) this.calls.push({ id: "", name: "", arguments: "" });
      const c = this.calls[idx];
      // 上游形状不统一：标准是 d.function.name/arguments，个别响应把 name/arguments 放在
      // 顶层（或 call_id 代替 id）。两种都接住，避免整条调用因取不到 name 被 completed 过滤掉。
      if (d.id || d.call_id) c.id = d.id || d.call_id;
      const name = (d.function && d.function.name) || d.name || "";
      const args = (d.function && d.function.arguments) || d.arguments || "";
      if (name) c.name += name;
      if (args) c.arguments += args;
    }
  }
  get completed() {
    // 只有 name 就说明上游确实发起了调用；id 缺失时补一个随机 call_id，
    // 否则整条工具调用会被静默丢掉，表现为「模型说了一句话就停、不执行工具」。
    return this.calls.filter((c) => c.name).map((c) => ({ id: c.id || newCallId(), name: c.name, arguments: c.arguments }));
  }
}

// ---------- 官方模型透传（o/<model>） ----------
function loadOfficialAuth() {
  const a = JSON.parse(readFileSync(AUTH_FILE, "utf8"));
  const t = a.tokens || {};
  if (!t.access_token) throw new Error("auth.json has no access_token");
  return { accessToken: t.access_token, accountId: t.account_id || "" };
}

// 建立到 host:port 的 TLS 隧道：
//   - 配置了 OFFICIAL_PROXY → 走 HTTP CONNECT 代理
//   - 未配置 → 直连（不依赖代理的环境下也能用）
function connectViaProxy(proxyUrl, host, port) {
  if (!proxyUrl) {
    return new Promise((resolve, reject) => {
      const t = tls.connect({ host, port, servername: host });
      t.once("secureConnect", () => resolve(t));
      t.once("error", reject);
    });
  }
  return new Promise((resolve, reject) => {
    const u = new URL(proxyUrl);
    const sock = net.connect(Number(u.port || 80), u.hostname);
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const i = buf.indexOf("\r\n\r\n");
      if (i < 0) return;
      const head = buf.slice(0, i).toString();
      if (!/^HTTP\/1\.[01] 200/.test(head)) {
        sock.destroy();
        reject(new Error("proxy CONNECT failed: " + head.split("\r\n")[0]));
        return;
      }
      sock.removeListener("data", onData);
      const leftover = buf.slice(i + 4);
      if (leftover.length) sock.unshift(leftover);
      const t = tls.connect({ socket: sock, servername: host });
      t.once("secureConnect", () => resolve(t));
      t.once("error", reject);
    };
    sock.on("connect", () => sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`));
    sock.on("data", onData);
    sock.on("error", reject);
  });
}

const officialAgent = new https.Agent({ keepAlive: false });
officialAgent.createConnection = (opts, cb) => {
  const host = opts.host || "chatgpt.com";
  connectViaProxy(OFFICIAL_PROXY, host, Number(opts.port || 443)).then(
    (s) => cb(null, s),
    (e) => cb(e)
  );
};

// 刷新官方 token（OAuth refresh_token），成功后写回 auth.json（Codex 也用这份文件）
async function refreshOfficialToken() {
  const agent = new https.Agent({ keepAlive: false });
  agent.createConnection = (opts, cb) => {
    connectViaProxy(OFFICIAL_PROXY, opts.host || "auth.openai.com", 443).then(
      (s) => cb(null, s),
      (e) => cb(e)
    );
  };
  const authPath = AUTH_FILE;
  const a = JSON.parse(readFileSync(authPath, "utf8"));
  const rt = a.tokens && a.tokens.refresh_token;
  if (!rt) throw new Error("no refresh_token");
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: rt,
    client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
    scope: "openid profile email",
  }).toString();
  const j = await new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: "auth.openai.com",
        path: "/oauth/token",
        method: "POST",
        agent,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": Buffer.byteLength(form),
          "User-Agent": "codex_cli_rs/0.178.0",
        },
      },
      (r) => {
        let b = "";
        r.on("data", (d) => (b += d));
        r.on("end", () => {
          if (r.statusCode !== 200) return reject(new Error(`oauth ${r.statusCode}: ${b.slice(0, 200)}`));
          try {
            resolve(JSON.parse(b));
          } catch {
            reject(new Error("oauth bad json"));
          }
        });
      }
    );
    req.on("error", reject);
    req.end(form);
  });
  if (!j.access_token) throw new Error("refresh returned no access_token");
  a.tokens.access_token = j.access_token;
  if (j.refresh_token) a.tokens.refresh_token = j.refresh_token;
  if (j.id_token) a.tokens.id_token = j.id_token;
  a.last_refresh = new Date().toISOString();
  writeFileSync(authPath, JSON.stringify(a, null, 2), "utf8");
  return { accessToken: j.access_token, accountId: a.tokens.account_id || "" };
}

// 从 WorkBuddy / global 模型切到官方模型时，Codex 会回放整个会话历史，其中 item 带
// 本桥生成的 msg_ / ctco_ / at_ 等 id。官方 Responses API 对每种 item 类型的 id 前缀要求
// 不同（message=msg_、reasoning=rs_、additional_tools=at_ …），逐个转换不可靠。
// store=false 下 input item 的 id 是可选的，因此直接剥掉顶层 item 的 id；call_id 保留，
// 工具调用与结果的关联不受影响。这样无论什么类型都不会因前缀不匹配被拒。
function sanitizeOfficialInput(input) {
  if (!Array.isArray(input)) return input;
  return input.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    if (item.type === "item_reference") return item; // 需要 id 引用，不能剥
    const { id, ...rest } = item;
    return rest;
  });
}

async function handleOfficialResponses(req, res, rb, realModel) {
  let auth;
  try {
    auth = loadOfficialAuth();
  } catch (e) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: `official auth: ${e.message}` } }));
    return;
  }

  // 只改 model 名（去掉 o/ 前缀），清洗历史 input 里的非 rs_ item id，其余原样透传；
  // 官方端点要求 store=false，缺省时补上。
  const cleanedInput = sanitizeOfficialInput(rb.input);
  const outBody = JSON.stringify({ ...rb, input: cleanedInput, store: false, model: realModel });

  // 发上游请求；返回 { up } 或抛错。401 时刷新 token 重试一次。
  function requestOfficial(token) {
    return new Promise((resolve, reject) => {
      const upstream = https.request(
        {
          host: "chatgpt.com",
          path: "/backend-api/codex/responses",
          method: "POST",
          headers: {
            Authorization: `Bearer ${token.accessToken}`,
            ...(token.accountId ? { "chatgpt-account-id": token.accountId } : {}),
            "Content-Type": "application/json",
            "User-Agent": "codex_cli_rs/0.178.0",
            originator: "codex_cli_rs",
            "OpenAI-Beta": "responses=experimental",
            "Content-Length": Buffer.byteLength(outBody),
          },
          agent: officialAgent,
        },
        (up) => resolve(up)
      );
      upstream.on("error", (e) => reject(e));
      // 注意：不要监听 req 的 close（请求体读完就会触发，会过早断开上游）。
      upstream.end(outBody);
    });
  }

  let up;
  try {
    up = await requestOfficial(auth);
    if (up.statusCode === 401) {
      up.resume(); // discard body
      auth = await refreshOfficialToken();
      up = await requestOfficial(auth);
    }
  } catch (e) {
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `official upstream: ${e.message}` } }));
    }
    return;
  }

  if (!res.headersSent) {
    res.writeHead(up.statusCode || 502, {
      "Content-Type": up.headers["content-type"] || "text/event-stream",
      "Cache-Control": "no-cache",
      ...(up.headers["x-request-id"] ? { "x-request-id": up.headers["x-request-id"] } : {}),
    });
  }
  up.pipe(res);
  up.on("error", () => res.end());
  res.on("close", () => up.destroy());
}

// ---------- 主转发：POST /v1/responses ----------
async function handleResponses(req, res) {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    let rb;
    try {
      rb = JSON.parse(body);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "bad json" } }));
      return;
    }
    const modelArg = rb.model || DEFAULT_MODEL;
    const { region, realModel } = resolveModel(modelArg);

    // 官方模型透传：o/gpt-6-luna、o/gpt-5.6-luna → 转发到 ChatGPT 官方 Responses 后端
    if (region === "official") {
      return handleOfficialResponses(req, res, rb, realModel);
    }

    const isMaas = region === "maas";
    let maasCandList = null;
    let c;
    if (isMaas) {
      maasCandList = maasCandidates();
      if (!maasCandList.length) {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
        sse(res, { type: "response.failed", response: { id: newRespId(), status: "failed", error: { message: "蚂蚁数科 API Key 未配置：请在控制台 Token Plan for Agent 创建 key，并运行 maas-key.ps1 add -Label 账号 -Key sk-..." } } });
        res.end();
        return;
      }
      c = maasCred(maasCandList[0]);
    } else {
      c = cred(region);
    }
    let messages = responsesInputToMessages(rb.input, rb.instructions);
    const tools = toolsToChat(rb.tools);

    // 渠道指纹 scrub（system/developer/assistant 的身份声明）— 仅 WorkBuddy 网关需要
    if (!isMaas) messages = scrubMessages(messages);

    const chatBody = { model: realModel, messages, stream: true };
    if (tools.length) {
      chatBody.tools = tools;
      const tc = rb.tool_choice;
      chatBody.tool_choice = tc === "none" ? undefined : tc && tc !== "auto" && typeof tc === "object" ? (tc.function && tc.function.name ? tc.function.name : "auto") : "auto";
      if (chatBody.tool_choice === undefined) delete chatBody.tool_choice;
    }
    if (rb.reasoning && rb.reasoning.effort) chatBody.reasoning_effort = rb.reasoning.effort;
    if (rb.max_output_tokens) chatBody.max_tokens = rb.max_output_tokens;
    if (rb.temperature != null) chatBody.temperature = rb.temperature;

    // 可选调试：WB2CODEX_DEBUG=1 时把上游请求体落到文件，供排查 400/参数被拒等上游错误
    if (process.env.WB2CODEX_DEBUG) {
      try {
        const d = process.env.WB2CODEX_DEBUG_DIR || BRIDGE_DIR;
        writeFileSync(join(d, `_debug-req-${Date.now()}.json`), JSON.stringify(chatBody, null, 1));
      } catch {}
    }

    const respId = newRespId();
    // 调试模式下把上游原始 SSE 逐行落盘，出现「说一句就停」时可直接对照上游到底返回了什么。
    const debugSseFile = process.env.WB2CODEX_DEBUG
      ? join(process.env.WB2CODEX_DEBUG_DIR || BRIDGE_DIR, `_debug-sse-${Date.now()}.txt`)
      : "";
    const outItemId = newMsgId();
    let emittedItem = false;
    let textAcc = "";
    let reasoningAcc = "";
    let finishReason = "";
    const outputSlots = []; // output_index -> 最终 item；Codex 要求 output_index 严格等于当前 output.length
    let toolAcc = new ToolCallAccum();
    let usage = null;
    let dsmlStripper = new DsmlStripper();
    const dsmlCalls = []; // 解析出的 DSML 工具调用（翻译成 custom_tool_call）

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    sse(res, { type: "response.created", response: { id: respId, object: "response", status: "in_progress", output: [] } });

    // 带重试的上游请求（扛住境外节点连接抖动）
    async function sendUpstream(overrideBody) {
      const url = isMaas ? `${MAAS_BASE}/chat/completions` : `${chatBase(c)}/v2/chat/completions`;
      const hdrs = isMaas
        ? { "Content-Type": "application/json", Accept: "text/event-stream", Authorization: `Bearer ${c.accessToken}` }
        : chatHeaders(c, { Authorization: `Bearer ${c.accessToken}` });
      const bd = overrideBody || JSON.stringify(chatBody);
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          return await fetch(url, {
            method: "POST",
            headers: hdrs,
            body: bd,
            signal: AbortSignal.timeout(60000),
          });
        } catch (e) {
          if (attempt === 3) throw e;
          await new Promise((r) => setTimeout(r, 800 * attempt));
        }
      }
    }

    let upstream;
    try {
      upstream = await sendUpstream();
    } catch (e) {
      sse(res, { type: "response.failed", response: { id: respId, status: "failed", error: { message: String(e) } } });
      res.end();
      return;
    }

    if (isMaas) {
      // 多账号 failover：当前 key 失效或额度用尽时，换下一个账号 key 重试
      let ci = 1;
      while (!upstream.ok) {
        const errText = (await upstream.text()).slice(0, 500);
        const retriable = shouldFailoverMaas(upstream.status, errText);
        if (!retriable || ci >= maasCandList.length) {
          const msg = retriable && maasCandList.length > 1
            ? `蚂蚁数科所有账号 key 都不可用（可能 Credit 已用尽或登录失效）：${errText}`
            : `upstream ${upstream.status}: ${errText}`;
          sse(res, { type: "response.failed", response: { id: respId, status: "failed", error: { message: msg } } });
          res.end();
          return;
        }
        const next = maasCandList[ci++];
        c = maasCred(next);
        try {
          upstream = await sendUpstream();
        } catch (e) {
          upstream = { ok: false, status: 0, text: async () => String(e) };
        }
      }
      saveMaasActive(c.label);
    } else if (upstream.status === 401) {
      try {
        await refreshToken(c);
        upstream = await sendUpstream();
      } catch {}
    }

    // 上游返回 11128 时，用中性请求头重试一次
    if (!isMaas && !upstream.ok) {
      const errText = (await upstream.text()).slice(0, 500);
      if (upstream.status === 400 && errText.includes("11128")) {
        const retryBody = JSON.parse(JSON.stringify(chatBody));
        retryBody.messages = forceNeutralHead(retryBody.messages);
        const retry = await sendUpstream(JSON.stringify(retryBody));
        if (retry.ok) {
          upstream = retry;
        } else {
          const errText2 = (await retry.text()).slice(0, 500);
          sse(res, { type: "response.failed", response: { id: respId, status: "failed", error: { message: `upstream ${retry.status}: ${errText2}` } } });
          res.end();
          return;
        }
      } else {
        sse(res, { type: "response.failed", response: { id: respId, status: "failed", error: { message: `upstream ${upstream.status}: ${errText}` } } });
        res.end();
        return;
      }
    }

    const decoder = new TextDecoder();
    const reader = upstream.body.getReader();
    let buf = "";

    // Codex 的 SSE reducer 要求 output_index 严格等于当前 output.length（否则报
    // "Duplicate response output index" / "missing output at index"），也不能对
    // content 数组直接 delta 而不先挂 content_part。这里按真实发出顺序动态分配索引。
    let msgIndex = -1;
    let reasoningIdx = -1;
    let reasoningItemId = "";
    let reasoningReportedLen = 0;
    const emitReasoningIfNeeded = () => {
      // reasoning item 一旦打开就保持到流结束，期间新到的 reasoning_content 继续追加 delta。
      if (!reasoningAcc) return;
      if (reasoningIdx < 0) {
        reasoningIdx = outputSlots.length;
        reasoningItemId = newMsgId();
        sse(res, { type: "response.output_item.added", output_index: reasoningIdx, item: { id: reasoningItemId, type: "reasoning", status: "in_progress", summary: [] } });
        sse(res, { type: "response.reasoning_summary_part.added", item_id: reasoningItemId, output_index: reasoningIdx, summary_index: 0, part: { type: "summary_text", text: "" } });
        outputSlots.push({ id: reasoningItemId, type: "reasoning", status: "in_progress", summary: [] });
      }
      if (reasoningAcc.length > reasoningReportedLen) {
        const delta = reasoningAcc.slice(reasoningReportedLen);
        reasoningReportedLen = reasoningAcc.length;
        sse(res, { type: "response.reasoning_summary_text.delta", item_id: reasoningItemId, output_index: reasoningIdx, summary_index: 0, delta });
      }
    };
    const closeReasoningIfNeeded = () => {
      if (reasoningIdx < 0) return;
      emitReasoningIfNeeded();
      sse(res, { type: "response.reasoning_summary_text.done", item_id: reasoningItemId, output_index: reasoningIdx, summary_index: 0, text: reasoningAcc });
      sse(res, { type: "response.reasoning_summary_part.done", item_id: reasoningItemId, output_index: reasoningIdx, summary_index: 0, part: { type: "summary_text", text: reasoningAcc } });
      const rItem = { id: reasoningItemId, type: "reasoning", status: "completed", summary: [{ type: "summary_text", text: reasoningAcc }] };
      sse(res, { type: "response.output_item.done", output_index: reasoningIdx, item: rItem });
      outputSlots[reasoningIdx] = rItem;
      reasoningIdx = -1; // 标记已关闭，避免重复 done
      reasoningAcc = ""; // 防止收尾再次进入
    };
    const emitItemIfNeeded = () => {
      if (emittedItem) return;
      emitReasoningIfNeeded();
      emittedItem = true;
      msgIndex = outputSlots.length;
      sse(res, { type: "response.output_item.added", output_index: msgIndex, item: { id: outItemId, type: "message", status: "in_progress", role: "assistant", content: [] } });
      sse(res, { type: "response.content_part.added", item_id: outItemId, output_index: msgIndex, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
      // 占位：让后续工具调用的 output_index = outputSlots.length 接在 message 之后，不撞索引。
      outputSlots.push({ id: outItemId, type: "message", role: "assistant", status: "in_progress", content: [] });
    };

    // 把「读上游流」封装成可重入函数：空响应时在什么都没发出去的前提下重试一次。
    const pump = async (rdr) => {
      while (true) {
        const { done, value } = await rdr.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          let line = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          let chunk;
          try { chunk = JSON.parse(payload); } catch {
            // 单条 SSE JSON 解析失败会丢掉整条 chunk（可能整段 tool_calls 都在里面）。
            // 不能静默：留现场便于回查上游是否发了坏数据。
            writeAnomaly("sse-bad-json", { respId, head: payload.slice(0, 300) });
            continue;
          }
          if (process.env.WB2CODEX_DEBUG && debugSseFile) {
            try { appendFileSync(debugSseFile, payload + "\n"); } catch {}
          }
          if (chunk.usage) {
            const u = chunk.usage;
            const inTok = u.prompt_tokens || u.input_tokens || 0;
            const outTok = u.completion_tokens || u.output_tokens || 0;
            // WorkBuddy 把缓存命中放在 prompt_cache_hit_tokens（部分账号还会给
            // prompt_tokens_details.cached_tokens）；reasoning 在
            // completion_tokens_details.reasoning_tokens。Codex 只认 Responses 的
            // input_tokens_details.cached_tokens / output_tokens_details.reasoning_tokens，
            // 不转换的话 UI 里缓存命中率、思考 token 永远显示 0。
            const cached = u.prompt_cache_hit_tokens || u.prompt_tokens_details?.cached_tokens || u.cache_read_input_tokens || 0;
            const reasoningTok = u.completion_tokens_details?.reasoning_tokens || u.completion_thinking_tokens || 0;
            usage = {
              input_tokens: inTok,
              output_tokens: outTok,
              total_tokens: u.total_tokens || inTok + outTok,
              input_tokens_details: { cached_tokens: cached },
              output_tokens_details: { reasoning_tokens: reasoningTok },
            };
          }
          const choice = (chunk.choices || [])[0];
          if (!choice) continue;
          if (choice.finish_reason) finishReason = choice.finish_reason;
          const delta = choice.delta || {};
          // 上游在 reasoning_effort=high 下会先大段输出 reasoning_content（实测 1.8k~2.6k 字符）。
          // 以前完全丢弃：Codex 侧 reasoning_output_tokens=0、思考过程空白。这里采集起来，
          // 流结束后作为 responses 的 reasoning item 发出（summary 形式，Codex UI 可展示）。
          if (delta.reasoning_content) {
            reasoningAcc += delta.reasoning_content;
            emitReasoningIfNeeded(); // 先发 delta，避免流结束才补发一大坨
          }
          // 老式 function_call（单数）兼容：部分上游只在 finish 时给 function_call。
          // 若给了非空 name，转成一次工具调用，避免被当成「空回复」静默丢弃。
          if (delta.function_call && delta.function_call.name) {
            toolAcc.apply([{ index: 0, id: newCallId(), type: "function", function: { name: delta.function_call.name, arguments: delta.function_call.arguments || "" } }]);
          }
          const textDelta = delta.content || "";
          if (textDelta) {
            // 先剥离 DSML 块，再在累积 buffer 上清掉泄漏的 think 标签（thinkLeak 标志在 feed 内记录）
            const clean = dsmlStripper.feed(textDelta);
            if (clean) {
              emitItemIfNeeded();
              textAcc += clean;
              sse(res, { type: "response.output_text.delta", item_id: outItemId, output_index: msgIndex, content_index: 0, delta: clean });
            }
            // 把新剥离出的 DSML 块翻译成工具调用
            while (dsmlStripper.blocks.length) {
              const block = dsmlStripper.blocks.shift();
              const calls = parseDsmlBlock(block);
              if (!calls.length) {
                // 块被剥掉了却一个调用都没解析出来：绝不能静默丢，必须留现场。
                writeAnomaly("dsml-block-unparsed", { respId, blockHead: block.slice(0, 500) });
              }
              for (const c of calls) dsmlCalls.push(c);
            }
          }
          if (delta.tool_calls) {
            // 工具调用在流末尾统一发 item；这里不提前建空 message，否则会多出一个
            // 0 字符的 message 并把后面的 reasoning 挤到它后面。
            toolAcc.apply(delta.tool_calls);
          }
        }
      }
    };

    try {
      await pump(reader);
      // 上游偶发返回「有 output_tokens、但无 content、无 tool_calls、无 reasoning」的
      // 空响应（12-18 失败轮实测 output_tokens=338）。此时桥若照常发 completed，
      // Codex 收到空 message 就 task_complete，表现就是「说一句/不说就停」。
      // 这里在尚未向 Codex 发出任何内容的前提下，重跑一次上游请求。
      if (!textAcc && !toolAcc.completed.length && !dsmlCalls.length && !reasoningAcc) {
        writeAnomaly("empty-upstream-retry", { respId, finishReason, usage });
        try {
          const retryUp = await sendUpstream();
          if (retryUp.ok && retryUp.body) {
            const rdr2 = retryUp.body.getReader();
            buf = "";
            finishReason = "";
            await pump(rdr2);
          }
        } catch (e2) {
          writeAnomaly("empty-upstream-retry-failed", { respId, error: String(e2) });
        }
      }
    } catch (e) {
      sse(res, { type: "response.failed", response: { id: respId, status: "failed", error: { message: String(e) } } });
      res.end();
      return;
    }

    emitReasoningIfNeeded();

    // 流结束后 flush 残留文本（含可能的最后一个 DSML 块）。
    // 关键：flush() 若把「未闭合的 DSML 块」收进了 blocks，会返回空字符串。
    // 旧写法把 blocks 处理循环包在 if (flushClean) 里 → 未闭合块被静默丢弃，
    // 表现为 1600 token 的回复只剩一句正文就停。这里无论 flush 返回什么都必须 drain blocks。
    const flushClean = dsmlStripper.flush();
    while (dsmlStripper.blocks.length) {
      const block = dsmlStripper.blocks.shift();
      const cs = parseDsmlBlock(block);
      if (!cs.length) writeAnomaly("dsml-block-unparsed", { respId, blockHead: block.slice(0, 500), phase: "flush" });
      for (const c of cs) dsmlCalls.push(c);
    }
    if (flushClean) {
      emitItemIfNeeded();
      textAcc += flushClean;
      sse(res, { type: "response.output_text.delta", item_id: outItemId, output_index: msgIndex, content_index: 0, delta: flushClean });
    }

    const hadReasoning = !!reasoningAcc;
    // 先关闭 reasoning item，再发工具调用：Codex 要求 output item 的索引顺序稳定，
    // 已打开的 item 必须先 done，后续 item 才能接着分配 index。
    closeReasoningIfNeeded();

    // ---------- 漏发检测：模型说了一句就停 ----------
    // 实测（12-19 17:40 失败轮 resp_a84618b6）上游会偶发返回 finish=stop、
    // reasoning 正常、正文只有一句、但 usage 显示还有几百 token 没出现——
    // 这些 token 本该是一次 tool_calls。上游没发，桥不能就这么结束一轮，
    // 否则用户看到「说一句就停」。
    // 判定：无 tool_calls/DSML、finish=stop、且 (output_tokens - reasoning_tokens)
    // 明显超过正文应有的 token（用字符数估算），即认定有内容缺失。
    const estTokens = (s) => {
      let n = 0;
      for (const ch of s) n += ch.codePointAt(0) > 0x2E80 ? 0.9 : 0.28;
      return Math.ceil(n);
    };
    let missingTok = 0;
    const rtTok = (usage && usage.output_tokens_details && usage.output_tokens_details.reasoning_tokens) || 0;
    if (usage) {
      const vis = (usage.output_tokens || 0) - rtTok;
      missingTok = vis - estTokens(textAcc);
    }
    const noCalls = !toolAcc.completed.length && !dsmlCalls.length;
    // 「模型说了就停」统一检测。任何"没发出工具调用就结束"的情况，只要有下面任一信号，
    // 都不该让 Codex 直接 task_complete，而要续写把真正的工具调用逼出来：
    //   A. 只有 reasoning / 空正文                       → Codex 看不到任何输出
    //   B. 短正文 + reasoning + usage 显示 token 漏发      → 上游漏发了 tool_calls
    //   C. 正文出现 think 标签残留                        → hy4flash 把思考当正文吐了
    //   D. 正文是「我先…再…」这种意图声明，没实质结果       → 光说不做
    // 统一续写：把已发出的正文作为 assistant 消息追加到上游对话再请求一次，
    // 续写出的内容并入同一个 message item，新工具调用在收尾时一起发出。
    const rawText = textAcc; // think 标签已在 feed 的累积 buffer 上清理
    const thinkLeak = dsmlStripper.thinkLeak;
    const intentOnly = isIntentOnlyText(rawText);
    const needsContinuation =
      noCalls && (
        rawText.trim().length === 0 ||
        (hadReasoning && rtTok > 0 && rawText.length < 400 && missingTok > 150) ||
        thinkLeak ||
        (intentOnly && hadReasoning)
      );
    if (needsContinuation) {
      writeAnomaly("missing-toolcall-continuation", { respId, finishReason, usage, textLen: rawText.length, missingTok, emptyText: rawText.trim().length === 0, thinkLeak, intentOnly });
      closeReasoningIfNeeded();
      const origToolChoice = chatBody.tool_choice;
      const segText = textAcc;
      // 「光说不做」类（空正文 / think 泄漏 / 意图声明）不能把被污染的正文当最终答案喂回去，
      // 否则上游以为已经回答完。改成追加续写指令 + 强制 tool_choice，逼模型发出真正的调用。
      const forceTool = segText.trim().length === 0 || thinkLeak || intentOnly;
      if (segText.trim() && !forceTool) {
        chatBody.messages = [...chatBody.messages, { role: "assistant", content: segText }];
      } else {
        chatBody.messages = [...chatBody.messages, { role: "user", content: "继续完成任务：不要只输出思考或声明要做什么，直接调用工具执行。" }];
        if (Array.isArray(chatBody.tools) && chatBody.tools.length) chatBody.tool_choice = "required";
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const beforeLen = textAcc.length;
        try {
          // 把上一段打开的 reasoning item 收口，再重置状态；否则新一段会覆盖它的索引，
          // 在 completed.output 里留下重复/0 长度的 reasoning，甚至挤掉后面的 item。
          closeReasoningIfNeeded();
          const cont = await sendUpstream();
          if (!cont.ok || !cont.body) { writeAnomaly("continuation-http-failed", { respId, status: cont.status }); break; }
          buf = "";
          finishReason = "";
          reasoningAcc = "";
          reasoningReportedLen = 0;
          reasoningIdx = -1;
          reasoningItemId = "";
          toolAcc = new ToolCallAccum();
          dsmlCalls.length = 0;
          dsmlStripper = new DsmlStripper();
          await pump(cont.body.getReader());
          // 处理这次续写流里剥出的 DSML / flush
          const fc = dsmlStripper.flush();
          while (dsmlStripper.blocks.length) {
            const b = dsmlStripper.blocks.shift();
            const cs = parseDsmlBlock(b);
            if (!cs.length) writeAnomaly("dsml-block-unparsed", { respId, blockHead: b.slice(0, 500), phase: "cont" });
            for (const c of cs) dsmlCalls.push(c);
          }
          if (fc) {
            emitItemIfNeeded();
            textAcc += fc;
            sse(res, { type: "response.output_text.delta", item_id: outItemId, output_index: msgIndex, content_index: 0, delta: fc });
          }
          // 拿到调用或新正文就停；还是只有 reasoning 就再续一次。
          if (toolAcc.completed.length || dsmlCalls.length || textAcc.length > beforeLen) break;
        } catch (e3) {
          writeAnomaly("continuation-failed", { respId, error: String(e3) });
          break;
        }
      }
      // 续写流可能又产生了 reasoning；必须在发工具调用前把 reasoning item 收口。
      closeReasoningIfNeeded();
      if (origToolChoice === undefined) delete chatBody.tool_choice; else chatBody.tool_choice = origToolChoice;
    }

    // ---------- 工具调用：统一作为顶层 output item 发出 ----------
    // Codex 只认顶层 output item（function_call / custom_tool_call），
    // 把调用塞进 message.content 会被忽略，表现为「一轮空回复后停止」。
    const calls = toolAcc.completed;
    for (const call of calls) {
      if (call.name === "exec") {
        // exec 是 Codex 的 custom 工具：arguments 是 {"input":"<JS 源码>"}
        let input = call.arguments;
        try {
          const j = JSON.parse(call.arguments);
          if (j && typeof j.input === "string") input = j.input;
        } catch {}
        input = coerceExecInput(input);
        if (!input) {
          // 上游给了 exec 调用但 input 为空：这是残缺调用，必须报出来而不是静默丢。
          writeAnomaly("exec-empty-input", { respId, arguments: call.arguments, finishReason });
          continue;
        }
        const itemId = newMsgId();
        const callId = call.id || newCallId();
        const idx = outputSlots.length;
        sse(res, { type: "response.output_item.added", output_index: idx, item: { id: itemId, type: "custom_tool_call", call_id: callId, name: "exec", status: "in_progress", input: "" } });
        sse(res, { type: "response.custom_tool_call_input.delta", item_id: itemId, output_index: idx, delta: input });
        sse(res, { type: "response.custom_tool_call_input.done", item_id: itemId, output_index: idx, input });
        const item = { id: itemId, type: "custom_tool_call", call_id: callId, name: "exec", status: "completed", input };
        sse(res, { type: "response.output_item.done", output_index: idx, item });
        outputSlots.push(item);
      } else {
        const itemId = newMsgId();
        const callId = call.id || newCallId();
        const idx = outputSlots.length;
        sse(res, { type: "response.output_item.added", output_index: idx, item: { id: itemId, type: "function_call", call_id: callId, name: call.name, arguments: "", status: "in_progress" } });
        sse(res, { type: "response.function_call_arguments.delta", item_id: itemId, output_index: idx, delta: call.arguments });
        sse(res, { type: "response.function_call_arguments.done", item_id: itemId, output_index: idx, name: call.name, arguments: call.arguments });
        const item = { id: itemId, type: "function_call", call_id: callId, name: call.name, status: "completed", arguments: call.arguments };
        sse(res, { type: "response.output_item.done", output_index: idx, item });
        outputSlots.push(item);
      }
    }

    // (2) DSML 文本里解析出的工具调用 → custom_tool_call（name=exec，input=JS 代码）
    if (dsmlCalls.length) {
      const input = dsmlToExecInput(dsmlCalls);
      if (input) {
        const callId = newCallId();
        const itemId = newMsgId();
        const idx = outputSlots.length;
        sse(res, { type: "response.output_item.added", output_index: idx, item: { id: itemId, type: "custom_tool_call", call_id: callId, name: "exec", status: "in_progress", input: "" } });
        sse(res, { type: "response.custom_tool_call_input.delta", item_id: itemId, output_index: idx, delta: input });
        sse(res, { type: "response.custom_tool_call_input.done", item_id: itemId, output_index: idx, input });
        const item = { id: itemId, type: "custom_tool_call", call_id: callId, name: "exec", status: "completed", input };
        sse(res, { type: "response.output_item.done", output_index: idx, item });
        outputSlots.push(item);
      }
    }

    // 收尾：若有晚到的 reasoning（在正文之后才流出的），补发成独立 reasoning item。
    emitReasoningIfNeeded();

    // 只发真实有内容的 message（有文本），无文本时不造 0 字符 message；工具调用可直接完成一轮。
    if (emittedItem && msgIndex >= 0) {
      if (textAcc) {
        sse(res, { type: "response.output_text.done", item_id: outItemId, output_index: msgIndex, content_index: 0, text: textAcc });
      }
      sse(res, { type: "response.content_part.done", item_id: outItemId, output_index: msgIndex, content_index: 0, part: { type: "output_text", text: textAcc, annotations: [] } });
      const msgItem = { id: outItemId, type: "message", status: "completed", role: "assistant", content: textAcc ? [{ type: "output_text", text: textAcc }] : [] };
      sse(res, { type: "response.output_item.done", output_index: msgIndex, item: msgItem });
      outputSlots[msgIndex] = msgItem;
    }

    // 空响应（既无文本也无工具调用也无 reasoning）必须显式记录，不能静默 completed：
    // 失败轮实测上游偶尔给 300+ output_tokens 但没有任何 content/tool_calls，
    // 桥照常发 completed 后 Codex 看到空 message 就 task_complete，表现为「说一句/不说就停」。
    if (!textAcc && !calls.length && !dsmlCalls.length && !hadReasoning) {
      writeAnomaly("empty-upstream-response", { respId, finishReason, usage });
    }

    sse(res, { type: "response.completed", response: buildResponseCompleted(respId, outputSlots, usage) });
    res.end();
  });
}

// ---------- 模型目录自动刷新（wb-model-catalog.json） ----------
// 用 Codex 自己的 models_cache.json 里的可见模型做模板，生成 WB 双账号 + 官方免费模型
// 的静态 catalog。Codex 对 catalog 有严格 schema 校验，模板字段必须齐全。
function refreshCatalogFile() {
  try {
    const cachePath = process.env.WB2CODEX_MODELS_CACHE || join(dirname(AUTH_FILE), "models_cache.json");
    const cache = JSON.parse(readFileSync(cachePath, "utf8"));
    const ms = cache.models || [];
    const tplLuna = ms.find((m) => m.slug === "gpt-6-luna") || ms.find((m) => m.visibility === "list") || ms[0];
    const tpl56 = ms.find((m) => m.slug === "gpt-5.6-luna") || tplLuna;
    if (!tplLuna) return;
    const out = [];
    let prio = 1;
    for (const id of OFFICIAL_MODELS) {
      const tpl = id === "gpt-5.6-luna" ? tpl56 : tplLuna;
      const m = JSON.parse(JSON.stringify(tpl));
      m.slug = `${OFFICIAL_PREFIX}${id}`;
      m.display_name = "[ChatGPT] " + id;
      m.description = "ChatGPT official model via bridge";
      m.visibility = "list";
      m.priority = prio++;
      out.push(m);
    }
    for (const id of modelCache.global) {
      const m = JSON.parse(JSON.stringify(tpl56));
      m.slug = `g/${id}`;
      m.display_name = "[Global] " + id;
      m.description = "WorkBuddy via local bridge (wb2codex)";
      m.visibility = "list";
      m.priority = prio++;
      out.push(m);
    }
    for (const id of modelCache.cn) {
      const m = JSON.parse(JSON.stringify(tplLuna));
      m.slug = `cn/${id}`;
      m.display_name = "[CN] " + id;
      m.description = "WorkBuddy via local bridge (wb2codex)";
      m.visibility = "list";
      m.priority = prio++;
      out.push(m);
    }
    for (const id of modelCache.maas) {
      const m = JSON.parse(JSON.stringify(tplLuna));
      const meta = maasMeta.get(id) || {};
      m.slug = `${MAAS_PREFIX}${id}`;
      m.display_name = "[蚂蚁数科] " + (meta.display || id);
      const price = meta.inPrice && meta.outPrice
        ? ` | 输入 ¥${meta.inPrice}/M · 输出 ¥${meta.outPrice}/M${meta.multiStage ? "（起）" : ""}`
        : "";
      m.description = "Ant Digital MaaS via local bridge (wb2codex)" + price;
      m.visibility = "list";
      m.priority = prio++;
      m.input_modalities = ["text", "image"];
      m.default_reasoning_level = "medium";
      m.supported_reasoning_levels = [
        { effort: "low", description: "Fast responses with lighter reasoning" },
        { effort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
        { effort: "high", description: "Greater reasoning depth for complex problems" },
        { effort: "xhigh", description: "Extra high reasoning depth for complex problems" },
        { effort: "max", description: "Maximum reasoning depth for the hardest problems" },
      ];
      if (meta.maxInput) {
        m.context_window = meta.maxInput;
        m.max_context_window = meta.maxInput;
      }
      out.push(m);
    }
    const outPath = process.env.WB2CODEX_CATALOG || join(dirname(AUTH_FILE), "wb-model-catalog.json");
    writeFileSync(outPath, JSON.stringify({ models: out }), "utf8");
    console.log(`catalog refreshed: ${out.length} models -> ${outPath}`);
  } catch (e) {
    console.error(`catalog refresh failed: ${e.message}`);
  }
}

// ---------- HTTP server ----------
const server = createServer(async (req, res) => {
  const url = (req.url || "/").split("?")[0];
  try {
    if (req.method === "GET" && (url === "/v1/models" || url === "/models")) {
      const list = modelList();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: list.map((id) => ({ id, object: "model", created: 0, owned_by: id.startsWith("cn/") ? "workbuddy-cn" : id.startsWith("g/") ? "workbuddy-global" : id.startsWith(MAAS_PREFIX) ? "antdigital-maas" : "chatgpt-official" })) }));
      return;
    }
    if (req.method === "POST" && (url === "/v1/responses" || url === "/responses")) {
      await handleResponses(req, res);
      return;
    }
    if (req.method === "GET" && (url === "/healthz" || url === "/")) {
      const maasSt = loadMaasAccounts();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        accounts: {
          global: cred("global").uid ? `uid=${cred("global").uid} domain=${cred("global").domain}` : "missing",
          cn: cred("cn").uid ? `uid=${cred("cn").uid} domain=${cred("cn").domain}` : "missing",
        },
        modelCount: { global: modelCache.global.length, cn: modelCache.cn.length, official: OFFICIAL_MODELS.length, maas: modelCache.maas.length },
        maas: { accounts: maasSt.accounts.length, active: maasSt.active || "", keySource: maasSt.source, models: modelCache.maas.length },
      }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: `no such route: ${req.method} ${url}` } }));
  } catch (e) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: String(e) } }));
  }
});

server.listen(PORT, "127.0.0.1", async () => {
  console.log(`wb2codex bridge (dual) listening on http://127.0.0.1:${PORT}`);
  for (const region of ["global", "cn"]) {
    const c = cred(region);
    console.log(`[${region}] domain=${c.domain} uid=${c.uid || "(empty)"} accessToken.len=${c.accessToken.length}`);
  }
  for (const region of ["global", "cn"]) {
    try {
      const models = await listModelsFor(region);
      console.log(`[${region}] models (${models.length}):`);
      console.log("  " + models.join(", "));
    } catch (e) {
      console.error(`[${region}] model catalog read failed: ${e.message}`);
    }
  }
  {
    const st = loadMaasAccounts();
    console.log(`[maas] accounts=${st.accounts.length} active=${st.active || "(none)"} keySource=${st.source}`);
    try {
      const models = await listModelsFor("maas");
      console.log(`[maas] models (${models.length}):`);
      console.log("  " + models.join(", "));
    } catch (e) {
      console.error(`[maas] model catalog read failed: ${e.message}`);
    }
  }
  console.log(`total prefixed models: ${modelList().length}`);
  refreshCatalogFile();
});
