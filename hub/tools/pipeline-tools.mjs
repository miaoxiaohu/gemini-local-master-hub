import { z } from "zod";

const FORBIDDEN_PATH_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const HUB_BATCH_TOOLS = new Set(["batch_read", "batch_search", "batch_outline"]);
const TASK_STATUS_TOOLS = new Set(["wait_task", "get_task_status"]);
const RAW_CONTENT_TOOLS = new Set(["read_file", "grep_search", "local_memory", "batch_read", "code_outline"]);

function isStepTemplateExpr(expr) {
  return /^\s*steps(?:\.|$)/i.test(String(expr || ""));
}

function resolveDotPath(obj, dotPath) {
  if (!dotPath) return obj;
  let cur = obj;
  for (const seg of String(dotPath).split(".")) {
    if (FORBIDDEN_PATH_KEYS.has(seg)) return undefined;
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function lookupTemplateExpr(expr, stepMap) {
  const m = String(expr || "").trim().match(/^steps\.([a-zA-Z0-9_-]+)(?:\.(text|json(?:\.([a-zA-Z0-9_.-]+))?))?$/);
  if (!m) return undefined;
  const rec = stepMap.get(m[1]);
  if (!rec) return undefined;
  const field = m[2] || "text";
  if (field === "text") return rec.text;
  if (field === "json") return rec.json;
  if (field.startsWith("json.")) return resolveDotPath(rec.json, m[3]);
  return undefined;
}

function interpolateValue(val, stepMap, unresolved = []) {
  if (typeof val === "string") {
    const exact = val.match(/^\{\{\s*([^}]+)\s*\}\}$/);
    if (exact) {
      const resolved = lookupTemplateExpr(exact[1], stepMap);
      if (resolved !== undefined) return resolved;
      if (isStepTemplateExpr(exact[1])) unresolved.push(exact[0]);
      return val;
    }
    return val.replace(/\{\{\s*([^}]+)\s*\}\}/g, (full, expr) => {
      const resolved = lookupTemplateExpr(expr, stepMap);
      if (resolved !== undefined) {
        return typeof resolved === "string" ? resolved : JSON.stringify(resolved);
      }
      if (isStepTemplateExpr(expr)) unresolved.push(full);
      return full;
    });
  }
  if (Array.isArray(val)) return val.map((item) => interpolateValue(item, stepMap, unresolved));
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (FORBIDDEN_PATH_KEYS.has(k)) continue;
      out[k] = interpolateValue(v, stepMap, unresolved);
    }
    return out;
  }
  return val;
}

export function registerPipelineTools(server, ctx) {
  const { audit, invokeInternalTool } = ctx;

  // 51. Declarative multi-step pipeline orchestrator (safe Code Mode without vm/eval)
  server.tool(
    "run_pipeline",
    "Execute an ordered sequence of 1-15 Hub tool calls in a single MCP round-trip (safe declarative Code Mode with zero vm/eval). Reference earlier outputs via '{{steps.0.text}}', '{{steps.<id>.json.field}}'. Every step runs through full Security Policy, Resource Lock, Secret Shield, and Audit middleware.",
    {
      steps: z.array(z.object({
        id: z.string().optional().describe("Optional step alias (e.g. 'search') for '{{steps.search.json...}}'"),
        tool: z.string().describe("Registered Hub tool name (cannot call 'run_pipeline' recursively)"),
        arguments: z.record(z.string(), z.any()).optional().default({}).describe("Tool arguments; supports '{{steps.<idxOrId>.text}}' or '{{steps.<idxOrId>.json.path}}'"),
        continueOnError: z.boolean().optional().default(false)
      })).min(1).max(15).describe("Ordered steps to execute"),
      stopOnError: z.boolean().optional().default(true).describe("Stop pipeline on first failed step unless step.continueOnError=true"),
      returnAllSteps: z.boolean().optional().default(false).describe("Include compact text output for intermediate steps (default false: only summaries + final step output)"),
      maxOutputChars: z.number().int().min(1000).max(48000).optional().default(24000)
    },
    async ({ steps, stopOnError, returnAllSteps, maxOutputChars }, extra) => {
      audit("run_pipeline", { stepCount: steps.length, tools: steps.map((s) => s.tool).slice(0, 10) });
      const started = Date.now();

      const formatIdPreview = (raw) => {
        const s = String(raw);
        return s.length > 64 ? `${s.slice(0, 64)}... (${s.length} chars)` : s;
      };
      const buildValidationError = (errorMsg) => {
        const makeObj = (msg) => ({
          ok: false,
          error: msg,
          completedSteps: 0,
          executedSteps: 0,
          failedSteps: 0,
          totalSteps: steps.length,
          elapsedMs: Date.now() - started,
          steps: [],
          finalOutput: ""
        });
        let text = JSON.stringify(makeObj(errorMsg), null, 2);
        if (text.length > maxOutputChars) {
          text = JSON.stringify(makeObj(errorMsg));
          if (text.length > maxOutputChars) {
            const skeletonLen = JSON.stringify(makeObj("")).length;
            const cap = Math.max(0, maxOutputChars - skeletonLen - 16);
            let clipped = errorMsg.length > cap ? `${errorMsg.slice(0, Math.max(0, cap - 3))}...` : errorMsg;
            text = JSON.stringify(makeObj(clipped));
            while (text.length > maxOutputChars && clipped.length > 0) {
              const over = text.length - maxOutputChars;
              const nextLen = Math.max(0, clipped.length - Math.max(over, Math.ceil(clipped.length * 0.25)));
              clipped = nextLen > 3 ? `${clipped.slice(0, nextLen - 3)}...` : clipped.slice(0, nextLen);
              text = JSON.stringify(makeObj(clipped));
            }
          }
        }
        return { content: [{ type: "text", text }], isError: true };
      };

      // Validate optional step aliases up front: disallow pure-numeric, duplicate, or invalid path-breaking ids
      const seenStepIds = new Set();
      for (let i = 0; i < steps.length; i++) {
        const rawId = steps[i].id;
        if (rawId === undefined || rawId === "") continue;
        if (typeof rawId !== "string" || rawId !== rawId.trim() || /^\d+$/.test(rawId) || !/^[A-Za-z0-9_-]{1,64}$/.test(rawId) || FORBIDDEN_PATH_KEYS.has(rawId)) {
          return buildValidationError(
            `Invalid step id "${formatIdPreview(rawId)}" at index ${i}: step aliases cannot be purely numeric (reserved for 0-based indices) and must match /^[A-Za-z0-9_-]{1,64}$/.`
          );
        }
        if (seenStepIds.has(rawId)) {
          return buildValidationError(
            `Duplicate step id "${formatIdPreview(rawId)}" at index ${i}: every step alias must be unique.`
          );
        }
        seenStepIds.add(rawId);
      }

      const stepMap = new Map();
      const stepSummaries = [];
      const stepFullOutputs = [];
      let invokedSteps = 0;
      let failed = false;
      let lastText = "";
      let lastMediaBlocks = [];
      const allMediaBlocks = [];
      let totalAllMediaCount = 0;
      const MAX_ATTACHED_MEDIA = 8;

      for (let i = 0; i < steps.length; i++) {
        const st = steps[i];
        const stepId = st.id || String(i);
        if (extra?.signal?.aborted) {
          const errMsg = `Pipeline aborted by client before step ${i} (id "${stepId}").`;
          stepSummaries.push({ index: i, id: stepId, tool: st.tool, ok: false, aborted: true, error: errMsg });
          stepFullOutputs.push(errMsg);
          lastText = errMsg;
          lastMediaBlocks = [];
          failed = true;
          break;
        }
        if (st.tool === "run_pipeline") {
          const errMsg = "Recursive run_pipeline calls are not allowed.";
          stepSummaries.push({ index: i, id: stepId, tool: st.tool, ok: false, error: errMsg });
          stepFullOutputs.push(errMsg);
          lastText = errMsg;
          lastMediaBlocks = [];
          failed = true;
          if (stopOnError && !st.continueOnError) break;
          continue;
        }

        const unresolvedRefs = [];
        const resolvedArgs = interpolateValue(st.arguments || {}, stepMap, unresolvedRefs);
        if (unresolvedRefs.length > 0) {
          const uniqueRefs = [...new Set(unresolvedRefs)].map((r) => (r.length > 80 ? `${r.slice(0, 80)}...` : r));
          const errMsg = `Unresolved step reference(s) at step ${i} (id "${stepId}"): ${uniqueRefs.slice(0, 5).join(", ")}${uniqueRefs.length > 5 ? ` (+${uniqueRefs.length - 5} more)` : ""}`;
          stepSummaries.push({ index: i, id: stepId, tool: st.tool, ok: false, error: errMsg });
          stepFullOutputs.push(errMsg);
          lastText = errMsg;
          lastMediaBlocks = [];
          failed = true;
          if (stopOnError && !st.continueOnError) break;
          continue;
        }
        const t0 = Date.now();
        invokedSteps++;
        let res;
        try {
          res = await invokeInternalTool(st.tool, resolvedArgs, extra);
        } catch (err) {
          res = { content: [{ type: "text", text: `[pipeline step error] ${err?.message || err}` }], isError: true };
        }
        const rawBlocks = Array.isArray(res?.content) ? res.content : [];
        const textBlocks = rawBlocks
          .filter((b) => b?.type === "text" && typeof b.text === "string")
          .map((b) => b.text);
        const nonTextBlocks = rawBlocks.filter((b) => b && typeof b === "object" && b.type !== "text");
        const mediaTypes = nonTextBlocks.map((b) => b.mimeType || b.type || "unknown");
        const text = textBlocks.join("\n");
        let parsedJson = undefined;
        if (textBlocks.length) {
          try { parsedJson = JSON.parse(textBlocks[0]); } catch {
            try { parsedJson = JSON.parse(text); } catch {}
          }
        }
        const allBatchResultsFailed = Boolean(
          HUB_BATCH_TOOLS.has(st.tool) &&
          parsedJson &&
          typeof parsedJson === "object" &&
          !Array.isArray(parsedJson) &&
          Array.isArray(parsedJson.results) &&
          parsedJson.results.length > 0 &&
          parsedJson.results.every((r) => r && typeof r === "object" && r.ok === false)
        );
        const handoffRequired = Boolean(
          parsedJson &&
          typeof parsedJson === "object" &&
          !Array.isArray(parsedJson) &&
          parsedJson.handoffRequired === true
        );
        const taskStatusFailed = Boolean(
          TASK_STATUS_TOOLS.has(st.tool) &&
          parsedJson &&
          typeof parsedJson === "object" &&
          !Array.isArray(parsedJson) &&
          (
            ["failed", "timeout", "orphaned", "cancelled", "not_found"].includes(String(parsedJson.status || "").toLowerCase()) ||
            (typeof parsedJson.exitCode === "number" && parsedJson.exitCode !== 0) ||
            (Array.isArray(parsedJson.missingIds) && parsedJson.missingIds.length > 0) ||
            (Array.isArray(parsedJson.missingTaskIds) && parsedJson.missingTaskIds.length > 0 && (!Array.isArray(parsedJson.tasks) || parsedJson.tasks.length === 0)) ||
            (Array.isArray(parsedJson.tasks) && parsedJson.tasks.length > 0 && parsedJson.tasks.some((t) => t?.found === false || ["failed", "timeout", "orphaned", "cancelled", "not_found"].includes(String(t?.status || "").toLowerCase()) || (typeof t?.exitCode === "number" && t.exitCode !== 0)))
          )
        );
        const semanticFail = Boolean(
          (!RAW_CONTENT_TOOLS.has(st.tool) &&
            parsedJson &&
            typeof parsedJson === "object" &&
            !Array.isArray(parsedJson) &&
            (parsedJson.ok === false || parsedJson.allPassed === false)) ||
          allBatchResultsFailed ||
          handoffRequired ||
          taskStatusFailed
        );
        const ok = !res?.isError && !semanticFail;
        const rec = {
          text,
          json: parsedJson,
          ok,
          ...(nonTextBlocks.length ? { mediaCount: nonTextBlocks.length, mediaTypes } : {})
        };
        stepMap.set(String(i), rec);
        if (st.id) stepMap.set(st.id, rec);
        lastText = text;
        lastMediaBlocks = nonTextBlocks;
        totalAllMediaCount += nonTextBlocks.length;
        for (const blk of nonTextBlocks) {
          if (allMediaBlocks.length < MAX_ATTACHED_MEDIA) allMediaBlocks.push(blk);
        }

        const summary = {
          index: i,
          id: stepId,
          tool: st.tool,
          ok,
          durationMs: Date.now() - t0,
          outputChars: text.length,
          ...(nonTextBlocks.length ? { mediaCount: nonTextBlocks.length, mediaTypes } : {})
        };
        stepSummaries.push(summary);
        stepFullOutputs.push((returnAllSteps || !ok) ? text : null);
        if (!ok) {
          failed = true;
          if (stopOnError && !st.continueOnError) break;
        }
      }

      const succeededSteps = stepSummaries.filter((s) => s.ok).length;
      const failedSteps = stepSummaries.length - succeededSteps;
      const totalMediaCount = returnAllSteps ? totalAllMediaCount : lastMediaBlocks.length;
      const attachedMedia = (returnAllSteps ? allMediaBlocks : lastMediaBlocks).slice(0, MAX_ATTACHED_MEDIA);
      const droppedMediaCount = Math.max(0, totalMediaCount - attachedMedia.length);
      const mediaTruncated = droppedMediaCount > 0;

      let rawFinalOutput = lastText;
      if (!rawFinalOutput && totalMediaCount > 0) {
        const types = attachedMedia.map((b) => b.mimeType || b.type || "binary").join(", ");
        rawFinalOutput = mediaTruncated
          ? `[${attachedMedia.length}/${totalMediaCount} non-text content block(s) attached (${droppedMediaCount} omitted due to ${MAX_ATTACHED_MEDIA}-block cap): ${types}]`
          : `[${attachedMedia.length} non-text content block(s) attached: ${types}]`;
      }

      const buildPayload = (stepsArr, finalStr, { outputTruncated = false, omittedStepsCount = 0 } = {}) => ({
        ok: !failed,
        completedSteps: succeededSteps,
        executedSteps: stepSummaries.length,
        invokedSteps,
        failedSteps,
        totalSteps: steps.length,
        elapsedMs: Date.now() - started,
        ...(totalMediaCount > 0 ? { attachedMediaCount: attachedMedia.length, totalMediaCount } : {}),
        ...(mediaTruncated ? { droppedMediaCount, mediaTruncated: true, mediaLimit: MAX_ATTACHED_MEDIA } : {}),
        ...(outputTruncated ? { outputTruncated: true } : {}),
        ...(omittedStepsCount > 0 ? { omittedStepsCount } : {}),
        steps: stepsArr,
        finalOutput: finalStr
      });

      const clipText = (str, cap) => {
        if (cap <= 0) return "";
        if (str.length <= cap) return str;
        const suffix = "...[truncated]";
        if (cap <= suffix.length) return str.slice(0, cap);
        return str.slice(0, cap - suffix.length) + suffix;
      };

      const stepIndicesWithOutput = stepFullOutputs
        .map((v, idx) => (v !== null ? idx : -1))
        .filter((idx) => idx >= 0);

      // Fit serialized JSON payload strictly within maxOutputChars
      let outputTruncated = false;
      const renderFit = (pretty) => {
        outputTruncated = false;
        const serialize = (obj) => (pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj));
        const baseSteps = stepSummaries.map((s) => ({ ...s }));
        const skeletonLen = serialize(buildPayload(baseSteps, "", { outputTruncated: true })).length;
        if (skeletonLen > maxOutputChars) return null;

        let remaining = Math.max(0, maxOutputChars - skeletonLen - 40);
        const totalDesiredSteps = stepIndicesWithOutput.reduce((sum, idx) => sum + stepFullOutputs[idx].length, 0);
        const totalDesired = totalDesiredSteps + rawFinalOutput.length;

        let finalBudget;
        const perStepAllocations = new Map();
        if (totalDesired <= remaining) {
          finalBudget = rawFinalOutput.length;
          for (const idx of stepIndicesWithOutput) {
            perStepAllocations.set(idx, stepFullOutputs[idx].length);
          }
        } else {
          outputTruncated = true;
          if (stepIndicesWithOutput.length === 0) {
            finalBudget = remaining;
          } else {
            finalBudget = Math.min(rawFinalOutput.length, Math.floor(remaining * (returnAllSteps ? 0.45 : 0.7)));
            let stepPool = Math.max(0, remaining - finalBudget);
            // Max-min fair water-filling so short steps donate unused quota to longer steps
            const sortedIdx = [...stepIndicesWithOutput].sort((a, b) => stepFullOutputs[a].length - stepFullOutputs[b].length);
            for (let sIdx = 0; sIdx < sortedIdx.length; sIdx++) {
              const idx = sortedIdx[sIdx];
              const desired = stepFullOutputs[idx].length;
              const share = Math.max(0, Math.floor(stepPool / (sortedIdx.length - sIdx)));
              const alloc = Math.min(desired, share);
              perStepAllocations.set(idx, alloc);
              stepPool -= alloc;
            }
            if (stepPool > 0 && finalBudget < rawFinalOutput.length) {
              finalBudget = Math.min(rawFinalOutput.length, finalBudget + stepPool);
            }
          }
        }

        const builtSteps = baseSteps.map((s, idx) => {
          const full = stepFullOutputs[idx];
          if (full === null) return s;
          const cap = perStepAllocations.get(idx) ?? 0;
          if (cap <= 0) {
            if (full.length > 0) outputTruncated = true;
            return s;
          }
          if (full.length > cap) outputTruncated = true;
          return { ...s, output: clipText(full, cap) };
        });

        let finalStr = clipText(rawFinalOutput, finalBudget);
        if (finalStr.length < rawFinalOutput.length) outputTruncated = true;

        let outText = serialize(buildPayload(builtSteps, finalStr, { outputTruncated }));
        // Tightening loop for JSON-escaping expansion (quotes/newlines/unicode)
        let guard = 0;
        while (outText.length > maxOutputChars && guard < 12) {
          guard++;
          outputTruncated = true;
          const excess = outText.length - maxOutputChars;
          if (finalStr.length > 0) {
            const cutBy = Math.min(finalStr.length, Math.max(excess, Math.ceil(finalStr.length * 0.25)));
            finalStr = clipText(finalStr, Math.max(0, finalStr.length - cutBy));
          } else {
            let trimmedAny = false;
            for (let k = builtSteps.length - 1; k >= 0; k--) {
              if (typeof builtSteps[k].output === "string" && builtSteps[k].output.length > 0) {
                const nextCap = Math.max(0, Math.floor(builtSteps[k].output.length * 0.5) - 8);
                if (nextCap === 0) delete builtSteps[k].output;
                else builtSteps[k].output = clipText(builtSteps[k].output, nextCap);
                trimmedAny = true;
              }
            }
            if (!trimmedAny) return null;
          }
          outText = serialize(buildPayload(builtSteps, finalStr, { outputTruncated }));
        }
        return outText.length <= maxOutputChars ? outText : null;
      };

      let payloadText = renderFit(true);
      if (payloadText === null) {
        payloadText = renderFit(false);
      }
      if (payloadText === null) {
        // Extreme case: many steps exceed maxOutputChars even without step outputs -> compact trailing steps to fit strictly
        outputTruncated = true;
        const keptSteps = stepSummaries.map((s) => ({ index: s.index, id: s.id, tool: s.tool, ok: s.ok, ...(s.mediaCount ? { mediaCount: s.mediaCount } : {}) }));
        let omitted = 0;
        let finalStr = clipText(rawFinalOutput, Math.min(rawFinalOutput.length, Math.floor(maxOutputChars * 0.3)));
        payloadText = JSON.stringify(buildPayload(keptSteps, finalStr, { outputTruncated: true, omittedStepsCount: omitted }));
        while (payloadText.length > maxOutputChars && keptSteps.length > 0) {
          keptSteps.shift();
          omitted++;
          payloadText = JSON.stringify(buildPayload(keptSteps, finalStr, { outputTruncated: true, omittedStepsCount: omitted }));
        }
        while (payloadText.length > maxOutputChars && finalStr.length > 0) {
          const overshoot = payloadText.length - maxOutputChars;
          const nextLen = Math.max(0, finalStr.length - Math.max(overshoot, 24));
          finalStr = nextLen > 0 ? clipText(finalStr, nextLen) : "";
          payloadText = JSON.stringify(buildPayload(keptSteps, finalStr, { outputTruncated: true, omittedStepsCount: omitted }));
        }
      }

      return {
        content: [
          { type: "text", text: payloadText },
          ...attachedMedia
        ],
        ...(failed ? { isError: true } : {})
      };
    }
  );
}
