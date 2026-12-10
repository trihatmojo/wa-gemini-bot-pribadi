# WA-Gemini Autonomous AI Agent

A 24/7 autonomous WhatsApp AI Agent powered by **Node.js**, **Baileys**, and the **Google Gemini API** (`@google/genai`). Features multi-step tool calling (ReAct loop), multimodal understanding (images, PDFs, voice notes), proactive daily briefings, automatic model fallback with timeout protection, and a real-time **Web Mission Control Dashboard**.

**Live Mission Control Dashboard:** https://wa-gemini-bot-pribadi.onrender.com

## Key Features

- **Autonomous Multi-Step Agent (7 Built-in Tools):**
  - `google_search` — Real-time web lookup via Gemini Google Search Grounding.
  - `read_webpage` — Fetches and summarizes articles, blogs, or documentation from user-provided URLs.
  - `run_calculation` — Deterministic math & financial expression evaluator.
  - `manage_records` — Full CRUD (`add`, `list`, `done`, `delete`, `summary`) for tasks, notes, and expense tracking with optional Google Sheets webhook sync.
  - `set_reminder` — Schedules proactive WhatsApp reminder messages.
  - `set_daily_briefing` — Sends automated daily WhatsApp briefings at a scheduled WIB time.
  - `get_current_time` — Accurate WIB (`Asia/Jakarta`) date & time lookup.
- **4 Specialist Agent Modes (Owner-Only Commands):**
  - `/ai <task>` — General autonomous multi-tool agent.
  - `/riset <topic>` — Deep Research Agent producing structured executive summaries.
  - `/belajar <topic or photo>` — Step-by-step AI Tutor with practice questions.
  - `/ringkas <URL, photo, or PDF>` — Document & Web Reader Agent.
- **Native Multimodal Support:** Reads and analyzes photos, PDFs, text files, and voice notes (up to 10 MB).
- **Resilient Production Architecture:**
  - Priority model routing with automatic fallback (`gemini-4-hydrogen` → `gemini-3.8-flash` → `gemini-3.6-flash`).
  - Per-request timeout protection to prevent hanging on upstream `503` spikes.
  - Global error handlers (`unhandledRejection` / `uncaughtException`) and automatic WhatsApp session reconnect.
  - Group chat isolation (`REPLY_GROUPS=false` by default) and owner-only `/off`, `/on`, `/status`, `/help` controls.
- **Live Web Mission Control Dashboard:** Built-in Express dashboard (`/`, `/api/stats`, `/health`) displaying live connection status, active model, tool-call telemetry, expense totals, and task board.

## Tech Stack

- **Runtime & Server:** Node.js (ESM), Express.js
- **AI & Agent SDK:** Google Gen AI SDK (`@google/genai`) — Function Calling, Multimodal, Search Grounding
- **Messaging Layer:** `@whiskeysockets/baileys` (WhatsApp Web Multi-Device)
- **Deployment & Monitoring:** Render Web Service + `/health` keep-alive endpoint

## Quick Start

1. Clone this repository and install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and fill in your credentials:
   ```bash
   cp .env.example .env
   ```
3. Customize `persona.txt` for casual auto-reply behavior.
4. Start the agent:
   ```bash
   npm start
   ```
5. Link your WhatsApp device using the 8-character pairing code printed in the console/logs.

## Environment Variables

See `.env.example` for all supported configuration keys (`GEMINI_API_KEY`, `PHONE_NUMBER`, `GEMINI_MODEL`, `GEMINI_FALLBACK_MODELS`, `GEMINI_TIMEOUT_MS`, `REPLY_GROUPS`, `SHEETS_WEBHOOK_URL`).
