import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "./route";
import { runJury } from "@/lib/agents/orchestrate";
import { verifyApproval } from "@/lib/payments/approval";
import type { JuryEvent, VerdictCard } from "@/lib/types/verdict";
import { makeDecision, makeVerdictCard } from "@/lib/test/fixtures";

// The jury itself is tested elsewhere; here we test the route's wiring.
vi.mock("@/lib/agents/orchestrate", () => ({ runJury: vi.fn() }));

// Padded title: the route must sign the schema-trimmed decision, not the raw body.
const decision = makeDecision({ title: "  Design app  " });

function juryEmits(v: VerdictCard) {
  vi.mocked(runJury).mockImplementation(async (_d, _e, onEvent) => {
    onEvent({ type: "agent_start", agent: "judge" });
    onEvent({ type: "verdict", verdict: v });
    onEvent({ type: "agent_done", agent: "judge", simulated: true });
    return v;
  });
}

async function postJury(body: unknown, cookie = "") {
  const res = await POST(
    new NextRequest("http://localhost/api/jury", {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify(body),
    })
  );
  const lines = (await res.text()).split("\n\n").filter(Boolean).map((l) => l.replace(/^data: /, ""));
  return { res, lines, events: lines.filter((l) => l !== "[DONE]").map((l) => JSON.parse(l) as JuryEvent) };
}

beforeEach(() => vi.stubEnv("VERDICT_SIGNING_SECRET", "a".repeat(64)));
afterEach(() => vi.unstubAllEnvs());

describe("POST /api/jury", () => {
  it("signs the verdict for the approved amount and the server-parsed decision, then ends with [DONE]", async () => {
    juryEmits(makeVerdictCard({ outcome: "MODIFY", approvedAmount: 99 }));
    const { res, lines, events } = await postJury({ decision });

    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    const verdicts = events.filter((e) => e.type === "verdict");
    expect(verdicts).toHaveLength(1);
    expect(verifyApproval(verdicts[0].approvalToken!)).toMatchObject({
      decisionId: "decision-1",
      amount: 99,
      outcome: "MODIFY",
      title: "Design app", // trimmed by the schema: proves the parsed decision was signed, not the raw body
    });
    expect(events.find((e) => e.type === "agent_start")).not.toHaveProperty("approvalToken");
    expect(lines.at(-1)).toBe("[DONE]");
  });

  it("issues no approval for a REJECT verdict", async () => {
    juryEmits(makeVerdictCard({ outcome: "REJECT", approvedAmount: 0, modification: "" }));
    const { events } = await postJury({ decision });

    expect(events.find((e) => e.type === "verdict")?.approvalToken).toBeNull();
  });

  it("rejects an invalid decision with 400 without starting the jury", async () => {
    const { res } = await postJury({ decision: { ...decision, amount: -5 } });

    expect(res.status).toBe(400);
    expect(res.headers.get("Set-Cookie")).toBeNull(); // a typo must not use up a review
    expect(runJury).not.toHaveBeenCalled();
  });

  it("allows four reviews per visitor, then refuses without calling the AI", async () => {
    juryEmits(makeVerdictCard());
    let cookie = "";
    for (let i = 0; i < 4; i++) {
      const { res } = await postJury({ decision }, cookie);
      expect(res.status).toBe(200);
      cookie = res.headers.get("Set-Cookie")!.split(";")[0];
    }
    vi.mocked(runJury).mockClear();
    const { res } = await postJury({ decision }, cookie);

    expect(res.status).toBe(429);
    expect(runJury).not.toHaveBeenCalled();
  });
});
