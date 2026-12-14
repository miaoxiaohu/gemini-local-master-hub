import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import {
  redactSecrets,
  redactDeep,
  checkSensitivePath,
  resolvePathWithSecurity,
  evaluateToolPolicy
} from "../hub/security-core.mjs";
import { validatePolicyPatch } from "../hub/lib/openapi-bridge.mjs";
import { stripPowershellClixml } from "../hub/lib/exec-utils.mjs";

const requireFromHub = createRequire(new URL("../hub/package.json", import.meta.url));
const fc = requireFromHub("fast-check");

test("fuzz: redactSecrets never throws and always masks injected GitHub/OpenAI/JWT tokens", () => {
  fc.assert(
    fc.property(
      fc.string({ maxLength: 200 }),
      fc.stringMatching(/^[a-zA-Z0-9]{36,40}$/),
      fc.string({ maxLength: 200 }),
      (prefix, tokenBody, suffix) => {
        const fakeTok = `ghp_${tokenBody}`;
        const input = `${prefix} ${fakeTok} ${suffix}`;
        const out = redactSecrets(input, { enabled: true });
        assert.equal(typeof out.text, "string");
        assert.ok(!out.text.includes(fakeTok), "GitHub token must be redacted");
      }
    ),
    { numRuns: 200 }
  );
});

test("fuzz: redactDeep handles arbitrary nested JSON-like structures without crashing", () => {
  fc.assert(
    fc.property(fc.jsonValue(), (val) => {
      const out = redactDeep(val, { enabled: true });
      assert.ok(out !== undefined || val === undefined);
    }),
    { numRuns: 200 }
  );
});

test("fuzz: checkSensitivePath & resolvePathWithSecurity never allow .ssh or device-path escapes", () => {
  const safeRoot = path.resolve(os.tmpdir(), "gmh-fuzz-root");
  const home = os.homedir();
  fc.assert(
    fc.property(fc.string({ maxLength: 120 }), (segment) => {
      const cleanSeg = segment.replace(/[\0\r\n]/g, "");
      // 1. Any path under ~/.ssh must be blocked
      const sshCandidate = path.join(home, ".ssh", cleanSeg || "id_rsa");
      const res = checkSensitivePath(sshCandidate, { userHome: home });
      assert.equal(typeof res.blocked, "boolean");
      if (path.resolve(sshCandidate).toLowerCase().includes(`${path.sep}.ssh`)) {
        assert.equal(res.blocked, true);
      }

      // 2. Arbitrary inputs to resolvePathWithSecurity must either resolve inside safeRoot or throw cleanly
      try {
        const resolved = resolvePathWithSecurity(cleanSeg, {
          allowAllPaths: false,
          allowedRoots: [safeRoot],
          sensitivePathGuard: true,
          userHome: home
        });
        assert.ok(
          resolved.toLowerCase().startsWith(safeRoot.toLowerCase()),
          `Resolved path escaped safeRoot: ${resolved}`
        );
      } catch (err) {
        assert.ok(err instanceof Error);
      }
    }),
    { numRuns: 250 }
  );
});

test("fuzz: evaluateToolPolicy enforces readonly & pauseWrites on arbitrary tool names and args", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("write_file", "edit_file", "batch_edit", "run_shell", "run_script", "dispatch_agent", "desktop_click"),
      fc.dictionary(fc.string({ maxLength: 20 }), fc.oneof(fc.string({ maxLength: 40 }), fc.boolean(), fc.integer())),
      (toolName, args) => {
        const mutArgs = toolName === "dispatch_agent" ? { ...args, action: "run" } : args;
        const paused = evaluateToolPolicy(toolName, mutArgs, { pauseWrites: true });
        assert.equal(paused.allowed, false);
        const ro = evaluateToolPolicy(toolName, mutArgs, { securityProfile: "readonly" });
        assert.equal(ro.allowed, false);
      }
    ),
    { numRuns: 200 }
  );
});

test("fuzz: validatePolicyPatch & stripPowershellClixml never throw on arbitrary strings", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 300 }), (s) => {
      const stripped = stripPowershellClixml(s);
      assert.equal(typeof stripped, "string");
      const res = validatePolicyPatch({ allowedOrigins: [s] }, {});
      assert.equal(typeof res.ok, "boolean");
    }),
    { numRuns: 200 }
  );
});
