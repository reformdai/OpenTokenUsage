(function () {
  // DeepSeek Harness (dsh, @deepseek-ai/dsh): local session token usage from
  // ~/.dsh/storages/session_projcache/sessions/*.json, plus optional DeepSeek
  // Platform account / API balance when ~/.dsh/.credentials.yaml or ~/.dsh/.env is present.
  var HOME = "~/.dsh"
  var SESSIONS_DIR = HOME + "/storages/session_projcache/sessions"
  var CREDENTIALS_FILE = HOME + "/.credentials.yaml"
  var ENV_FILE = HOME + "/.env"
  var ANON_ID_FILE = HOME + "/.anonymous-user-id"
  var PLATFORM_ORIGIN = "https://platform.deepseek.com"
  var PLATFORM_SUMMARY_PATH = "/api/v0/users/get_user_summary"
  var API_BALANCE_URL = "https://api.deepseek.com/user/balance"
  var ACCOUNT_TOKEN_HEADER = "x-dsh-auth-token"
  var SYMBOLS = { USD: "$", CNY: "¥" }
  var DAY_MS = 24 * 60 * 60 * 1000

  function trimStr(value) {
    return typeof value === "string" ? value.trim() : ""
  }

  function nonNegNum(value) {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
  }

  function positiveTs(value) {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n)
  }

  function localDayKey(ms) {
    var d = new Date(ms)
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate())
  }

  function utcDayKey(ms) {
    var d = new Date(ms)
    return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate())
  }

  function shiftDayKey(dayKey, deltaDays) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey)
    if (!m) return dayKey
    var baseUtc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    return utcDayKey(baseUtc + deltaDays * DAY_MS)
  }

  function fmtTokens(n) {
    var abs = Math.abs(n)
    var sign = n < 0 ? "-" : ""
    var units = [
      { threshold: 1e9, divisor: 1e9, suffix: "B" },
      { threshold: 1e6, divisor: 1e6, suffix: "M" },
      { threshold: 1e3, divisor: 1e3, suffix: "K" },
    ]
    for (var i = 0; i < units.length; i++) {
      var unit = units[i]
      if (abs >= unit.threshold) {
        var scaled = abs / unit.divisor
        var formatted = scaled >= 10
          ? Math.round(scaled).toString()
          : scaled.toFixed(1).replace(/\.0$/, "")
        return sign + formatted + unit.suffix
      }
    }
    return sign + Math.round(abs).toString()
  }

  function percentLabel(value) {
    if (value > 0 && value < 0.1) return "<0.1%"
    var rounded = Math.round(value * 10) / 10
    return (rounded % 1 === 0 ? String(Math.round(rounded)) : String(rounded)) + "%"
  }

  function usageDayLabel(dayKey) {
    return Number(dayKey.slice(5, 7)) + "/" + Number(dayKey.slice(8, 10))
  }

  function stripYamlScalar(raw) {
    var text = raw.trim()
    if (!text) return ""
    var quote = text.charAt(0)
    if ((quote === '"' || quote === "'") && text.length >= 2 && text.charAt(text.length - 1) === quote) {
      return text.slice(1, -1)
    }
    var hash = text.indexOf(" #")
    if (hash !== -1) text = text.slice(0, hash).trim()
    return text
  }

  function parseKeyValue(trimmed) {
    var idx = trimmed.indexOf(":")
    if (idx <= 0) return null
    var key = stripYamlScalar(trimmed.slice(0, idx))
    var value = stripYamlScalar(trimmed.slice(idx + 1))
    return key ? { key: key, value: value } : null
  }

  // Parse dsh's version-1 ~/.dsh/.credentials.yaml (and legacy flat refs layout) without external deps.
  function parseCredentialsYaml(text) {
    var out = { apiKey: null, accountGrant: null }
    if (typeof text !== "string" || !text.trim()) return out

    var lines = text.replace(/\r\n/g, "\n").split("\n")
    var section = null
    var recordKey = null
    var recordIndent = -1
    var inPayload = false
    var payloadIndent = -1
    var grant = { kind: null, token: null, issuer: null }

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i]
      var trimmed = line.trim()
      if (!trimmed || trimmed.charAt(0) === "#") continue
      var indent = line.length - line.replace(/^[ ]+/, "").length
      var kv = parseKeyValue(trimmed)
      if (!kv) continue

      if (indent === 0) {
        section = null
        recordKey = null
        recordIndent = -1
        inPayload = false
        payloadIndent = -1
        if (kv.key === "refs" && !kv.value) {
          section = "refs"
        } else if (kv.key === "records" && !kv.value) {
          section = "records"
        } else if (kv.key === "DEEPSEEK_API_KEY" && kv.value) {
          out.apiKey = kv.value
        }
        continue
      }

      if (section === "refs") {
        if (kv.key === "DEEPSEEK_API_KEY" && kv.value) out.apiKey = kv.value
        continue
      }

      if (section === "records") {
        if (recordIndent === -1 || indent <= recordIndent) {
          recordKey = kv.key
          recordIndent = indent
          inPayload = false
          payloadIndent = -1
          continue
        }
        if (recordKey !== "deepseek-account-platform/default") continue
        if (inPayload && indent <= payloadIndent) {
          inPayload = false
          payloadIndent = -1
        }
        if (!inPayload) {
          if (kv.key === "kind" && kv.value) grant.kind = kv.value
          else if (kv.key === "payload" && !kv.value) {
            inPayload = true
            payloadIndent = indent
          }
        } else {
          if (kv.key === "token" && kv.value) grant.token = kv.value
          else if (kv.key === "issuer" && kv.value) grant.issuer = kv.value
        }
      }
    }

    if (grant.kind === "grant" && grant.token) {
      var issuer = (grant.issuer || PLATFORM_ORIGIN).replace(/\/+$/, "")
      if (issuer === PLATFORM_ORIGIN) {
        out.accountGrant = { token: grant.token, issuer: issuer }
      }
    }
    return out
  }

  function parseDotEnvApiKey(text) {
    if (typeof text !== "string" || !text.trim()) return null
    var lines = text.replace(/\r\n/g, "\n").split("\n")
    for (var i = 0; i < lines.length; i++) {
      var trimmed = lines[i].trim()
      if (!trimmed || trimmed.charAt(0) === "#") continue
      if (trimmed.indexOf("export ") === 0) trimmed = trimmed.slice(7).trim()
      var eq = trimmed.indexOf("=")
      if (eq <= 0) continue
      var key = trimmed.slice(0, eq).trim()
      if (key !== "DEEPSEEK_API_KEY") continue
      var value = stripYamlScalar(trimmed.slice(eq + 1))
      if (value) return value
    }
    return null
  }

  function loadCredentials(ctx) {
    var creds = { apiKey: null, accountGrant: null }
    try {
      if (ctx.host.fs.exists(CREDENTIALS_FILE)) {
        creds = parseCredentialsYaml(ctx.host.fs.readText(CREDENTIALS_FILE))
      }
    } catch (e) {
      ctx.host.log.warn("failed to read " + CREDENTIALS_FILE + ": " + String(e))
    }
    if (!creds.apiKey) {
      try {
        if (ctx.host.fs.exists(ENV_FILE)) {
          creds.apiKey = parseDotEnvApiKey(ctx.host.fs.readText(ENV_FILE))
        }
      } catch (e) {
        ctx.host.log.warn("failed to read " + ENV_FILE + ": " + String(e))
      }
    }
    return creds
  }

  function listSessionFiles(ctx) {
    try {
      if (!ctx.host.fs.exists(SESSIONS_DIR)) return []
      var entries = ctx.host.fs.listDir(SESSIONS_DIR)
      if (!Array.isArray(entries)) return []
      return entries.filter(function (name) {
        return typeof name === "string" && name.length > 5 && name.slice(-5) === ".json"
      })
    } catch (e) {
      ctx.host.log.warn("failed to list " + SESSIONS_DIR + ": " + String(e))
      return []
    }
  }

  function readSessionUsage(ctx) {
    var nowMs = Date.parse(ctx.nowIso)
    if (!Number.isFinite(nowMs)) nowMs = Date.now()
    var todayKey = /^\d{4}-\d{2}-\d{2}$/.test(String(ctx.localDate || ""))
      ? String(ctx.localDate)
      : localDayKey(nowMs)
    var useUtcDay = localDayKey(nowMs) !== todayKey && utcDayKey(nowMs) === todayKey
    var yesterdayKey = shiftDayKey(todayKey, -1)
    var sinceKey = shiftDayKey(todayKey, -29)

    var dailyTokens = {}
    var modelTotals = {}
    var todayTokens = 0
    var yesterdayTokens = 0
    var monthTokens = 0
    var allTimeTokens = 0
    var monthCacheRead = 0
    var monthInputTotal = 0
    var latestProvider = null
    var latestProviderTs = -1

    var files = listSessionFiles(ctx)
    for (var i = 0; i < files.length; i++) {
      var doc = null
      try {
        doc = ctx.util.tryParseJson(ctx.host.fs.readText(SESSIONS_DIR + "/" + files[i]))
      } catch (e) {
        ctx.host.log.warn("failed to read dsh session " + files[i] + ": " + String(e))
        continue
      }
      var record = doc && doc.record
      if (!record || typeof record !== "object") continue
      var rows = record.rows && typeof record.rows === "object" ? record.rows : {}
      var identity = record.identity && typeof record.identity === "object" ? record.identity : {}

      var tsMs =
        positiveTs(rows.sessionListMetadata && rows.sessionListMetadata.val && rows.sessionListMetadata.val.lastPromptAt) ||
        positiveTs(identity.createdAt)

      var modelSel = rows.modelSelection && rows.modelSelection.val
      var activeModel = (modelSel && modelSel.lastUsed) || (modelSel && modelSel.pending) || null
      var modelName = trimStr(activeModel && activeModel.model)
      var providerName = trimStr(activeModel && activeModel.provider)
      if (providerName && (tsMs || 0) >= latestProviderTs) {
        latestProvider = providerName
        latestProviderTs = tsMs || 0
      }

      var totals = rows.tokenUsage && rows.tokenUsage.val && rows.tokenUsage.val.totals
      if (!totals || typeof totals !== "object") continue
      var uncachedInput = nonNegNum(totals.uncachedInputTokens)
      var output = nonNegNum(totals.outputTokens)
      var cacheRead = nonNegNum(totals.cacheReadTokens)
      var cacheWrite = nonNegNum(totals.cacheWriteTokens)
      var total = uncachedInput + output + cacheRead + cacheWrite
      if (total <= 0) continue

      allTimeTokens += total
      if (!tsMs) continue

      var dayKey = useUtcDay ? utcDayKey(tsMs) : localDayKey(tsMs)
      if (dayKey < sinceKey || dayKey > todayKey) continue

      dailyTokens[dayKey] = (dailyTokens[dayKey] || 0) + total
      monthTokens += total
      monthCacheRead += cacheRead
      monthInputTotal += uncachedInput + cacheRead + cacheWrite
      if (dayKey === todayKey) todayTokens += total
      else if (dayKey === yesterdayKey) yesterdayTokens += total

      var modelKey = modelName || providerName || "dsh"
      modelTotals[modelKey] = (modelTotals[modelKey] || 0) + total
    }

    var points = Object.keys(dailyTokens)
      .sort()
      .map(function (key) {
        var tokens = dailyTokens[key]
        return {
          label: usageDayLabel(key),
          value: tokens,
          valueLabel: fmtTokens(tokens) + " tokens",
        }
      })

    var models = monthTokens > 0
      ? Object.keys(modelTotals)
          .map(function (name) {
            return { name: name, tokens: modelTotals[name], percent: (modelTotals[name] / monthTokens) * 100 }
          })
          .sort(function (a, b) { return b.tokens - a.tokens || a.name.localeCompare(b.name) })
      : []

    return {
      todayTokens: todayTokens,
      yesterdayTokens: yesterdayTokens,
      monthTokens: monthTokens,
      allTimeTokens: allTimeTokens,
      monthCacheRead: monthCacheRead,
      monthInputTotal: monthInputTotal,
      points: points,
      models: models,
      latestProvider: latestProvider,
    }
  }

  function amount(value) {
    if (typeof value === "number") return Number.isFinite(value) ? value : null
    if (typeof value !== "string" || !value.trim()) return null
    var parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }

  function pickBalance(infos) {
    var rank = function (info) {
      return (amount(info.total_balance) > 0 ? 0 : 2) + (info.currency === "USD" ? 0 : 1)
    }
    var usable = infos.filter(function (info) {
      return info && typeof info === "object" && amount(info.total_balance) !== null
    })
    usable.sort(function (a, b) {
      return rank(a) - rank(b)
    })
    return usable[0] || null
  }

  function formatBalanceLine(ctx, info, unavailable) {
    var currency = info && typeof info.currency === "string" ? info.currency : ""
    var symbol = SYMBOLS[currency] || (currency ? currency + " " : "")
    var line = { label: "Balance", value: symbol + (info ? amount(info.total_balance) : 0).toFixed(2) }
    if (unavailable) line.color = "#ef4444"
    return ctx.line.text(line)
  }

  function probePlatformBalance(ctx, grant) {
    var result
    try {
      var headers = { Accept: "application/json" }
      headers[ACCOUNT_TOKEN_HEADER] = grant.token
      result = ctx.util.requestJson({
        method: "GET",
        url: grant.issuer + PLATFORM_SUMMARY_PATH,
        headers: headers,
        timeoutMs: 10000,
      })
    } catch (e) {
      ctx.host.log.warn("dsh platform balance request failed: " + String(e))
      return { ok: false, error: "Usage request failed. Check your connection." }
    }

    var status = result.resp.status
    var json = result.json
    if (ctx.util.isAuthStatus(status) || (json && json.code === 40003)) {
      return { ok: false, error: "DSH session expired. Open DSH and sign in again." }
    }
    if (status < 200 || status >= 300) {
      return { ok: false, error: "Usage request failed (HTTP " + status + "). Try again later." }
    }
    var data = json && json.code === 0 && json.data && json.data.biz_code === 0 ? json.data.biz_data : null
    if (!data || (!Array.isArray(data.normal_wallets) && !Array.isArray(data.bonus_wallets))) {
      return { ok: false, error: "Usage response invalid. Try again later." }
    }

    var totalsByCurrency = {}
    var wallets = [].concat(data.normal_wallets || [], data.bonus_wallets || [])
    for (var i = 0; i < wallets.length; i++) {
      var w = wallets[i]
      if (!w || typeof w.currency !== "string" || !w.currency) continue
      var bal = amount(w.balance)
      if (bal === null) continue
      totalsByCurrency[w.currency] = (totalsByCurrency[w.currency] || 0) + bal
    }
    var infos = Object.keys(totalsByCurrency).map(function (currency) {
      return { currency: currency, total_balance: totalsByCurrency[currency] }
    })
    var picked = pickBalance(infos)
    return {
      ok: true,
      line: formatBalanceLine(ctx, picked, false),
      plan: "DeepSeek",
    }
  }

  function probeApiKeyBalance(ctx, apiKey) {
    var result
    try {
      result = ctx.util.requestJson({
        method: "GET",
        url: API_BALANCE_URL,
        headers: { Authorization: "Bearer " + apiKey, Accept: "application/json" },
        timeoutMs: 10000,
      })
    } catch (e) {
      ctx.host.log.warn("dsh api balance request failed: " + String(e))
      return { ok: false, error: "Usage request failed. Check your connection." }
    }

    var status = result.resp.status
    if (ctx.util.isAuthStatus(status)) {
      return { ok: false, error: "API key invalid. Check your DeepSeek API key." }
    }
    if (status < 200 || status >= 300) {
      return { ok: false, error: "Usage request failed (HTTP " + status + "). Try again later." }
    }
    var infos = result.json && result.json.balance_infos
    if (!Array.isArray(infos)) {
      return { ok: false, error: "Usage response invalid. Try again later." }
    }
    var info = pickBalance(infos)
    if (!info && infos.length > 0) {
      return { ok: false, error: "Usage response invalid. Try again later." }
    }
    return {
      ok: true,
      line: formatBalanceLine(ctx, info, result.json.is_available === false),
      plan: "DeepSeek API",
    }
  }

  function probe(ctx) {
    if (!ctx.host.fs.exists(HOME)) {
      throw "DSH not installed. Install DSH to get started."
    }

    var usage = readSessionUsage(ctx)
    var creds = loadCredentials(ctx)
    var balanceResult = null
    if (creds.accountGrant) {
      balanceResult = probePlatformBalance(ctx, creds.accountGrant)
    } else if (creds.apiKey) {
      balanceResult = probeApiKeyBalance(ctx, creds.apiKey)
    }

    if (balanceResult && !balanceResult.ok && usage.allTimeTokens === 0) {
      throw balanceResult.error
    }

    var lines = []
    lines.push(ctx.line.text({ label: "Today", value: fmtTokens(usage.todayTokens) + " tokens" }))
    if (usage.yesterdayTokens > 0 || usage.monthTokens > 0) {
      lines.push(ctx.line.text({ label: "Yesterday", value: fmtTokens(usage.yesterdayTokens) + " tokens" }))
    }
    if (usage.monthTokens > 0) {
      lines.push(ctx.line.text({ label: "Last 30 Days", value: fmtTokens(usage.monthTokens) + " tokens" }))
    }
    if (balanceResult && balanceResult.ok) {
      lines.push(balanceResult.line)
    }
    if (usage.monthInputTotal > 0) {
      var rate = Math.round((Math.min(usage.monthCacheRead, usage.monthInputTotal) / usage.monthInputTotal) * 100)
      lines.push(ctx.line.text({ label: "Cache Hit Rate", value: rate + "%" }))
    }
    if (usage.points.length > 0) {
      lines.push(ctx.line.barChart({
        label: "Usage Trend",
        points: usage.points,
        note: "Estimated from local DSH session cache.",
        color: "#4D6BFE",
      }))
      for (var i = 0; i < usage.models.length; i++) {
        lines.push(ctx.line.text({
          label: usage.models[i].name,
          value: percentLabel(usage.models[i].percent),
        }))
      }
    }

    var plan = (balanceResult && balanceResult.ok && balanceResult.plan) || usage.latestProvider || undefined
    return { plan: plan, lines: lines }
  }

  // Who is using this DSH home, for the WSL check (wsl.rs): each DSH home mints its own
  // .anonymous-user-id UUID, keeping Windows and WSL local session histories distinct. Local only.
  function accountKey(ctx) {
    if (!ctx.host.fs.exists(HOME)) return null
    try {
      if (ctx.host.fs.exists(ANON_ID_FILE)) {
        var anonId = trimStr(ctx.host.fs.readText(ANON_ID_FILE))
        if (anonId) return anonId
      }
    } catch (e) {
      ctx.host.log.warn("failed to read " + ANON_ID_FILE + ": " + String(e))
    }
    var creds = loadCredentials(ctx)
    if (creds.accountGrant) return "account:" + creds.accountGrant.token
    if (creds.apiKey) return "api:" + creds.apiKey
    var files = listSessionFiles(ctx)
    if (files.length > 0) return "sessions:" + files[0]
    return null
  }

  globalThis.__openusage_plugin = { id: "dsh", probe: probe, accountKey: accountKey }
})()
