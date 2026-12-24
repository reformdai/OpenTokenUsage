import { beforeEach, describe, expect, it, vi } from "vitest"
import { makeCtx } from "../test-helpers.js"

const loadPlugin = async () => {
  await import("./plugin.js")
  return globalThis.__openusage_plugin
}

const SESSIONS_DIR = "~/.dsh/storages/session_projcache/sessions"

function writeSession(ctx, id, { createdAt, lastPromptAt, totals, provider, model }) {
  ctx.host.fs.writeText(
    `${SESSIONS_DIR}/${id}.json`,
    JSON.stringify({
      version: 7,
      record: {
        identity: { formatVersion: 4, createdAt },
        rows: {
          sessionListMetadata: lastPromptAt ? { ver: 1, seq: 1, val: { lastPromptAt } } : undefined,
          tokenUsage: { ver: 1, seq: 1, val: { totals, last: null } },
          modelSelection: {
            ver: 1,
            seq: 1,
            val: {
              lastUsed: provider || model ? { provider, model } : null,
              pending: null,
            },
          },
        },
      },
    })
  )
}

describe("dsh plugin", () => {
  beforeEach(() => {
    delete globalThis.__openusage_plugin
    vi.resetModules()
  })

  it("throws not installed when ~/.dsh does not exist", async () => {
    const ctx = makeCtx()
    const plugin = await loadPlugin()
    expect(() => plugin.probe(ctx)).toThrow("DSH not installed. Install DSH to get started.")
    expect(ctx.host.http.request).not.toHaveBeenCalled()
  })

  it("aggregates local WSL/Windows session tokens, cache hit rate, chart and model shares without HTTP", async () => {
    const ctx = makeCtx()
    ctx.nowIso = "2026-12-24T10:00:00.000Z"
    ctx.localDate = "2026-12-24"

    // Today: 1,200,000 + 300,000 + 500,000 = 2.0M tokens (strata-local / qwen4)
    writeSession(ctx, "s-today", {
      createdAt: Date.parse("2026-12-24T01:00:00.000Z"),
      lastPromptAt: Date.parse("2026-12-24T08:00:00.000Z"),
      totals: { uncachedInputTokens: 1_200_000, outputTokens: 300_000, cacheReadTokens: 500_000, cacheWriteTokens: 0 },
      provider: "strata-local",
      model: "qwen4-35b-a3b-ud-q4_k_xl",
    })
    // Yesterday: 100,000 + 50,000 + 350,000 = 500K tokens (deepseek / deepseek-reasoner)
    writeSession(ctx, "s-yesterday", {
      createdAt: Date.parse("2026-12-23T12:00:00.000Z"),
      totals: { uncachedInputTokens: 100_000, outputTokens: 50_000, cacheReadTokens: 350_000, cacheWriteTokens: 0 },
      provider: "deepseek",
      model: "deepseek-reasoner",
    })
    // Older than 30 days: excluded from 30-day totals
    writeSession(ctx, "s-old", {
      createdAt: Date.parse("2026-11-01T12:00:00.000Z"),
      totals: { uncachedInputTokens: 999_999, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      provider: "strata-local",
      model: "old-model",
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)

    expect(ctx.host.http.request).not.toHaveBeenCalled()
    expect(result.plan).toBe("strata-local")
    expect(result.lines.map((l) => [l.type, l.label, l.value])).toEqual([
      ["text", "Today", "2M tokens"],
      ["text", "Yesterday", "500K tokens"],
      ["text", "Last 30 Days", "2.5M tokens"],
      // cacheRead = 850k / (1,300k + 850k) = 39.53% -> 40%
      ["text", "Cache Hit Rate", "40%"],
      ["barChart", "Usage Trend", undefined],
      ["text", "qwen4-35b-a3b-ud-q4_k_xl", "80%"],
      ["text", "deepseek-reasoner", "20%"],
    ])
    const chart = result.lines.find((l) => l.type === "barChart")
    expect(chart.points).toEqual([
      { label: "12/23", value: 500_000, valueLabel: "500K tokens" },
      { label: "12/24", value: 2_000_000, valueLabel: "2M tokens" },
    ])
  })

  it("queries DeepSeek Platform wallet balance when ~/.dsh/.credentials.yaml has a platform grant", async () => {
    const ctx = makeCtx()
    ctx.nowIso = "2026-12-24T10:00:00.000Z"
    ctx.localDate = "2026-12-24"
    ctx.host.fs.writeText(
      "~/.dsh/.credentials.yaml",
      [
        "version: 1",
        "records:",
        "  deepseek-account-platform/default:",
        "    kind: grant",
        "    payload:",
        "      version: 1",
        "      token: dsh-grant-token-123",
        "      issuer: https://platform.deepseek.com",
      ].join("\n")
    )

    ctx.host.http.request.mockReturnValue({
      status: 200,
      bodyText: JSON.stringify({
        code: 0,
        data: {
          biz_code: 0,
          biz_data: {
            normal_wallets: [{ currency: "CNY", balance: "12.50" }],
            bonus_wallets: [{ currency: "CNY", balance: "2.50" }],
          },
        },
      }),
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)

    expect(ctx.host.http.request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "GET",
        url: "https://platform.deepseek.com/api/v0/users/get_user_summary",
        headers: expect.objectContaining({ "x-dsh-auth-token": "dsh-grant-token-123" }),
      })
    )
    expect(result.plan).toBe("DeepSeek")
    expect(result.lines.map((l) => [l.label, l.value])).toEqual([
      ["Today", "0 tokens"],
      ["Balance", "¥15.00"],
    ])
  })

  it("throws session expired on platform 401/40003 when there are no local sessions, but keeps local stats when sessions exist", async () => {
    const plugin = await loadPlugin()
    const creds = [
      "version: 1",
      "records:",
      "  deepseek-account-platform/default:",
      "    kind: grant",
      "    payload:",
      "      version: 1",
      "      token: expired-tok",
      "      issuer: https://platform.deepseek.com",
    ].join("\n")

    const emptyCtx = makeCtx()
    emptyCtx.host.fs.writeText("~/.dsh/.credentials.yaml", creds)
    emptyCtx.host.http.request.mockReturnValue({ status: 200, bodyText: JSON.stringify({ code: 40003 }) })
    expect(() => plugin.probe(emptyCtx)).toThrow("DSH session expired. Open DSH and sign in again.")

    const localCtx = makeCtx()
    localCtx.nowIso = "2026-12-24T10:00:00.000Z"
    localCtx.localDate = "2026-12-24"
    localCtx.host.fs.writeText("~/.dsh/.credentials.yaml", creds)
    writeSession(localCtx, "s1", {
      createdAt: Date.parse("2026-12-24T05:00:00.000Z"),
      totals: { uncachedInputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 },
      provider: "strata-local",
      model: "qwen4",
    })
    localCtx.host.http.request.mockReturnValue({ status: 401, bodyText: "" })

    const res = plugin.probe(localCtx)
    expect(res.lines.find((l) => l.label === "Today")?.value).toBe("1.5K tokens")
    expect(res.lines.find((l) => l.label === "Balance")).toBeUndefined()
  })

  it("reads DEEPSEEK_API_KEY from ~/.dsh/.credentials.yaml or ~/.dsh/.env fallback", async () => {
    const plugin = await loadPlugin()

    const ctx = makeCtx()
    ctx.host.fs.writeText("~/.dsh/.env", 'export DEEPSEEK_API_KEY="sk-dsh-env-key"\n')
    ctx.host.http.request.mockReturnValue({
      status: 200,
      bodyText: JSON.stringify({
        is_available: true,
        balance_infos: [{ currency: "USD", total_balance: "7.25" }],
      }),
    })

    const result = plugin.probe(ctx)
    expect(ctx.host.http.request).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://api.deepseek.com/user/balance",
        headers: expect.objectContaining({ Authorization: "Bearer sk-dsh-env-key" }),
      })
    )
    expect(result.plan).toBe("DeepSeek API")
    expect(result.lines.find((l) => l.label === "Balance")?.value).toBe("$7.25")
  })

  it("accountKey reads .anonymous-user-id or credentials/sessions locally without HTTP", async () => {
    const plugin = await loadPlugin()

    const empty = makeCtx()
    expect(plugin.accountKey(empty)).toBeNull()

    const withAnon = makeCtx()
    withAnon.host.fs.writeText("~/.dsh/.anonymous-user-id", "11111111-2222-3333-4444-555555555555\n")
    expect(plugin.accountKey(withAnon)).toBe("11111111-2222-3333-4444-555555555555")
    expect(withAnon.host.http.request).not.toHaveBeenCalled()

    const withSessionsOnly = makeCtx()
    writeSession(withSessionsOnly, "s-only", {
      createdAt: Date.parse("2026-12-24T05:00:00.000Z"),
      totals: { uncachedInputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      provider: "strata-local",
      model: "qwen4",
    })
    expect(plugin.accountKey(withSessionsOnly)).toBe("sessions:s-only.json")
    expect(withSessionsOnly.host.http.request).not.toHaveBeenCalled()
  })
})
