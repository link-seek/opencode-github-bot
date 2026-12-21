/**
 * LLM-judge baseline for paper eval (#9): one chat call, same 6 outputs as Jev.
 * Talked to via any OpenAI-compatible endpoint. Model comes from ONE variable
 * (LLM_JUDGE_MODEL else OPENCODE_MODEL) in CLI form "provider/id"; API calls
 * split it via model-target.ts (bare id + provider base URL).
 * Dual-value (#120): optional fallback_cli/fallback_apiBase add a backup model
 * tried on the SAME key after a 429/quota on the primary (then bulk lane).
 * Only used by replay/eval, never in prod path.
 */
import { modelTargets, parseModelVar } from "./model-target"
import { isModelUnavailable, isRateLimited, keysFor } from "./keys"
import { withSpan } from "./trace"

export interface JudgeScores {
  repo_fit: number
  is_clear: number
  type: string
  size: number
  priority: number
  duplicate: number
  inputTokens: number
  outputTokens: number
  latencyMs: number
}

const PROMPT = `You triage GitHub issues. Reply with ONLY a JSON object, no other text.
Fields (all numbers 0-1 except type):
{"repo_fit":0-1,"is_clear":0-1,"type":"bug|feature|docs","size":0-1,"priority":0-1,"duplicate":0-1}
- repo_fit: does it belong to THIS repo? Repo duties: __ROLE__
- is_clear: background + current state + expectation present?
- type: bug, feature or docs?
- size: 0 trivial, 1 must-split large
- priority: 0 low, 1 critical
- duplicate: does it duplicate any CANDIDATE (same problem, not words)?
STATE:
__STATE__`;

function clamp01(v: any): number {
  const n = typeof v === "number" ? v : Number(v)
  if (!Number.isFinite(n)) return 0
  return Math.min(1, Math.max(0, n))
}

export async function llmJudge(
  role: string,
  title: string,
  body: string,
  candidates: Array<{ number: number; title: string; summary: string }>,
  fetchFn: typeof fetch = fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<JudgeScores> {
  const rawModel = (env.LLM_JUDGE_MODEL || env.OPENCODE_MODEL || "").trim();
  if (!rawModel) throw new Error("need LLM_JUDGE_MODEL or OPENCODE_MODEL");
  const v = parseModelVar(rawModel);
  // Single token (legacy) = bare API id, base from LLM_BASE_URL or gateway default.
  const defaultBase = (env.LLM_BASE_URL || "").trim() || "https://opencode.ai/inference/openai/v1";
  if (!v.apiId) throw new Error(`empty model id in ${rawModel}`);
  // Lane-internal model order (#120): primary, then fallback on the SAME key.
  const targets = modelTargets(v).map((t) => ({
    model: t.apiId,
    baseUrl: t.apiBase || defaultBase,
  }));
  const model = targets[0].model;
  const plan = keysFor(env, "short");
  const explicitKey = (env.LLM_JUDGE_API_KEY || "").trim();
  if (!explicitKey && !plan.primary) throw new Error("need LLM_JUDGE_API_KEY, LLM_API_KEY or OPENCODE_API_KEY");
  // Judge can run on a different gateway than Jev/intake. When an explicit
  // judge key is set it is the ONLY key: never fail over to the agent lanes,
  // which may point at a different provider/gateway.
  const key = explicitKey || plan.primary;
  // Go subscription endpoints (/inference/go/...) require a session id header.
  // Computed per target: primary and fallback may use different bases.
  const sessionRun = env.GITHUB_RUN_ID ? `gh-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT || "0"}` : `local-${Date.now()}`;
  const state = [`NEW: ${title}\n${body.slice(0, 1500)}`,
    ...candidates.slice(0, 10).map((c) => `#${c.number}: ${c.title} — ${c.summary}`)].join("\n");
  const prompt = PROMPT.replace("__ROLE__", role).replace("__STATE__", state);
  return await withSpan("llm.judge", { "mode": "eval", "model.id": model }, async () => {
  const t0 = Date.now();
  const callJudge = (k: string, url: string, m: string) => {
    const reqHeaders: Record<string, string> = {
      Authorization: `Bearer ${k}`,
      "Content-Type": "application/json",
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
    };
    if (url.includes("/inference/go/")) reqHeaders["x-opencode-session"] = sessionRun;
    return fetchFn(`${url}/chat/completions`, {
      method: "POST",
      headers: reqHeaders,
      body: JSON.stringify({
        model: m,
        messages: [{ role: "user", content: prompt }],
        temperature: 0,
        response_format: { type: "json_object" },
      }),
    });
  };
  const laneKeys: Array<{ key: string; label: string }> = [
    { key, label: explicitKey ? "judge key" : "fast lane" },
  ];
  if (!explicitKey && plan.fallback) laneKeys.push({ key: plan.fallback, label: "bulk lane" });
  let res: any = null;
  for (let li = 0; li < laneKeys.length; li++) {
    for (let mi = 0; mi < targets.length; mi++) {
      const lane = laneKeys[li];
      const target = targets[mi];
      try {
        const attempt = await callJudge(lane.key, target.baseUrl, target.model);
        if (!attempt.ok) {
          const t = await attempt.text().catch(() => "");
          throw new Error(`llm-judge: ${attempt.status} ${t.slice(0, 500)}`);
        }
        res = attempt;
        li = laneKeys.length; // break outer
        break;
      } catch (e) {
        const rate = isRateLimited(e);
        const unavailable = isModelUnavailable(e);
        // 模型被废弃/不在套餐里：换 key 没用，只能换下一个模型（同 key）。
        if (!rate && !unavailable) throw e;
        const hasModelNext = mi + 1 < targets.length;
        const hasLaneNext = rate && !hasModelNext && li + 1 < laneKeys.length;
        if (!hasModelNext && !hasLaneNext) throw e;
        if (hasModelNext) {
          console.log(`llm-judge ${rate ? "rate-limited" : "model-unavailable"} on ${lane.label} (${target.model}), switching to fallback model ${targets[mi + 1].model} on same key`);
        } else {
          console.log(`llm-judge rate-limited on ${lane.label}, failing over to bulk lane`);
        }
      }
    }
  }
  if (!res) throw new Error("llm-judge: no response");
  const data = await res.json().catch(() => {
    throw new Error("llm-judge: non-JSON 2xx response");
  }) as any;
  const text: string = data?.choices?.[0]?.message?.content ?? "{}";
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < 0 || end < start) throw new Error(`llm-judge: no JSON object in response: ${text.slice(0, 200)}`);
  let j: any;
  try {
    j = JSON.parse(text.slice(start, end + 1)) as any;
  } catch (e) {
    throw new Error(`llm-judge: malformed JSON: ${text.slice(0, 200)}`);
  }
  const type = typeof j.type === "string" && ["bug", "feature", "docs"].includes(j.type) ? j.type : "bug";
  return {
    repo_fit: clamp01(j.repo_fit),
    is_clear: clamp01(j.is_clear),
    type,
    size: clamp01(j.size),
    priority: clamp01(j.priority),
    duplicate: clamp01(j.duplicate),
    inputTokens: data?.usage?.prompt_tokens ?? 0,
    outputTokens: data?.usage?.completion_tokens ?? 0,
    latencyMs: Date.now() - t0,
  };
  }, env)
}
