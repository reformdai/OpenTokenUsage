# DSH (DeepSeek Harness)

Tracks local token usage and optional DeepSeek account/API balance for [`@deepseek-ai/dsh`](https://github.com/deepseek-ai/deepseek-harness), including installations running inside WSL.

## Overview

- **Data sources (local):**
  - `~/.dsh/storages/session_projcache/sessions/*.json` — per-session token totals (`uncachedInputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`), model selection, and timestamps (`lastPromptAt` / `createdAt`)
  - `~/.dsh/.anonymous-user-id` — per-home UUID used for WSL card identity
- **Optional balance sources:**
  - `~/.dsh/.credentials.yaml` (`records.deepseek-account-platform/default` grant → `GET https://platform.deepseek.com/api/v0/users/get_user_summary` with `x-dsh-auth-token`)
  - `~/.dsh/.credentials.yaml` (`refs.DEEPSEEK_API_KEY`) or `~/.dsh/.env` (`DEEPSEEK_API_KEY`) → `GET https://api.deepseek.com/user/balance`

## Displayed Metrics

- **Overview:** `Today`, `Yesterday`, `Last 30 Days`, and `Balance` (when a DeepSeek account or API key is configured in `~/.dsh`)
- **Detail:** `Cache Hit Rate`, 30-day `Usage Trend` chart, and per-model token shares
- **WSL:** Detected automatically from running WSL distros as `DSH · WSL`
