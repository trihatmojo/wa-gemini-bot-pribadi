# ⚡ Neon Multi-Agent & Viral WhatsApp Bot (v5.3)

Bot WhatsApp pribadi 24/7 berbasis **Node.js (ESM)**, **Baileys**, **Google Gemini Multi-Agent Swarm**, dan **Sharp Native Animation Engine** — dirancang ringan untuk berjalan gratis di **Render Free Tier** tanpa FFmpeg.

## ✨ Fitur Utama v5.3
- **🧠 5-Agent Neon Swarm + XHIGH Thinking**: Multi-agent orchestrator dengan auto-fallback model (`gemini-4-neon` → `gemini-4-hydrogen` → `gemini-3.8-flash` → `gemini-3.6-flash`) dan rotasi multi-API key otomatis.
- **🎬 Stiker Animasi 1-by-1 ala TikTok (Anti-Kepotong)**:
  - `/bratvid <teks>` & `/bratvidgreen <teks>` — Stiker Brat animasi `.webp` kata muncul satu per satu.
  - `/attp <teks>` — Stiker teks neon rainbow berkedip animasi.
  - `/brat <teks>`, `/bratgreen <teks>`, `/qc <teks>`, `/stikerteks <teks>` — Auto-fit typography engine bebas kepotong.
  - `/s`, `/scircle`, `/meme atas | bawah`, `/toimg`, `/qr`.
- **🔥 Fitur Viral TikTok & Utilitas (0 Kuota AI)**:
  - `/cekkhodam <nama>`, `/cekjodoh nama1 | nama2`, `/cekcantik <nama>`, `/cekganteng <nama>`, `/pantun`, `/quotes`.
  - `/btc`, `/crypto <koin>`, `/tr <bahasa> <teks>`.
- **📁 File Studio**: Buat, edit, baca, dan kirim file langsung ke WhatsApp (`/buatfile`, `/editfile`, `/files`).
- **🛡️ Kuota-Saver Mode**: Memblokir WhatsApp Channels (`@newsletter`), broadcast, dan grup secara default agar kuota API tetap awet.

## 🛠️ Tech Stack
- **Runtime**: Node.js (ES Modules) + Express Live Telemetry Dashboard
- **WhatsApp**: `@whiskeysockets/baileys` (Pairing Code Auth + Auto Session Reset)
- **AI**: `@google/genai` (Multi-Agent Tool Calling & Long-Term Memory)
- **Media**: `sharp` (Native Multi-Frame Animated WebP & SVG Typography) + `qrcode`

## 🚀 Deployment
Dijalankan 24/7 di Render Free Tier dengan environment variables `GEMINI_API_KEYS`, `GEMINI_MODEL`, `PHONE_NUMBER`, dan `REPLY_GROUPS=false`.
