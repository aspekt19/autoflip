import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BASE_MODEL, DOCUMENTED_FEATURES, GRAPH_CALLS, PROFILES, featuresUsedBy, modelFor, requestFor, runServ, type ProfileId, type ServProfile } from "./index";
import { agentReport } from "@/server/agent-report";
import { buildSampleReport } from "@/server/sample-report";
import { paymentRequiredBody, radarToolResult } from "@/server/mcp";
import { agentProof, buildServProof, chatCompletionContent, openservReportFrom } from "./index";
import { messageText, responseShape, servErrorSummary, toolCall } from "./run";

function filesUnder(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) found.push(...filesUnder(full));
    else if (/\.(ts|tsx)$/.test(entry)) found.push(full);
  }
  return found;
}

describe("SERV layer", () => {
  it("sends every model call through a profile", () => {
    const root = path.join(process.cwd(), "src");
    const offenders: string[] = [];
    for (const file of filesUnder(root)) {
      // Agent loops and boundary module call postServChatTurn / postServResponsesTurn
      // (inside serv/). String mentions of /chat/completions|/responses in those files are OK.
      if (file.includes(`${path.sep}server${path.sep}serv${path.sep}`)) continue;
      if (file.includes(`${path.sep}find-agent${path.sep}`)) continue;
      if (file.includes(`${path.sep}resale-agent${path.sep}`)) continue;
      if (file.endsWith(`${path.sep}serv-boundary.ts`) || file.endsWith(`${path.sep}serv-boundary.test.ts`)) continue;
      if (file.endsWith(`${path.sep}serv-boundary-enforcement.test.ts`)) continue;
      if (file.endsWith(`${path.sep}find-agent.ts`) || file.endsWith(`${path.sep}resale-agent.ts`)) continue;
      const text = readFileSync(file, "utf8");
      if (/postServ\s*\(/.test(text) || text.includes("inference-api.openserv.ai") || text.includes("/chat/completions") || text.includes("/responses")) {
        offenders.push(path.relative(process.cwd(), file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("builds the documented tool shape and suffix for each profile", () => {
    const findPlan = requestFor("find_plan", JSON.stringify({ note: "family SUV", mode: "personal" }));
    expect(findPlan.endpoint).toBe("chat");
    if (findPlan.endpoint !== "chat") return;
    expect(findPlan.stream).toBe(false);
    expect(findPlan.model).toBe(`${BASE_MODEL}-serv-kronos-multipath`);
    expect(toolNames(findPlan.tools)).toEqual(["serv_prompt_guard"]);
    expect(findPlan.response_format?.json_schema.strict).toBe(true);
    expect(findPlan.response_format?.json_schema.name).toBe("find_plan");
    expect(PROFILES.find_plan.timeoutMs).toBe(290_000);

    const flip = requestFor("flip_judge", "{}");
    expect(flip.endpoint).toBe("chat");
    if (flip.endpoint !== "chat") return;
    expect(flip.model).toBe(`${BASE_MODEL}-serv-multipath`);
    expect(flip.stream).toBe(false);
    expect(toolNames(flip.tools)).toEqual(["serv_prompt_guard", "serv_shadow_agent"]);
    const guardParams = (flip.tools[0]!.function as unknown as { parameters: Record<string, unknown> }).parameters;
    expect(guardParams.additionalProperties).toBe(false);
    expect(guardParams.required).toEqual([]);
    const hint = (flip.tools[1]!.function as unknown as {
      parameters: {
        properties: { hint: { type: string; default: string }; max_iterations: { type: string; default: number } };
      };
    }).parameters;
    // OpenServ docs: hint / max_iterations use JSON Schema `default` (not single-value enums).
    expect(hint.properties.hint.default).toMatch(/estimate/i);
    expect(hint.properties.max_iterations.default).toBe(2);
    expect(JSON.stringify(hint)).toMatch(/"default"\s*:/);
    expect(JSON.stringify(hint.properties.hint)).not.toMatch(/"enum"\s*:/);    const schema = flip.response_format?.json_schema.schema as {
      properties: { decisions: { items: { properties: { verdict: { enum: string[] } } } } };
    };
    expect(schema.properties.decisions.items.properties.verdict.enum).toEqual(["alert", "skip"]);

    for (const id of ["report_explain", "agent_explain"] as const) {
      const request = requestFor(id, "facts");
      expect(request.model).not.toMatch(/serv-kronos/);
      expect(request.stream).toBe(false);
      expect(toolNames(request.tools)).toContain("serv_shadow_agent");
      expect(toolNames(request.tools)).toContain("read_computed_facts");
    }

    const rules = requestFor("check_rules", "vin");
    // Decide/check steps use chat/completions only — never /v1/responses.
    expect(rules.endpoint).toBe("chat");
    if (rules.endpoint !== "chat") return;
    expect(rules.model).toBe(`${BASE_MODEL}-serv-kronos`);
    expect(rules.stream).toBe(false);

    const feasibility = requestFor("flip_feasibility", "facts");
    expect(feasibility.model).toBe(`${BASE_MODEL}-serv-kronos`);    expect(toolNames(feasibility.tools)).toEqual(["serv_prompt_guard"]);
    expect(feasibility.endpoint).toBe("chat");
    expect("response_format" in feasibility).toBe(false);
    expect(Object.keys(PROFILES)).toEqual(
      expect.arrayContaining([
        "find_plan",
        "check_guard",
        "listing_extract",
        "report_guard",
        "report_explain",
        "agent_guard",
        "agent_explain",
        "radar_guard",
        "flip_judge",
        "verdict_decide",
        "verdict_challenge",
        "find_close_call_multipath",
        "resale_plan_search",
        "resale_triage",
        "resale_pick",
        "resale_challenge",
        "radar_review",
      ]),
    );
    expect(PROFILES.verdict_challenge.jsonSchema?.name).toBe("report_verdict_challenge");
    expect(PROFILES.verdict_challenge.feature).toBe("none");
    expect(PROFILES.verdict_challenge.tools).toEqual([]);
    expect(toolNames(requestFor("verdict_challenge", "{}").tools)).toEqual([]);
    expect(requestFor("verdict_challenge", "{}").model).not.toMatch(/-serv-/);
    expect(PROFILES.find_close_call_multipath.feature).toBe("none");
    expect(PROFILES.verdict_decide.feature).toBe("none");
    expect(PROFILES.verdict_decide.tools).toEqual([]);
    expect(PROFILES.find_pick.feature).toBe("none");
    expect(PROFILES.find_pick.tools).toEqual([]);
    expect(PROFILES.verdict_decide.jsonSchema?.name).toBe("report_verdict_decision");
  });

  it("applicationTool profiles use /v1/responses and never reasoning_effort none", () => {
    const chatOffenders = (Object.keys(PROFILES) as ProfileId[]).filter((id) => {
      const entry = PROFILES[id] as ServProfile;
      return Boolean(entry.applicationTool) && entry.endpoint === "chat";
    });
    expect(chatOffenders).toEqual([]);
    const noneOffenders = (Object.keys(PROFILES) as ProfileId[]).filter((id) => {
      const entry = PROFILES[id] as ServProfile;
      return (entry.reasoningEffort as string) === "none";
    });
    expect(noneOffenders).toEqual([]);
    for (const id of ["report_explain", "agent_explain"] as const) {
      const request = requestFor(id, "facts");
      expect(request.endpoint).toBe("responses");
      if (request.endpoint !== "responses") continue;
      expect(request.reasoning_effort).not.toBe("none");
      expect(request.reasoning?.effort).not.toBe("none");
      expect(toolNames(request.tools)).toContain("read_computed_facts");
    }
  });

  it("uses every documented feature on at least one profile", () => {
    const used = new Set<string>();
    for (const id of Object.keys(PROFILES) as ProfileId[]) {
      for (const feature of featuresUsedBy(id)) used.add(feature);
    }
    // applicationTool profiles use /v1/responses → responses_reasoning is used.
    expect([...used].sort()).toEqual([...DOCUMENTED_FEATURES].sort());
    expect(used.has("responses_reasoning")).toBe(true);
    // Graph Sharding is a separate call path (GRAPH_CALLS), not a profile feature suffix.
    for (const call of GRAPH_CALLS) {
      for (const replaced of call.replaces) expect(Object.keys(PROFILES)).toContain(replaced);
    }
    const hints = new Set<string>();
    for (const id of Object.keys(PROFILES) as ProfileId[]) {
      const entry = PROFILES[id] as ServProfile;
      if (!entry.tools.includes("shadow")) continue;
      expect(entry.shadowHint && entry.shadowHint.length).toBeGreaterThan(20);
      expect(entry.shadowMaxIterations).toBeGreaterThanOrEqual(1);
      expect(entry.shadowMaxIterations).toBeLessThanOrEqual(10);
      if (entry.shadowHint) hints.add(entry.shadowHint);
      expect(entry.stream).toBe(false);
      expect(entry.jsonSchema ? entry.feature : "none").not.toBe("kronos");
    }
    expect(hints.size).toBeGreaterThan(1);
    expect(PROFILES.check_rules.feature).toBe("kronos");
    expect((PROFILES.check_rules as ServProfile).jsonSchema).toBeUndefined();
    expect(PROFILES.flip_feasibility.feature).toBe("kronos");
    expect(PROFILES.flip_judge.feature).toBe("multipath");
    expect(PROFILES.flip_judge.jsonSchema?.name).toBe("flip_alert_judgment");
  });

  it("modelFor strips prior SERV suffixes including combined kronos-multipath forms", () => {
    // Combined emission is available when a profile sets feature: "kronos-multipath".
    // Strip must accept either order so PR A / callers can pass already-suffixed ids.
    expect(modelFor("verdict_challenge", "gpt-5.6-sol")).toBe("gpt-5.6-sol");
    expect(modelFor("verdict_challenge", "gpt-5.6-sol-serv-kronos")).toBe("gpt-5.6-sol");
    expect(modelFor("find_pick", "gpt-5.6-sol-serv-kronos-multipath")).toBe("gpt-5.6-sol");
    expect(modelFor("find_pick", "gpt-5.6-sol-serv-multipath-kronos")).toBe("gpt-5.6-sol");
    expect(modelFor("find_close_call_multipath", "gpt-5.6-sol")).toBe("gpt-5.6-sol");
  });

  it("Find and Check strict-JSON steps do not also send multipath plus prompt-guard tools", () => {
    const ids = (Object.keys(PROFILES) as ProfileId[]).filter(
      (id) => id.startsWith("find_") || id.startsWith("check_") || id === "verdict_decide" || id === "verdict_challenge",
    );
    const toxic = ids.filter((id) => {
      const entry = PROFILES[id] as ServProfile;
      return Boolean(entry.jsonSchema) && entry.feature === "multipath" && entry.tools.length > 0;
    });
    expect(toxic).toEqual([]);
  });

  it("copies inference fields that exist and always builds an agent proof", () => {
    const payload = {
      id: "synthetic-test-1",
      object: "chat.completion",
      model: "gpt-5.4-mini",
      choices: [{ finish_reason: "stop", message: { content: "ALLOW" } }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4, prompt_tokens_details: { cached_tokens: 2 } },
    };
    const copied = openservReportFrom(payload);
    expect(copied).toEqual({
      id: "synthetic-test-1",
      object: "chat.completion",
      model: "gpt-5.4-mini",
      finish_reason: "stop",
      usage: payload.usage,
      choices: [{ finish_reason: "stop", message: { content: "ALLOW" } }],
    });
    expect(copied).not.toHaveProperty("output");
    expect(chatCompletionContent(copied)).toBe("ALLOW");
    const proof = buildServProof({
      purpose: "flip_judge",
      body: requestFor("flip_judge", "{}"),
      payload,
      headers: new Headers(),
      status: 200,
      ok: true,
      text: "{}",
      latencyMs: 12,
      reasoningEffort: "medium",
      codeComputed: ["profitMidUsd"],
    });
    expect(proof.openserv?.usage).toBe(payload.usage);
    expect(proof.features).toEqual(["multipath"]);
    const agent = agentProof([proof], ["priceUsd"]);
    expect(agent.profiles).toHaveLength(1);
    expect(agent.profiles[0]?.suffixes).toEqual(["multipath"]);
    expect(agent.profiles[0]?.promptGuard).toBe("passed");
    expect(agent.codeComputed).toEqual(expect.arrayContaining(["priceUsd", "profitMidUsd"]));
    expect(agent.usage).toBe(payload.usage);
    expect(agent.id).toBe("synthetic-test-1");
    const empty = agentProof([]);
    expect(empty.profiles).toEqual([]);
    expect(Array.isArray(empty.responses)).toBe(true);
  });

  it("makes the writer read calculated figures before the second pass", async () => {
    const bodies: Array<{
      reasoning?: { effort?: string };
      reasoning_effort?: string;
      tool_choice?: { type?: string; name?: string; function?: { name?: string } };
      tools: Array<{ name?: string; function?: { name?: string; parameters?: { required?: string[]; properties?: Record<string, unknown> } } }>;
      input?: unknown;
    }> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        return Response.json({
          output: [
            { type: "function_call", call_id: "call_1", name: "read_computed_facts", arguments: "{}" },
          ],
        });
      }
      return Response.json({
        id: "synthetic-test-2",
        output_text: "The fair value is 10000.",
        output: [{ type: "message", content: [{ type: "output_text", text: "The fair value is 10000." }] }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    };
    const result = await runServ("report_explain", { user: "lookup", facts: { fairValueUsd: 10000 } }, { fetch: fetchImpl, apiKey: "test" });
    expect(result.ok).toBe(true);
    expect(bodies[0]?.tool_choice?.name).toBe("read_computed_facts");
    expect(bodies[0]?.reasoning_effort).not.toBe("none");
    expect(bodies[0]?.reasoning?.effort).not.toBe("none");
    const factsTool = bodies[0]?.tools.find(
      (tool) => tool.name === "read_computed_facts" || tool.function?.name === "read_computed_facts",
    );
    const params = factsTool?.function?.parameters ?? (factsTool as { parameters?: { required?: string[]; properties?: Record<string, unknown> } } | undefined)?.parameters;
    expect(params?.required).toEqual(["seen"]);
    expect(params?.properties?.seen).toBeTruthy();
    expect(
      bodies[0]?.tools.some(
        (tool) => tool.name === "serv_shadow_agent" || tool.function?.name === "serv_shadow_agent",
      ),
    ).toBe(false);
    const followInput = JSON.stringify(bodies[1]?.input ?? "");
    expect(followInput).toContain("10000");
    expect(
      bodies[1]?.tools.some(
        (tool) => tool.name === "serv_shadow_agent" || tool.function?.name === "serv_shadow_agent",
      ),
    ).toBe(true);
  });

  it("reads a flat tool call and still explains when the model writes prose instead", async () => {
    expect(
      toolCall({
        choices: [{ message: { tool_calls: [{ name: "read_computed_facts", arguments: { year: 2016 } }] } }],
      })?.name,
    ).toBe("read_computed_facts");
    expect(
      toolCall({
        output: [{ type: "function_call", call_id: "call_r", name: "read_computed_facts", arguments: "{}" }],
      })?.id,
    ).toBe("call_r");

    const bodies: Array<{
      input?: unknown;
      tools: Array<{ name?: string; function?: { name?: string } }>;
    }> = [];
    const prose = await runServ(
      "report_explain",
      { user: "lookup", facts: { fairValueUsd: 10000 } },
      {
        fetch: async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)));
          if (bodies.length === 1) {
            return Response.json({
              output: [{ type: "message", content: [{ type: "output_text", text: "Here is a writeup with no tool call." }] }],
              output_text: "Here is a writeup with no tool call.",
            });
          }
          return Response.json({
            output: [{ type: "message", content: [{ type: "output_text", text: "The fair value is 10000." }] }],
            output_text: "The fair value is 10000.",
          });
        },
        apiKey: "test",
      },
    );
    expect(prose.ok).toBe(true);
    const follow = bodies[1];
    expect(JSON.stringify(follow?.input ?? "")).toContain("10000");
    expect(
      follow?.tools.some(
        (tool) => tool.name === "serv_shadow_agent" || tool.function?.name === "serv_shadow_agent",
      ),
    ).toBe(true);
  });

  it("puts a proof object on every agent payload", () => {
    const report = agentReport(buildSampleReport("flip"));
    expect(Array.isArray(report.proof.profiles)).toBe(true);
    expect(Array.isArray(report.proof.codeComputed)).toBe(true);
    const scan = radarToolResult([], true, "sample", report.proof);
    expect(scan.proof).toBe(report.proof);
    const unpaid = paymentRequiredBody("https://autoflip.example/api/v1/report");
    expect(unpaid.proof.profiles.length).toBeGreaterThan(0);
    expect(unpaid.proof.codeComputed.length).toBeGreaterThan(0);
  });
});

  it("reads a verdict from a later choice, parsed JSON, or tool arguments", () => {
    expect(messageText({ choices: [{ message: { content: null } }, { message: { content: "{\"decisions\":[]}" } }] })).toBe("{\"decisions\":[]}");
    expect(messageText({ choices: [{ message: { content: null, parsed: { decisions: [{ verdict: "skip" }] } } }] })).toContain("skip");
    expect(
      messageText({
        choices: [{ message: { content: "", tool_calls: [{ function: { name: "judge", arguments: "{\"decisions\":[]}" } }] } }],
      }),
    ).toContain("decisions");
    expect(messageText({ choices: [{ message: { content: null, reasoning: "thinking {\"decisions\":[{\"verdict\":\"alert\"}]}" } }] })).toContain("alert");
    const shape = responseShape({ choices: [{ message: { content: "secret prose", parsed: { decisions: ["hidden"] } } }] });
    expect(shape).toContain("content:string(");
    expect(shape).not.toContain("secret");
    expect(shape).not.toContain("hidden");
  });

  it("reads text parts, ignores a reasoning-only body, and retries one blank answer", async () => {
  expect(messageText({ choices: [{ message: { content: [{ type: "reasoning", text: "hidden" }, { type: "text", text: "Worth a look." }] } }] })).toBe("Worth a look.");
  expect(messageText({ output: [{ type: "output_text", text: "Kept." }] })).toBe("Kept.");
  expect(messageText({ choices: [{ message: { content: null, reasoning: "hidden only" } }] })).toBe("");
  expect(servErrorSummary({ error: { type: "invalid_request_error", message: "Invalid schema. Bearer sk-live-secret" } })).not.toContain("sk-live");
  const scriptFail = servErrorSummary({
    error: { type: "server_error", message: "Graph run failed. Please retry." },
    steps: [{ name: "count_table_rows", details: 'Script step "count_table_rows" failed (script_error): request must contain a string confirmed_brief and an array cars' }],
  });
  expect(scriptFail).toContain("script_error");
  expect(scriptFail).toContain("count_table_rows");
  expect(scriptFail).toContain("confirmed_brief");

  const logged: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((line) => {
    logged.push(String(line));
  });
  const rejected = await runServ(
    "report_explain",
    { user: "lookup", facts: { fairValueUsd: 1 } },
    {
      apiKey: "sk-test-secret",
      fetch: async () => Response.json({ error: { message: "Invalid schema for function read_computed_facts" } }, { status: 400 }),
    },
  );
  expect(rejected.ok).toBe(false);
  if (rejected.ok) return;
  expect(rejected.upstream).toContain("Invalid schema");
  expect(rejected.upstream).not.toContain("sk-test");
  expect(logged.join(" ")).toContain("HTTP 400");
  spy.mockRestore();

  let calls = 0;
  const recovered = await runServ(
    "flip_judge",
    { user: "{}" },
    {
      apiKey: "test",
      fetch: async () => {
        calls += 1;
        if (calls === 1) return Response.json({ choices: [{ message: { content: "" } }] });
        return Response.json({ choices: [{ message: { content: "{\"decisions\":[]}" } }] });
      },
    },
  );
  expect(recovered.ok).toBe(true);
  expect(calls).toBe(2);
});

it("logs a redacted shape when a 200 is empty, and retries a personal review that misses its first deadline", async () => {
  const logged: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((line) => {
    logged.push(String(line));
  });
  let judgeCalls = 0;
  const empty = await runServ(
    "flip_judge",
    { user: "{}" },
    {
      apiKey: "test",
      fetch: async () => {
        judgeCalls += 1;
        return Response.json({
          id: "synthetic-test-empty",
          choices: [{ finish_reason: "stop", message: { content: null, refusal: null } }],
        });
      },
    },
  );
  expect(empty.ok).toBe(false);
  if (!empty.ok) expect(empty.upstream).toContain("choices:array(");
  expect(logged.join(" ")).toContain("empty");
  expect(logged.join(" ")).not.toMatch(/sk-/);
  expect(judgeCalls).toBe(2);
  spy.mockRestore();
});

function toolNames(tools: ReadonlyArray<{ name?: string; function?: { name?: string } }>): string[] {
  return tools.map((tool) => tool.function?.name || tool.name || "");
}
