# WhatsApp Gemini AI Bot (`wa-gemini-bot-pribadi`)

A lightweight, 24/7 personal WhatsApp AI assistant built with **Node.js**, **Baileys** (WhatsApp WebSocket API), **Express**, and the **Google Gemini API** (`@google/genai`).

## Features
- **8-Digit Pairing Code Auth:** Links directly as a companion device without scanning a QR code.
- **Custom Persona (`persona.txt`):** Configurable conversational style separated from application logic.
- **Context-Aware Replies:** Maintains short per-contact conversation memory for natural follow-ups.
- **Cloud-Ready Keep-Alive:** Built-in Express `/health` endpoint for free-tier cloud hosting and uptime monitoring.
- **Private & Safe Defaults:** Ignores group chats by default and keeps API keys and phone numbers strictly in environment variables.

## Tech Stack
- Node.js 20+ (ESM)
- `@whiskeysockets/baileys`
- `@google/genai`
- `express` & `pino`

## Environment Variables
| Variable | Required | Description |
| :--- | :---: | :--- |
| `GEMINI_API_KEY` | Yes | Google AI Studio / Gemini API key |
| `PHONE_NUMBER` | Yes | WhatsApp number in international format without `+` (e.g. `628xxxxxxxxxx`) |
| `GEMINI_MODEL` | No | Default: `gemini-2.5-flash` |
| `REPLY_GROUPS` | No | Set `true` to reply in group chats (default: `false`) |

## Quick Deploy (Render)
1. Connect this repository to a **Render Web Service** (Node runtime).
2. Set `GEMINI_API_KEY` and `PHONE_NUMBER` in **Environment Variables**.
3. Deploy and copy the 8-digit pairing code from **Logs** into WhatsApp (*Linked Devices -> Link with phone number*).
4. Point an HTTP uptime monitor to `/health` every 5 minutes.
