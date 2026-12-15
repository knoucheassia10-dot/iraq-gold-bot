const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type, authorization"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: JSON_HEADERS
  });
}

async function telegram(env, message) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    throw new Error("Telegram secrets are not configured");
  }
  const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: env.TELEGRAM_CHAT_ID,
      text: message,
      disable_web_page_preview: true
    })
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error("Telegram send failed: " + (result.description || response.status));
  }
  return result;
}

async function getCandles(env) {
  if (!env.TWELVE_DATA_API_KEY) throw new Error("TWELVE_DATA_API_KEY is missing");
  const url = new URL("https://api.twelvedata.com/time_series");
  url.searchParams.set("symbol", "XAU/USD");
  url.searchParams.set("interval", "5min");
  url.searchParams.set("outputsize", "120");
  url.searchParams.set("apikey", env.TWELVE_DATA_API_KEY);
  const response = await fetch(url);
  const data = await response.json();
  if (!response.ok || data.status === "error" || !Array.isArray(data.values)) {
    throw new Error(data.message || "Price provider did not return XAU/USD candles");
  }
  return data.values.slice().reverse().map(c => ({
    time: c.datetime,
    close: Number(c.close),
    high: Number(c.high),
    low: Number(c.low)
  })).filter(c => Number.isFinite(c.close));
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let result = values[0];
  for (let i = 1; i < values.length; i++) result = values[i] * k + result * (1 - k);
  return result;
}

function rsi(values, period = 14) {
  let gains = 0, losses = 0;
  for (let i = values.length - period; i < values.length; i++) {
    const change = values[i] - values[i - 1];
    if (change >= 0) gains += change;
    else losses -= change;
  }
  if (losses === 0) return 100;
  const rs = (gains / period) / (losses / period);
  return 100 - 100 / (1 + rs);
}

function atr(candles, period = 14) {
  const ranges = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i], p = candles[i - 1];
    ranges.push(Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)));
  }
  const recent = ranges.slice(-period);
  return recent.reduce((a, b) => a + b, 0) / recent.length;
}

async function analyze(env) {
  const candles = await getCandles(env);
  if (candles.length < 60) throw new Error("Not enough candles to calculate indicators");
  const closes = candles.map(c => c.close);
  const last = candles[candles.length - 1];
  const fast = ema(closes.slice(-60), 20);
  const slow = ema(closes.slice(-100), 50);
  const currentRsi = rsi(closes, 14);
  const currentAtr = atr(candles, 14);

  let side = null;
  if (fast > slow && currentRsi >= 52 && currentRsi <= 68) side = "BUY";
  if (fast < slow && currentRsi <= 48 && currentRsi >= 32) side = "SELL";

  if (!side) return { signal: null, price: last.close, rsi: currentRsi, ema20: fast, ema50: slow, atr: currentAtr, candleTime: last.time };

  const entry = last.close;
  const risk = Math.max(currentAtr * 1.5, entry * 0.001);
  const sl = side === "BUY" ? entry - risk : entry + risk;
  const tp1 = side === "BUY" ? entry + risk : entry - risk;
  const tp2 = side === "BUY" ? entry + risk * 2 : entry - risk * 2;
  return {
    signal: side, entry, sl, tp1, tp2, rsi: currentRsi,
    ema20: fast, ema50: slow, atr: currentAtr, candleTime: last.time
  };
}

function fmt(n) { return Number(n).toFixed(2); }

async function run(env) {
  const result = await analyze(env);
  if (!result.signal) return { ok: true, message: "No setup", analysis: result };

  const key = `${result.signal}:${result.candleTime}`;
  if (env.SIGNAL_STATE) {
    const previous = await env.SIGNAL_STATE.get("last_signal");
    if (previous === key) return { ok: true, message: "Duplicate signal skipped", analysis: result };
  }

  const message =
`🥇 IRAQ GOLD BOT — ${result.signal}
XAU/USD | إطار 5 دقائق

الدخول: ${fmt(result.entry)}
وقف الخسارة: ${fmt(result.sl)}
الهدف الأول: ${fmt(result.tp1)}
الهدف الثاني: ${fmt(result.tp2)}

RSI: ${fmt(result.rsi)}
EMA20: ${fmt(result.ema20)}
EMA50: ${fmt(result.ema50)}

تنبيه: إشارة آلية تعليمية وليست ضماناً للربح. تحقق من السعر والسبريد لدى وسيطك قبل أي قرار.`;

  await telegram(env, message);
  if (env.SIGNAL_STATE) await env.SIGNAL_STATE.put("last_signal", key, { expirationTtl: 86400 });
  return { ok: true, message: "Signal sent", analysis: result };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: JSON_HEADERS });
    const url = new URL(request.url);
    try {
      if (url.pathname === "/" || url.pathname === "/health") {
        return json({ name: "IRAQ GOLD BOT", status: "online", version: "0.1.0", trading: false });
      }
      if (url.pathname === "/run" && request.method === "POST") return json(await run(env));
      if (url.pathname === "/test-telegram") {
        await telegram(env, "✅ IRAQ GOLD BOT: اتصال تيليگرام ناجح.");
        return json({ ok: true, message: "Telegram test sent" });
      }
      return json({ ok: false, error: "Not found" }, 404);
    } catch (error) {
      return json({ ok: false, error: error.message }, 500);
    }
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(run(env).catch(async error => {
      console.error("Scheduled run failed:", error.message);
      if (env.SIGNAL_STATE) await env.SIGNAL_STATE.put("last_error", error.message, { expirationTtl: 86400 });
    }));
  }
};
